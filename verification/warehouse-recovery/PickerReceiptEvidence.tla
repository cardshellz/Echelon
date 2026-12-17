----------------------- MODULE PickerReceiptEvidence -----------------------
EXTENDS Naturals

CONSTANT Fault
VARIABLES count, committed, retained, displayed, disposition
vars == <<count, committed, retained, displayed, disposition>>

Init ==
    /\ count = 2
    /\ committed = "none"
    /\ retained = TRUE
    /\ displayed = 2
    /\ disposition = "unknown"

\* A and B both target the same absolute count; only one can commit.
Commit(id) ==
    /\ count = 2
    /\ count' = 3
    /\ committed' = id
    /\ UNCHANGED <<retained, displayed, disposition>>

Refresh ==
    /\ displayed' = count
    /\ IF Fault = "trust-count" /\ retained /\ count = 3
       THEN /\ retained' = FALSE
            /\ disposition' = "confirmed-A"
       ELSE UNCHANGED <<retained, disposition>>
    /\ UNCHANGED <<count, committed>>

LookupA ==
    /\ retained
    /\ committed = "A"
    /\ retained' = FALSE
    /\ disposition' = "confirmed-A"
    /\ UNCHANGED <<count, committed, displayed>>

RejectA ==
    /\ retained
    /\ committed = "B"
    /\ retained' = FALSE
    /\ disposition' = "rejected-A"
    /\ UNCHANGED <<count, committed, displayed>>

Next == (\E id \in {"A", "B"}: Commit(id)) \/ Refresh \/ LookupA \/ RejectA
Spec == Init /\ [][Next]_vars

ExactConfirmation == disposition # "confirmed-A" \/ committed = "A"
UnknownRetained == disposition # "unknown" \/ retained
CountBackedByOneCommit == count = 2 + (IF committed = "none" THEN 0 ELSE 1)

=============================================================================
