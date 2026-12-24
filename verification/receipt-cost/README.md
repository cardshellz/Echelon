# Physical receipt and receipt-cost recovery

Receipt close is not an AP reconciliation result. A physical receipt, its
stock/lot journal and durable cost request must commit together; later cost
failure cannot justify receiving again. With unchanged financial inputs,
manual retries and automatic continuation converge on one application.
A delayed automatic failure must not regress a more recent applied state.

`ReceiptCostRecovery` models one physical receipt, one immutable cost request
and one unchanged financial evidence revision. TLC explored 11 generated / 9
distinct states. Missing durable request, duplicate receipt, duplicate cost
application, and a stale failure overwriting a later successful application
each violate their named invariant (exit 12). This small model does not
constrain legitimate new cost revisions or multiple independent components.

The actual disposable PostgreSQL AP audit failure case in
`receiving-cost-application.integration.test.ts` commits stock and a durable
request while the financial application rolls back, replays the receipt
without receiving twice, then applies cost once and preserves that result
across another retry. Related cases serialize delayed automatic failures
and manual success. The new typed trace shows a **committed receipt**,
**observed retry-required cost queue**, **replay**, and **observed applied cost
queue** separately. An injected post-commit exception leaves one receipt
and request and records **unconfirmed follow-up**, not a rollback.
No production response, cost application, inventory change or provider
acceptance is established by these tests.
