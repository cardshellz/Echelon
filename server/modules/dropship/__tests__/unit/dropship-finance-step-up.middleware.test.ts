import type { NextFunction, Request, Response } from "express";
import { describe, expect, it, vi } from "vitest";
import {
  createDropshipFinanceStepUpMiddleware,
  DROPSHIP_ADMIN_STEP_UP_PASSWORD_HEADER,
} from "../../interfaces/http/dropship-finance-step-up.middleware";

function makeReqRes(options: {
  userId?: string;
  passwordHeader?: string;
  bodyPassword?: string;
  ip?: string;
}) {
  const headers = new Map<string, string>();
  if (options.passwordHeader !== undefined) {
    headers.set(DROPSHIP_ADMIN_STEP_UP_PASSWORD_HEADER, options.passwordHeader);
  }
  const body: Record<string, unknown> = {
    reason: "Authorized financial operation",
    ...(options.bodyPassword !== undefined ? { currentPassword: options.bodyPassword } : {}),
  };
  const req = {
    session: options.userId ? { user: { id: options.userId } } : {},
    ip: options.ip ?? "198.51.100.10",
    body,
    header(name: string) {
      return headers.get(name.toLowerCase());
    },
  } as unknown as Request;

  let statusCode = 200;
  let jsonBody: unknown = null;
  const res = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(payload: unknown) {
      jsonBody = payload;
      return this;
    },
  } as unknown as Response;

  const next = vi.fn() as unknown as NextFunction;
  return { req, res, next, getResponse: () => ({ statusCode, jsonBody }) };
}

describe("createDropshipFinanceStepUpMiddleware", () => {
  it("denies staff who only hold dropship:manage_operations without dropship:manage_finance or full owner authority", async () => {
    const mw = createDropshipFinanceStepUpMiddleware(
      "settle_wallet",
      {
        hasPermissionFn: async (_userId, resource, action) =>
          resource === "dropship" && action === "manage_operations",
        loadActiveUserFn: async () => ({
          id: "ops-staff-1",
          active: 1,
          password: "hashed-password",
          mustChangePassword: false,
        }),
        comparePasswordFn: async () => true,
      },
      new Map(),
    );

    const { req, res, next, getResponse } = makeReqRes({
      userId: "ops-staff-1",
      passwordHeader: "correct-password",
    });
    await mw(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(getResponse().statusCode).toBe(403);
    expect(getResponse().jsonBody).toMatchObject({
      error: { code: "DROPSHIP_FINANCE_AUTHORITY_REQUIRED" },
    });
  });

  it("blocks unattended sessions missing password confirmation, locks out after 5 wrong attempts, and succeeds with valid owner password", async () => {
    const attemptStore = new Map();
    const mw = createDropshipFinanceStepUpMiddleware(
      "wallet_manual_credit",
      {
        hasPermissionFn: async (_userId, resource, action) =>
          (resource === "dropship" && action === "manage_operations")
          || (resource === "users" && action === "manage_roles"),
        loadActiveUserFn: async () => ({
          id: "owner-1",
          active: 1,
          password: "hashed-owner-password",
          mustChangePassword: false,
        }),
        comparePasswordFn: async (plain) => plain === "OwnerSecret!2026",
        nowMs: () => 1_700_000_000_000,
      },
      attemptStore,
    );

    // 1. Missing password header -> 401 DROPSHIP_FINANCE_STEP_UP_REQUIRED
    const missing = makeReqRes({ userId: "owner-1" });
    await mw(missing.req, missing.res, missing.next);
    expect(missing.next).not.toHaveBeenCalled();
    expect(missing.getResponse().statusCode).toBe(401);
    expect(missing.getResponse().jsonBody).toMatchObject({
      error: { code: "DROPSHIP_FINANCE_STEP_UP_REQUIRED" },
    });

    // 2. Valid owner password -> succeeds and strips any body currentPassword
    const valid = makeReqRes({
      userId: "owner-1",
      bodyPassword: "OwnerSecret!2026",
    });
    await mw(valid.req, valid.res, valid.next);
    expect(valid.next).toHaveBeenCalledTimes(1);
    expect(valid.req.body).not.toHaveProperty("currentPassword");

    // 3. 5 wrong passwords -> 403 each time, then 6th attempt -> 429 lockout even with right password
    for (let i = 0; i < 5; i += 1) {
      const bad = makeReqRes({
        userId: "owner-1",
        passwordHeader: `wrong-${i}`,
      });
      await mw(bad.req, bad.res, bad.next);
      expect(bad.next).not.toHaveBeenCalled();
      expect(bad.getResponse().statusCode).toBe(403);
    }

    const lockedOut = makeReqRes({
      userId: "owner-1",
      passwordHeader: "OwnerSecret!2026",
    });
    await mw(lockedOut.req, lockedOut.res, lockedOut.next);
    expect(lockedOut.next).not.toHaveBeenCalled();
    expect(lockedOut.getResponse().statusCode).toBe(429);
    expect(lockedOut.getResponse().jsonBody).toMatchObject({
      error: { code: "DROPSHIP_FINANCE_STEP_UP_LOCKED" },
    });
  });
});
