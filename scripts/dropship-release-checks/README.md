# G03 release safety checks

Run `node scripts/dropship-release-checks/run.mjs` from the Echelon root with Node 24,
locked dependencies and local PostgreSQL 17. See the [Stage 0 setup and isolation limits](../dropship-stage0/README.md).
Use a trusted checkout without environment files. The runner accepts no arguments.
Only a zero exit with `"passed":true` is a pass. Preserve stdout, stderr and the candidate revision.
An unexecuted, failed, duplicated, skipped or unknown case, failed guard check or harness failure blocks release.
The files use `.release.ts` for explicit opt-in while these checks are red.

| Check | Required outcome |
| --- | --- |
| F03.response, F03.write | After a lost provider response or injected wallet write failure, the retry must reconcile one confirmed payment with exactly one ledger credit. |
| F03.restored | A balance restored before retry prevents another confirmation. |
| O01.resolved, O01.ebay-no-variant | After a full stop refund, computed and manual inspection paths leave zero additional credit. |
| B01.list, B01.checkout | A disabled channel hides its plan and prevents checkout. |
| B03.cancel, B03.invoice, B03.suspension | A delayed event preserves cancellation or payment success. A billing update preserves staff suspension. |
| B05.lock | During the simulated checkout call, a separate connection can read subscriptions within the 500 ms lock timeout. |

The two isolated databases contain synthetic records. Financial checks use selected Dropship
migrations with stand-ins for adjoining schemas. The OMS stop verdict, return fee policy and
vendor provisioning are supplied. The restored-balance control simulates a balance change.
Legacy subscription checks use selected Echelon baseline tables plus relevant Shellz columns.
Stripe calls and signature verification are simulated. This suite checks local decisions and
writes. It cannot establish live charge counts, actual webhook delivery or deployed schema parity.
