# Direct .ops checkout: Stripe refund delivery gate

Before opening direct checkout, confirm the configured Stripe endpoint for
`/api/webhooks/dropship/stripe` (or its existing alias) is subscribed to
`refund.updated` and `refund.failed`, in addition to the subscription and
invoice events. Verify the endpoint secret and the events in Stripe test mode.
Do not assume deploying the application changes Stripe's event registration.

Generate a test duplicate with a winning Shopify entitlement. Verify cancellation
interruption, a pending refund that succeeds, and a pending refund that fails.
Deliver signed callback events with no browser retry, including duplicate and
out-of-order delivery. Compare the canceled subscription, invoice, payment,
currency, and cumulative succeeded refund amount in Stripe. The winner must
remain untouched. A failed attempt may make one bounded replacement for the
same remaining amount; it must not create a second successful credit.

The Stripe refund object is the authority for status. The existing Stripe
webhook inbox records the provider event and refund ID under
`subscription_refund_lifecycle`. Review any such inbox entries in `failed` or
`requires_review` and Stripe undelivered events; do not issue a manual refund
until checking the exact payment and all existing refund statuses and amounts.
Treat canceled refunds, exhausted retries, and mismatched provider evidence as
operator review. A pending or action-required refund is not returned cash.
