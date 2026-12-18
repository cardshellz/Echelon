# G03 release safety checks

Run `node scripts/dropship-release-checks/run.mjs` from the Echelon root with Node 24,
locked dependencies and local PostgreSQL 17. See the [Stage 0 setup and isolation limits](../dropship-stage0/README.md).
Use a trusted checkout without environment files. The runner accepts no arguments.
Only a zero exit with `"passed":true` is a pass. Preserve stdout, stderr and the candidate revision.
An unexecuted, failed, duplicated, skipped or unknown case, failed guard check or harness failure blocks release.
The files use `.release.ts` to keep the fixtures inside this runner. The Dropship Stage 0
workflow invokes it after the isolation rehearsal, inside the same offline container.
The release runner creates a separate cluster and fails the workflow on any missing or failing case.

| Check | Required outcome |
| --- | --- |
| F03.response, F03.write | After a lost provider response or injected wallet write failure, the retry must reconcile one confirmed payment with exactly one ledger credit. |
| F03.restored | A balance restored before retry prevents another confirmation. |
| O01.resolved, O01.ebay-no-variant | After a full stop refund, computed and manual inspection paths leave zero additional credit. |
| B01.list, B01.checkout | A disabled channel hides its plan and prevents checkout. |
| B03.cancel, B03.invoice, B03.suspension | A delayed event preserves cancellation or payment success. A billing update preserves staff suspension. |
| B05.lock | During the simulated checkout call, a separate connection can read subscriptions within the 500 ms lock timeout. |
| C02.ebay, C02.shopify | A mixed order must reach neither provider after expiry or repeat processing. Keep a visible exception. |
| C05.pending, C05.shopify | An empty eBay 202 and a Shopify job still running cannot confirm cancellation. |
| O02.shipped, O02.partial, O02.control | Exclude fulfilled demand, withhold ambiguous quantities and keep open demand. |
| O03.accept, O05.malformed, O08.variant | Resolve the correct listing, isolate a malformed sale, and match the accepted return line when the SKU repeats. |
| N02.control, N02.counts, N02.recurrence | Alert on a critical cause once, deduplicate count changes and alert again on recurrence. |
| N03.control, N03.isolation, N04.retry | Keep a transient miss quiet, continue polling after a failed insert and recover the same notice once. |
| N06.thresholds, N06.flapping, N06.recovery | Request an eBay import banner at 10 minutes and email at 30 minutes. Avoid repeated email. Require two healthy observations and reconciliation before resolving. |

Repeat the [U01 account switches](../../test/dropship-stage0/u01.release.ts) from the Stage 0 workflow with installed Chrome and Node 24 using
`node node_modules/@playwright/test/cli.js test -c test/dropship-stage0/u01.config.ts`.
The checks use an in-memory app bundle without CSS and offline Chrome with intercepted requests. The two-tab case rotates an HTTP-only fixture cookie, withholds a wallet response across sign-out and checks the old tab before and after explicit reopening.
It must exit zero before release. The server suite cannot substitute for this test.
The fixtures are in [test/dropship-stage0](../../test/dropship-stage0).

The two isolated databases contain synthetic records. Financial checks use selected Dropship
migrations with stand-ins for adjoining schemas. The OMS stop verdict, return fee policy and
vendor provisioning are supplied. The restored-balance control simulates a balance change.
Legacy subscription checks use selected Echelon baseline tables plus relevant Shellz columns.
Stripe, eBay and Shopify calls, notification delivery and signature verification are simulated. In-app requests stand in for banner timing. This suite checks local decisions and
writes. It cannot establish live charge counts, actual webhook delivery or deployed schema parity.
