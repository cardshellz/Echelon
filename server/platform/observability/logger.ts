import { getContext, toCanonicalCorrelationFields } from "./log-context";

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

// Compare normalized field names across snake_case, camelCase and header
// spellings. Do not mask logical retry/lease tokens, which are correlation IDs.
const SENSITIVE_KEY_PATTERN =
  /^(?:password|passwd|pwd|passwordhash|secret|token|apikey|privatekey|authorization|authorizationheader|cookie|setcookie|xshopifyaccesstoken|xebaysignature|databaseurl|dburl|connectionstring|credentialciphertext|webhookurl)$/;
const SENSITIVE_KEY_SUFFIX =
  /(?:password|passwordhash|clientsecret|webhooksecret|signingsecret|accesstoken|refreshtoken|idtoken|authtoken|sessiontoken|apikey|privatekey|secretaccesskey|credentialciphertext|databaseurl|connectionstring|webhookurl)$/;
const MAX_LOG_TEXT_LENGTH = 32_768;

const MAX_SANITIZE_DEPTH = 8;

export function resolveLogLevel(raw: unknown, fallback: LogLevel = "info"): LogLevel {
  if (typeof raw === "string") {
    const normalized = raw.trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(LEVEL_ORDER, normalized)) {
      return normalized as LogLevel;
    }
  }
  return fallback;
}

let minLevel: LogLevel = resolveLogLevel(process.env.LOG_LEVEL, "info");

export function setLogLevel(level: LogLevel | string): void {
  minLevel = resolveLogLevel(level, "info");
}

export function getLogLevel(): LogLevel {
  return minLevel;
}

function shouldLog(level: LogLevel): boolean {
  const targetOrder = LEVEL_ORDER[level] ?? LEVEL_ORDER.info;
  const thresholdOrder = LEVEL_ORDER[minLevel] ?? LEVEL_ORDER.info;
  return targetOrder >= thresholdOrder;
}

export function isSensitiveLogKey(key: string): boolean {
  const normalized = key.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  return SENSITIVE_KEY_PATTERN.test(normalized) || SENSITIVE_KEY_SUFFIX.test(normalized);
}

/** Remove recognizable credential representations from free text too.
 * Deliberately not a claim to detect arbitrary unlabeled secrets or PII.
 * Typed workflow events still must not accept raw payloads in the first place. */
export function redactLogText(value: string, jsonNesting = 0): string {
  if (value.length > MAX_LOG_TEXT_LENGTH) return "[Oversize log text omitted]";
  const trimmed = value.trim();
  if (jsonNesting < 2 && ((trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]")))) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") {
        return JSON.stringify(sanitizeValue(parsed,new WeakSet<object>(),0,jsonNesting+1));
      }
    } catch { /* arbitrary text still passes through the credential filters */ }
  }
  const scrubbed = value
    // Userinfo (including DSNs) is not useful for diagnosis; retain scheme and host.
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^/?#\s@]+@/gi, "$1[REDACTED]@")
    .replace(/\b(Bearer|Basic)(\s+)[a-z0-9._~+\/=-]{4,}/gi, "$1$2[REDACTED]")
    // Full-line HTTP headers can contain multiple cookies/secrets.
    .replace(/(^|\r?\n)([ \t]*(?:cookie|set-cookie|authorization)\s*:\s*)[^\r\n]*/gim, "$1$2[REDACTED]");
  // Explicit key=value, URL query or serialized JSON key/value strings.
  // Scan non-sensitive prefixes without consuming their values, so a URL or
  // nested JSON inside an ordinary field cannot hide the next credential.
  return redactCredentialAssignments(scrubbed);
}

function redactCredentialAssignments(text: string): string {
  const prefixes = /(["']?)([a-z_][a-z0-9_.-]{0,79})\1\s*[:=]\s*/gi;
  const values = /^(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s&,;)}\]]+)/;
  let result = "", copied = 0;
  for (let match = prefixes.exec(text); match; match = prefixes.exec(text)) {
    if (!isSensitiveLogKey(match[2])) continue;
    const start = prefixes.lastIndex;
    if (text.startsWith("[REDACTED]",start)) {
      prefixes.lastIndex = start + "[REDACTED]".length;
      continue;
    }
    const value = values.exec(text.slice(start));
    if (!value) continue;
    const quote = value[0][0] === '"' || value[0][0] === "'" ? value[0][0] : "";
    result += text.slice(copied,start) + quote + "[REDACTED]" + quote;
    copied = start + value[0].length;
    prefixes.lastIndex = copied;
  }
  return result + text.slice(copied);
}

function sanitizeValue(
  value: unknown,
  ancestors: WeakSet<object>,
  depth: number,
  jsonNesting = 0,
): unknown {
  if (
    value === null ||
    value === undefined ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }

  if (typeof value === "string") return redactLogText(value,jsonNesting);

  if (typeof value === "bigint") {
    return value.toString();
  }

  if (typeof value === "symbol") return redactLogText(String(value));
  if (typeof value === "function") return "[Function]";

  if (typeof value !== "object") {
    return String(value);
  }

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
  }

  if (ancestors.has(value)) {
    return "[Circular]";
  }

  if (depth >= MAX_SANITIZE_DEPTH) {
    return "[MaxDepth]";
  }

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeValue(item, ancestors, depth + 1,jsonNesting));
    }

    if (value instanceof Error) {
      const errRecord: Record<string, unknown> = {
        name: redactLogText(value.name),
        message: redactLogText(value.message),
      };
      if (value.stack) {
        errRecord.stack = redactLogText(value.stack);
      }
      for (const key of Object.keys(value)) {
        if (key === "name" || key === "message" || key === "stack") continue;
        if (isSensitiveLogKey(key)) {
          errRecord[key] = "[REDACTED]";
        } else {
          try {
            errRecord[key] = sanitizeValue((value as unknown as Record<string, unknown>)[key], ancestors, depth + 1,jsonNesting);
          } catch {
            errRecord[key] = "[Unserializable]";
          }
        }
      }
      return errRecord;
    }

    const out: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      if (isSensitiveLogKey(key)) {
        // Never execute a credential getter. Preserve null/undefined only when
        // the value is an ordinary data property.
        const descriptor = Object.getOwnPropertyDescriptor(value,key);
        out[key] = descriptor && "value" in descriptor && descriptor.value == null ? descriptor.value : "[REDACTED]";
        continue;
      }
      try {
        const rawField = (value as Record<string, unknown>)[key];
        out[key] = sanitizeValue(rawField, ancestors, depth + 1,jsonNesting);
      } catch {
        out[key] = "[Unserializable]";
      }
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

export function redactLogData(data: object): Record<string, unknown> {
  try {
    const sanitized = sanitizeValue(data, new WeakSet<object>(), 0);
    if (sanitized && typeof sanitized === "object" && !Array.isArray(sanitized)) {
      return sanitized as Record<string, unknown>;
    }
    return {};
  } catch {
    return { log_redaction_failed: true };
  }
}

export interface LogEntry {
  level: LogLevel;
  action: string;
  outcome?: string;
  before?: unknown;
  after?: unknown;
  error_code?: string;
  error_class?: string;
  [key: string]: unknown;
}

function serializeLogLine(line: Record<string, unknown>, fallbackLevel: LogLevel, fallbackAction: string): string {
  try {
    const sanitized = redactLogData(line);
    return JSON.stringify(sanitized, (_key, val) => (typeof val === "bigint" ? val.toString() : val));
  } catch {
    return JSON.stringify({
      ts: new Date().toISOString(),
      level: fallbackLevel,
      action: redactLogText(fallbackAction),
      log_serialization_error: true,
    });
  }
}

export function formatStructuredLogLine(entry: LogEntry): string {
  const ctx = getContext();
  const rawLine: Record<string, unknown> = {
    ts: new Date().toISOString(),
    ...toCanonicalCorrelationFields(ctx),
    ...entry,
  };
  return serializeLogLine(rawLine, entry.level, String(entry.action ?? "unknown"));
}

function emit(entry: LogEntry): void {
  try {
    const json = formatStructuredLogLine(entry);

    switch (entry.level) {
      case "error":
      case "warn":
        process.stderr.write(json + "\n");
        break;
      default:
        process.stdout.write(json + "\n");
        break;
    }
  } catch {
    // Logger must never throw or alter business control flow.
  }
}

export const logger = {
  debug(action: string, data?: Omit<LogEntry, "level" | "action">): void {
    if (!shouldLog("debug")) return;
    emit({ level: "debug", action, ...data });
  },

  info(action: string, data?: Omit<LogEntry, "level" | "action">): void {
    if (!shouldLog("info")) return;
    emit({ level: "info", action, ...data });
  },

  warn(action: string, data?: Omit<LogEntry, "level" | "action">): void {
    if (!shouldLog("warn")) return;
    emit({ level: "warn", action, ...data });
  },

  error(action: string, data?: Omit<LogEntry, "level" | "action">): void {
    if (!shouldLog("error")) return;
    emit({ level: "error", action, ...data });
  },
};
