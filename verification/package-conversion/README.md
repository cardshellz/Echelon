# Exclusive package conversion and reviewed authority

The two case outputs are deliberately exclusive: C2500 to P50 (50 packs
per case), and C5000 to P100 (50 packs per case). A path to any other
variant, including a chain through an allowed immediate target, is forbidden
once the reviewed restriction is configured. Counts validate yield, not
permission. A new catalog save must not replace the approved model, and
incompatible open conversion claims must block a rule change.

`ExclusiveConversion` models the four variants, a reviewed active graph, a
finite set of candidate graphs (legal, forbidden direct, forbidden indirect,
removed route), one open claim and catalog auto-sync. Reachability is checked
up to three edges (enough for a simple path among four vertices). TLC explored
64 generated / 12 distinct states. Deliberately ignore exclusivity, allow
removal of an open claim's route, or overwrite a reviewed model from catalog
sync: each negative control violates its named invariant (exit 12).

The actual PostgreSQL composition fixture
`inventory-cutover-composition.integration.test.ts` ("keeps the two exact case
outputs through draft, review, apply, stock planning and variant sync")
exercises the owner draft, review, activation, execution authority, ATP and
catalog sync with exactly these pack sizes. The separate actual PostgreSQL
`exclusive-package-conversion.integration.test.ts` enforces indirect route
rejection and open work protection. This bounded model is not proof that
the live product's exclusive-output limits have been configured; no
production access or catalog change is needed to run it.
