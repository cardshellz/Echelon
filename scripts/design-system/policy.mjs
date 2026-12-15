import postcss from "postcss";
import ts from "typescript";
import { inspectUi } from "./inspect.mjs";

const SOURCE = /\.[cm]?[jt]sx?$/i;
const STYLES = /\.(?:css|pcss|postcss|scss|sass|less|styl|stylus)$/i;
const TEST = /(?:^|\/)__tests__\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const OWNER = /^client\/src\/(?:design-system|components\/ui)\//;

export function isGuardedPath(path) {
  return path.startsWith("client/src/") && (SOURCE.test(path) || STYLES.test(path))
    && !OWNER.test(path) && !TEST.test(path);
}

const IMPORT = /^(['"])\.\/design-system\/(?:[\w-]+\/)*[\w.-]+\.css\1$/;
const CSS_MESSAGE = "Move styling to client/src/design-system. Only direct imports of its CSS belong in index.css.";

function cssFindings(path, text) {
  const root = postcss.parse(text, { from: path });
  const findings = [];
  // Treat declarations inside a different selector or media query as new work.
  root.walk(node => {
    if (node.type === "comment") return;
    if (path === "client/src/index.css" && node.parent === root &&
        node.type === "atrule" && node.name === "import" && IMPORT.test(node.params)) return;

    const parts = [];
    for (let item = node; item !== root; item = item.parent) {
      if (item.type === "atrule") parts.push(["@", item.name, item.params]);
      if (item.type === "rule") parts.push(["selector", item.selector]);
      if (item.type === "decl") parts.push(["property", item.prop, item.value, !!item.important]);
    }
    const { line, column } = node.source.start;
    findings.push({ rule: "feature-css", message: CSS_MESSAGE, key: JSON.stringify(parts), line, column });
  });
  return findings;
}

function findings(path, text) {
  if (STYLES.test(path)) return cssFindings(path, text);
  const kind = /\.[cm]?ts$/i.test(path) ? ts.ScriptKind.TS : ts.ScriptKind.TSX;
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind);
  if (source.parseDiagnostics.length) {
    const first = source.parseDiagnostics[0];
    const position = source.getLineAndCharacterOfPosition(first.start);
    throw new Error(`${path}:${position.line + 1}: cannot parse source: ${ts.flattenDiagnosticMessageText(first.messageText, " ")}`);
  }
  return inspectUi(source);
}

export function newViolations(path, before, after, from = path) {
  if (!isGuardedPath(path)) return [];
  if (!isGuardedPath(from)) before = null;
  if (STYLES.test(path) && (before === null || path !== from || !/\.css$/i.test(path))) {
    return [{ line: 1, column: 1, rule: "feature-css", message: CSS_MESSAGE }];
  }

  // Compare occurrences within this file and owner. Moving a line, reformatting
  // or editing unrelated code needs no waiver. Copies cannot reuse a finding.
  const current = findings(path, after);
  if (before === null || !current.length) return current;
  const remaining = new Map();
  for (const { key } of findings(from, before)) {
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }
  return current.filter(({ key }) => {
    const count = remaining.get(key) ?? 0;
    if (!count) return true;
    remaining.set(key, count - 1);
    return false;
  });
}
