# Current membership identity resolution

The current Echelon member directory treats the numeric Shopify customer ID
and its normalized GID as one candidate set. If exactly one direct member is
found, that member wins. A merged-customer alias is fallback only when
there is no direct match. Multiple matches within the authoritative set
produce ambiguity, not an arbitrary member or entitlement. Of two
subscriptions, the newer eligible active/pending-downgrade record wins;
cancelled or expired subscriptions are not current plans.

The bounded model enumerates two possible members or no match across direct
and alias forms and active/pending/cancelled/expired statuses for old/new
subscription records. It verifies the pure selection contract against all
1,296 modeled inputs. Existing real PostgreSQL member-directory tests
exercise direct GID, merged alias, numeric/GID conflict, current-plan view,
ended subscription and unknown customer. No connected membership or Shopify
record is used. This does not prove live account authentication, alias
maintenance, provider/customer order access, billing, renewal, price
calculation or the external Club app's deployed view.

| Configuration | Observed |
|---|---|
| MemberIdentity.cfg | Pass: 2,592 generated/distinct states, queue empty |
| member-ignore-direct-conflict.cfg | NoAmbiguousSelection violates (exit 12) |
| member-prefer-alias.cfg | NoAmbiguousSelection violates (exit 12) |
| member-use-cancelled.cfg | OnlyCurrentEligiblePlan violates (exit 12) |
