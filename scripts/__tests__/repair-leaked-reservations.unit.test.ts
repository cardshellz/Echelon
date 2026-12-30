import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { rejectRetiredReservationRepair, RETIRED_RESERVATION_REPAIR_MESSAGE } from "../repair-leaked-reservations";

describe("retired legacy reservation repair", () => {
  it("rejects before any database work", () => {
    expect(() => rejectRetiredReservationRepair()).toThrowError(
      expect.objectContaining({ code: "LEGACY_RESERVATION_REPAIR_RETIRED" }),
    );
  });

  it.each([{ flags: [] }, { flags: ["--apply"] }, { flags: ["--picked=max", "--variant=207", "--apply"] }])(
    "fails closed at the CLI entry point for $flags",
    ({ flags }) => {
      const result = spawnSync(process.execPath, ["--import", "tsx", "scripts/repair-leaked-reservations.ts", ...flags], {
        encoding: "utf8",
        env: { ...process.env, DATABASE_URL: "", EXTERNAL_DATABASE_URL: "" },
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(RETIRED_RESERVATION_REPAIR_MESSAGE);
      expect(result.stdout).toBe("");
    },
  );
});
