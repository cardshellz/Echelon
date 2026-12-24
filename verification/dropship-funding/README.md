# Auto-reload funding credit fence

An actual provider failure recorded before Stripe settlement prevents any
spendable credit for the exact intent and clears pending credit. A local
worker exception is not definitive provider failure; a delayed exact
settlement may still post once. A replay or wrong provider identity must
not create a second posting, and a late worker error must not erase an
already-settled credit.

The real Batch 1 disposable PostgreSQL tests exercise the repository and
wallet service for these scenarios, including exact conflict/refusal,
concurrent duplicate provider events, a pending/failure race and a delayed
webhook after a local worker failure. There are no live funding calls.

The bounded model explores one reserved funding intent, a pending credit
and one settled credit of a fixed synthetic denomination, definitive
provider failure, a local unconfirmed worker and duplicate/mismatched
events. It does not model actual Stripe charge creation, multiple funding
intents, card fees, ACH reversals after settlement, webhooks authentication,
vendor authorization or provider connectivity.

| Configuration | Observed |
|---|---|
| AutoReloadFundingFence.cfg | Pass: 23 generated, 7 distinct, queue empty |
| funding-duplicate-post.cfg | OneCredit violates (exit 12) |
| funding-ignore-identity.cfg | ExactProviderIdentity violates (exit 12) |
| funding-ignore-provider-failure.cfg | DefinitiveFailureBlocksCredit violates (exit 12) |
| funding-late-local-erases.cfg | SettledDoesNotRegress violates (exit 12) |

No production wallet, card, credit, vendor or provider data was accessed.
