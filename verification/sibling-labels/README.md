# Sibling label materialization

Bounded design model: two compatible sibling labels allocating 2 and 1 units of the same source line; one incompatible label. Provider observation is independent of the application transaction. Application activation atomically records the exact physical allocation and an outbound fulfillment push, with rollback and duplicate observation possible. Faults borrow a different variant, materialize a duplicate label, or commit physical rows without their push.

Implementation evidence: `server/modules/shipping/__tests__/integration/ordinary-split-parcels.integration.test.ts` tests concurrent sibling arrivals, duplicates, incompatible child lineage and rollback after activation writes. The dispatch step models local command identity, not exactly-once external provider acceptance; current channel-side reconciliation and carrier/account behavior remain separate acceptance gates.
