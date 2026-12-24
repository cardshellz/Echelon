import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  runWithContext,
  getContext,
  enrichContext,
  AppError,
  classify,
  logger,
  setLogLevel,
  getLogLevel,
  resolveLogLevel,
  reportError,
} from "../../observability";

describe("log-context :: AsyncLocalStorage", () => {
  it("runWithContext provides context inside the callback", () => {
    let captured: any;
    runWithContext({ correlationId: "abc-123", omsOrderId: 42 }, () => {
      captured = getContext();
    });
    expect(captured).toMatchObject({
      correlationId: "abc-123",
      omsOrderId: 42,
    });
  });

  it("generates a correlationId when not provided", () => {
    let captured: any;
    runWithContext({}, () => {
      captured = getContext();
    });
    expect(captured?.correlationId).toBeDefined();
    expect(typeof captured?.correlationId).toBe("string");
    expect(captured?.correlationId.length).toBeGreaterThan(0);
  });

  it("getContext returns undefined outside runWithContext", () => {
    expect(getContext()).toBeUndefined();
  });

  it("enrichContext adds fields to current context", () => {
    let captured: any;
    runWithContext({ correlationId: "x" }, () => {
      enrichContext({ wmsOrderId: 99, shipmentId: 501 });
      captured = getContext();
    });
    expect(captured).toMatchObject({
      correlationId: "x",
      wmsOrderId: 99,
      shipmentId: 501,
    });
  });
});

describe("errors :: AppError + classify", () => {
  it("AppError carries code, context, errorClass, httpStatus", () => {
    const err = new AppError({
      code: "ORDER.NOT_FOUND",
      message: "Order 123 not found",
      context: { orderId: 123 },
      errorClass: "permanent",
      httpStatus: 404,
    });
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe("ORDER.NOT_FOUND");
    expect(err.errorClass).toBe("permanent");
    expect(err.httpStatus).toBe(404);
    expect(err.context).toEqual({ orderId: 123 });
    expect(err.message).toBe("Order 123 not found");
  });

  it("defaults to transient / 500", () => {
    const err = new AppError({ code: "X", message: "boom" });
    expect(err.errorClass).toBe("transient");
    expect(err.httpStatus).toBe(500);
  });

  it("classify returns errorClass from AppError directly", () => {
    const err = new AppError({
      code: "X",
      message: "test",
      errorClass: "fatal",
    });
    expect(classify(err)).toBe("fatal");
  });

  it("classify detects permanent patterns", () => {
    expect(classify(new Error("already shipped — cannot cancel"))).toBe("permanent");
    expect(classify(new Error("unique constraint violation"))).toBe("permanent");
    expect(classify(new Error("duplicate key value"))).toBe("permanent");
    expect(classify(new Error("violates foreign key"))).toBe("permanent");
  });

  it("classify detects fatal codes", () => {
    const err: any = new Error("connection refused");
    err.code = "ECONNREFUSED";
    expect(classify(err)).toBe("fatal");
  });

  it("classify defaults to transient for unknown errors", () => {
    expect(classify(new Error("timeout"))).toBe("transient");
    expect(classify("some string error")).toBe("transient");
  });
});

describe("logger :: structured output & FND-7 safety guarantees", () => {
  let stdoutSpy: ReturnType<typeof vi.spyOn>;
  let stderrSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    setLogLevel("debug");
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
    setLogLevel("info");
  });

  it("info writes JSON to stdout", () => {
    logger.info("order.created", { outcome: "success", orderId: 42 });
    expect(stdoutSpy).toHaveBeenCalledOnce();
    const line = JSON.parse(stdoutSpy.mock.calls[0][0] as string);
    expect(line.level).toBe("info");
    expect(line.action).toBe("order.created");
    expect(line.outcome).toBe("success");
    expect(line.ts).toBeDefined();
  });

  it("error writes JSON to stderr", () => {
    logger.error("db.query_failed", { error_code: "TIMEOUT" });
    expect(stderrSpy).toHaveBeenCalledOnce();
    const line = JSON.parse(stderrSpy.mock.calls[0][0] as string);
    expect(line.level).toBe("error");
    expect(line.action).toBe("db.query_failed");
  });

  it("merges ALS context into log line", () => {
    runWithContext({ correlationId: "req-abc", omsOrderId: 7 }, () => {
      logger.info("test.action");
    });
    const line = JSON.parse(stdoutSpy.mock.calls[0][0] as string);
    expect(line.correlationId).toBe("req-abc");
    expect(line.omsOrderId).toBe(7);
  });

  it("respects log level filtering", () => {
    setLogLevel("warn");
    logger.debug("should.skip");
    logger.info("should.skip");
    logger.warn("should.emit");
    expect(stdoutSpy).not.toHaveBeenCalled();
    expect(stderrSpy).toHaveBeenCalledOnce();
  });

  it("falls back to info instead of suppressing errors when given an invalid log level (OBS-02)", () => {
    expect(resolveLogLevel("INVALID_LEVEL")).toBe("info");
    expect(resolveLogLevel("  WARN  ")).toBe("warn");
    setLogLevel("not_a_real_level");
    expect(getLogLevel()).toBe("info");

    logger.debug("should.skip.at.info");
    logger.error("must.not.be.suppressed", { error_code: "CRITICAL_ERR" });
    expect(stdoutSpy).not.toHaveBeenCalled();
    expect(stderrSpy).toHaveBeenCalledOnce();
    const line = JSON.parse(stderrSpy.mock.calls[0][0] as string);
    expect(line.action).toBe("must.not.be.suppressed");
  });

  it("redacts credential naming variants, embedded authorization and database authentication in log text", () => {
    logger.error("test.redaction",{
      context:{accessToken:"syntheticAccessValue",refreshToken:"syntheticRefreshValue",clientSecret:"syntheticClientValue",
        DATABASE_URL:"postgresql://fixture:syntheticDatabaseValue@host.invalid/db",passwordHash:"syntheticHashValue",
        providerApiKey:"syntheticApiValue",webhookUrl:"https://fixture.invalid/syntheticWebhookValue",leaseToken:"safe-lease",orderId:17},
      detail:JSON.stringify({nested:{clientSecret:"syntheticJsonValue"},serialized:JSON.stringify({refreshToken:"syntheticDoubleEncodedValue"}),safeField:"preserved"}),
      url:"https://host.invalid/path?access_token=syntheticQueryOnly&safe=true",
      error:new Error("Cannot connect postgresql://fixture:syntheticDsnValue@host.invalid/db; authorization=Bearer syntheticBearerValue; access_token=syntheticQueryValue"),
    });
    const line=String(stderrSpy.mock.calls[0][0]);
    for(const secret of ["syntheticAccessValue","syntheticRefreshValue","syntheticClientValue","syntheticDatabaseValue",
      "syntheticHashValue","syntheticApiValue","syntheticWebhookValue","syntheticJsonValue","syntheticDsnValue",
      "syntheticBearerValue","syntheticQueryValue","syntheticQueryOnly","syntheticDoubleEncodedValue"])expect(line).not.toContain(secret);
    expect(line).toContain("host.invalid");expect(line).toContain("safe-lease");expect(line).toContain("preserved");
    expect(JSON.parse(line).context.orderId).toBe(17);
  });

  it("retains useful identifiers while exercising credential spelling and serialization variants",()=>{
    const bases=["access_token","refresh_token","client_secret","api_key","private_key","database_url","webhook_url"];
    const keys=bases.flatMap(key=>[key,key.toUpperCase(),key.replaceAll("_","-"),key.replace(/_([a-z])/g,(_,c)=>c.toUpperCase())]);
    for(const key of keys){
      const secret="syntheticCredentialMarker";
      logger.error("test.credential_forms",{payload:{[key]:secret,leaseToken:"safe-lease",sourceCommit:"abc123"},detail:JSON.stringify({[key]:secret}),text:`${key}=${secret}`});
    }
    expect(stderrSpy).toHaveBeenCalledTimes(keys.length);
    for(const [raw] of stderrSpy.mock.calls){
      expect(String(raw)).not.toContain("syntheticCredentialMarker");
      expect(String(raw)).toContain("safe-lease");
      expect(String(raw)).toContain("abc123");
    }
  });

  it("never executes a credential getter and omits oversized free text",()=>{
    const access=vi.fn(()=>{throw new Error("Must not read a credential getter");});
    const data=Object.defineProperty({safeField:"kept"},"refreshToken",{enumerable:true,get:access});
    logger.error("test.redaction",{data,oversize:"x".repeat(33000)+"syntheticOversizeValue"});
    const line=JSON.parse(String(stderrSpy.mock.calls[0][0]));
    expect(access).not.toHaveBeenCalled();
    expect(line.data).toEqual({safeField:"kept",refreshToken:"[REDACTED]"});
    expect(line.oversize).toBe("[Oversize log text omitted]");
  });

  it("never throws on circular references, BigInt values, or sink write errors, and redacts sensitive fields (OBS-02)", () => {
    const cyclic: Record<string, unknown> = {
      orderId: BigInt(9001),
      client_secret: "shpss_super_secret",
      nested: {
        Authorization: "Bearer secret-jwt",
        safeField: "kept",
      },
    };
    cyclic.self = cyclic;

    expect(() => {
      logger.error("oauth.callback_failed", { payload: cyclic });
    }).not.toThrow();

    expect(stderrSpy).toHaveBeenCalledOnce();
    const line = JSON.parse(stderrSpy.mock.calls[0][0] as string);
    expect(line.action).toBe("oauth.callback_failed");
    expect(line.payload.orderId).toBe("9001");
    expect(line.payload.client_secret).toBe("[REDACTED]");
    expect(line.payload.nested.Authorization).toBe("[REDACTED]");
    expect(line.payload.nested.safeField).toBe("kept");
    expect(line.payload.self).toBe("[Circular]");

    stderrSpy.mockImplementation(() => {
      throw new Error("broken pipe");
    });
    expect(() => {
      logger.error("sink.broken_pipe", { outcome: "failed" });
    }).not.toThrow();
  });
});

describe("reportError :: bounded & redacted alert delivery (OBS-06)", () => {
  let stderrSpy: ReturnType<typeof vi.spyOn>;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    setLogLevel("debug");
    vi.stubEnv("OMS_OPS_ALERT_WEBHOOK_URL", "https://alerts.example.test/webhook");
  });

  afterEach(() => {
    stderrSpy.mockRestore();
    globalThis.fetch = originalFetch;
    vi.unstubAllEnvs();
    setLogLevel("info");
  });

  it("does not forward unstructured credentials through the alert body", async()=>{
    const fakeFetch=vi.fn().mockResolvedValue({ok:true,status:200});
    globalThis.fetch=fakeFetch as unknown as typeof fetch;
    await reportError(new AppError({code:"TEST.AUTH",message:"Cannot reach https://fixture:syntheticAlertPassword@host.invalid/path?refresh_token=syntheticAlertToken",errorClass:"permanent"}),
      {context:{clientSecret:"syntheticAlertClient",channelId:36}});
    const body=String(fakeFetch.mock.calls[0][1].body);
    expect(body).not.toMatch(/syntheticAlertPassword|syntheticAlertToken|syntheticAlertClient/);
    expect(body).toContain("host.invalid");expect(body).toContain("channelId");
  });

  it("redacts secrets from alert payload, attaches an abort signal, and logs non-2xx alert outcomes without throwing", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 503,
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const err = new AppError({
      code: "CHANNEL.AUTH_FAILED",
      message: "Permanent token failure",
      errorClass: "permanent",
    });

    await expect(
      reportError(err, {
        action: "channel.sync",
        context: {
          channelId: 36,
          access_token: "shpat_secret_value",
          client_secret: "shpss_secret_value",
        },
      }),
    ).resolves.toBeUndefined();

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://alerts.example.test/webhook");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const parsedBody = JSON.parse(String(init.body)) as { content: string };
    expect(parsedBody.content).toContain('"channelId": 36');
    expect(parsedBody.content).toContain("[REDACTED]");
    expect(parsedBody.content).not.toContain("shpat_secret_value");
    expect(parsedBody.content).not.toContain("shpss_secret_value");

    const emittedLines = stderrSpy.mock.calls.map((call: unknown[]) => JSON.parse(String(call[0])));
    expect(emittedLines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          level: "error",
          action: "channel.sync",
          access_token: "[REDACTED]",
          client_secret: "[REDACTED]",
        }),
        expect.objectContaining({
          level: "warn",
          action: "alert.webhook_non_2xx",
          status: 503,
          error_code: "CHANNEL.AUTH_FAILED",
        }),
      ]),
    );
  });
});
