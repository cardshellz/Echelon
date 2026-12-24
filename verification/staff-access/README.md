# Operations Technical Audit capability coherence

Technical evidence is a dependent capability of Control Tower view. Granting
it does not imply adjacent order, picking, warehouse, inventory, shipment
or cost access. Separate configured roles may collectively provide both
unrestricted permissions; JSON-null or other restricted grants are not
global authority. The Master Admin access preview should disclose and
reject newly introduced incomplete access without automatically granting
the missing permission.

`TechnicalAccess` models two assigned/custom roles with independent base
view and technical grants (none, restricted, unrestricted), assignment and
revocation, and subsequent reads. TLC explored 1,944 generated / 324
distinct states; ignoring base view, interpreting a restricted base grant
as global, or granting view implicitly all violate a named invariant
(exit 12). It is bounded to this capability contract, not all legacy
workflow authorization.

Disposable PostgreSQL verified the actual effective staff snapshot owner
formerly returned technical access without the configured view grant. The
actual Express picking diagnostic route also performed its data read without
base view, even though the UI required both. Admin access-review preview
omitted the dependency. The corrected registry and explicit diagnostic
route guards align UI and API; two explicitly assigned unrestricted roles
provide the union, revocation removes the effective capability, and scoped
grants cannot silently broaden it. No live staff access was changed.
