# Accepted supplier invoice payment fence

The modeled AP invoice has a matched amount derived from accepted pieces.
Two prepared ordinary payments cannot both spend the same approved amount.
At commit the current invoice source and matched balance are authoritative.
Paying a disputed amount requires an independent current grant, exact
disputed amount and current reviewed settlement version. A missing PO
source blocks payment even with override. A replay of a committed command
does not create another cash posting.

The actual disposable invoice settlement tests cover matched receipts
despite stale cache, simultaneous payments against one ceiling, missing
source refusal, exact current reviewed dispute override/grant, audit
rollback, and immutable override replay. The model contains two independent
command identities, one acceptance increase, missing-source change and
grant revocation. It is an admission and posting boundary, not a full
accounting model (freight, tax, multiple invoices, bank rails, cash accounting
and supplier provider acceptance remain independent evidence).

| Configuration | Observed |
|---|---|
| AcceptedPaymentFence.cfg | Pass: 3,531 generated, 1,385 distinct, queue empty |
| payment-duplicate-replay.cfg | OnePostingPerCommand violates (exit 12) |
| payment-ignore-source.cfg | CurrentMatchedPaymentAuthority violates (exit 12) |
| payment-stale-match.cfg | CurrentMatchedPaymentAuthority violates (exit 12) |
| payment-stale-override.cfg | CurrentMatchedPaymentAuthority violates (exit 12) |

No production payment, supplier, invoice or banking data was accessed.
