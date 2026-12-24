# Receiving fill-uncounted admission

The owner command may populate an uncounted line only from the current
reviewed version, with neither raw damaged counts nor quarantine history.
Damage is physical evidence even before a quarantine observation exists.
A bulk fill must not manufacture accepted packs from an expected quantity.
A separate explicit custody resolution governs accepted and held quantities.

`FillUncounted` checks a bounded receipt with one line, ten expected packs,
two potentially damaged, up to two version changes, and one fill attempt.
The model checks the state at admission, not that damage can never be
recorded after a valid fill. TLC explored 77 generated / 56 distinct states.
Both negative controls (ignore raw damage or the reviewed version) violate
the invariant; this is a bounded model, not proof of all receiving workflows.

The disposable PostgreSQL test exercises the actual receiving service:
a line with zero accepted and two damaged was incorrectly filled to ten
accepted (without creating a lot yet). A separate actual quarantine view
incorrectly enabled Fill uncounted before a custody observation existed.
The corrected owner command rejects before mutation; the view disables the
action. A late-damage fixture holds the inventory graph lock through commit
and verifies the waiting command cannot overwrite newly saved evidence.
No production receipt, stock or cost changed in this verification.
