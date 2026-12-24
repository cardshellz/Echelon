# Claim lineage

Bounded design model: an original claim, two same-order successor candidates and one foreign-order candidate. A replacement must preserve the original command and movement evidence, produce its own receipt, and be unique per predecessor. Negative controls permit a cross-order successor, a second successor, receipt reuse, command rewrite, or movement rewrite.

Implementation evidence: `server/modules/inventory-planning/__tests__/integration/inventory-availability-claim-lineage.integration.test.ts` checks the installed same-order foreign key, predecessor uniqueness, replacement lineage trigger, and append-only evidence constraints. The model does not prove multi-generation route planning, concurrent stock availability, or connected fulfillment.
