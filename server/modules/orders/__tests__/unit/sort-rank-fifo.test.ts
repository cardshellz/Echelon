import { describe, expect, it } from "vitest";
import { computeSortRank } from "../../domain/sort-rank";

/**
 * Sort rank is DESC-sorted: higher value = higher priority.
 * ShipStation customField1 and pick queue must both sort DESC.
 */
describe("computeSortRank — DESC ordering (higher = higher priority)", () => {
  const SAME_DAY_MORNING = new Date("2025-05-30T10:00:00Z");
  const SAME_DAY_AFTERNOON = new Date("2025-05-30T14:00:00Z");
  const SAME_DAY_EVENING = new Date("2025-05-30T17:00:00Z");
  const SLA_DEADLINE = new Date("2025-06-04T17:00:00Z");

  it("negative legacy priority is still unheld; only WMS hold controls the hold bit", () => {
    expect(computeSortRank({ priority: -1, onHold: 0 }).split("-")[0]).toBe("1");
    expect(computeSortRank({ priority: 9999, onHold: 1 }).split("-")[0]).toBe("0");
  });

  it("older order ranks above newer order — higher sort_rank (same priority, same SLA)", () => {
    const early = computeSortRank({
      priority: 100,
      onHold: false,
      slaDueAt: SLA_DEADLINE,
      orderPlacedAt: SAME_DAY_MORNING,
    });
    const late = computeSortRank({
      priority: 100,
      onHold: false,
      slaDueAt: SLA_DEADLINE,
      orderPlacedAt: SAME_DAY_AFTERNOON,
    });
    expect(early > late).toBe(true);
  });

  it("three same-day orders sort oldest-first (FIFO) in DESC", () => {
    const ranks = [SAME_DAY_MORNING, SAME_DAY_AFTERNOON, SAME_DAY_EVENING].map(
      (placed) =>
        computeSortRank({
          priority: 100,
          onHold: false,
          slaDueAt: SLA_DEADLINE,
          orderPlacedAt: placed,
        }),
    );
    const sorted = [...ranks].sort().reverse();
    expect(ranks).toEqual(sorted);
  });

  it("same SLA deadline produces identical S component regardless of placement time", () => {
    const earlyParts = computeSortRank({
      priority: 100,
      onHold: false,
      slaDueAt: SLA_DEADLINE,
      orderPlacedAt: SAME_DAY_MORNING,
    }).split("-");
    const lateParts = computeSortRank({
      priority: 100,
      onHold: false,
      slaDueAt: SLA_DEADLINE,
      orderPlacedAt: SAME_DAY_EVENING,
    }).split("-");
    expect(earlyParts[2]).toBe(lateParts[2]);
  });

  it("earlier SLA deadline produces higher S component (more urgent, sorts first)", () => {
    const urgentSla = new Date("2025-06-02T17:00:00Z");
    const relaxedSla = new Date("2025-06-05T17:00:00Z");
    const urgent = computeSortRank({
      priority: 100,
      onHold: false,
      slaDueAt: urgentSla,
      orderPlacedAt: SAME_DAY_MORNING,
    }).split("-")[2];
    const relaxed = computeSortRank({
      priority: 100,
      onHold: false,
      slaDueAt: relaxedSla,
      orderPlacedAt: SAME_DAY_MORNING,
    }).split("-")[2];
    expect(Number(urgent) > Number(relaxed)).toBe(true);
  });

  it("earlier SLA deadline sorts before higher priority when both are not bumped", () => {
    const urgentStandard = computeSortRank({
      priority: 100,
      onHold: false,
      slaDueAt: new Date("2025-06-02T17:00:00Z"),
      orderPlacedAt: SAME_DAY_AFTERNOON,
    });
    const relaxedExpedited = computeSortRank({
      priority: 300,
      onHold: false,
      slaDueAt: new Date("2025-06-05T17:00:00Z"),
      orderPlacedAt: SAME_DAY_MORNING,
    });
    expect(urgentStandard > relaxedExpedited).toBe(true);
  });

  it("higher priority breaks ties when SLA deadline matches", () => {
    const standard = computeSortRank({
      priority: 100,
      onHold: false,
      slaDueAt: SLA_DEADLINE,
      orderPlacedAt: SAME_DAY_MORNING,
    });
    const expedited = computeSortRank({
      priority: 300,
      onHold: false,
      slaDueAt: SLA_DEADLINE,
      orderPlacedAt: SAME_DAY_AFTERNOON,
    });
    expect(expedited > standard).toBe(true);
  });

  it("null orderPlacedAt sorts last (zero age component)", () => {
    const noPlacement = computeSortRank({
      priority: 100,
      onHold: false,
      slaDueAt: SLA_DEADLINE,
      orderPlacedAt: null,
    });
    const withPlacement = computeSortRank({
      priority: 100,
      onHold: false,
      slaDueAt: SLA_DEADLINE,
      orderPlacedAt: SAME_DAY_MORNING,
    });
    expect(noPlacement < withPlacement).toBe(true);
  });

  it("null slaDueAt sorts last (zero SLA component)", () => {
    const withSla = computeSortRank({
      priority: 100,
      onHold: false,
      slaDueAt: SLA_DEADLINE,
      orderPlacedAt: SAME_DAY_MORNING,
    });
    const noSla = computeSortRank({
      priority: 100,
      onHold: false,
      slaDueAt: null,
      orderPlacedAt: SAME_DAY_MORNING,
    });
    expect(withSla > noSla).toBe(true);
  });

  it("on-hold orders sort after non-held orders", () => {
    const held = computeSortRank({
      priority: 100,
      onHold: true,
      slaDueAt: SLA_DEADLINE,
      orderPlacedAt: SAME_DAY_MORNING,
    });
    const notHeld = computeSortRank({
      priority: 100,
      onHold: false,
      slaDueAt: SLA_DEADLINE,
      orderPlacedAt: SAME_DAY_MORNING,
    });
    expect(held < notHeld).toBe(true);
  });

  it("bumped order (priority 9999) sorts first in DESC", () => {
    const bumped = computeSortRank({
      priority: 9999,
      onHold: false,
      slaDueAt: SLA_DEADLINE,
      orderPlacedAt: SAME_DAY_AFTERNOON,
    });
    const standard = computeSortRank({
      priority: 100,
      onHold: false,
      slaDueAt: SLA_DEADLINE,
      orderPlacedAt: SAME_DAY_MORNING,
    });
    expect(bumped > standard).toBe(true);
  });
});
