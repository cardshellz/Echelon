--------------------------- MODULE NotificationDedupe -----------------------
EXTENDS Naturals
CONSTANT Fault
Actors == {"A","B"}
VARIABLES lockOwner, phase, rows, hints
vars == <<lockOwner,phase,rows,hints>>
Init == /\ lockOwner="none" /\ phase=[a \in Actors |-> "idle"] /\ rows=0 /\ hints=0
Read(a) == /\ phase[a]="idle" /\ (lockOwner="none" \/ Fault="no-lock")
           /\ IF rows>0 THEN
                /\ phase'=[phase EXCEPT ![a]="suppressed"] /\ lockOwner'=lockOwner
              ELSE
                /\ phase'=[phase EXCEPT ![a]="checked"]
                /\ lockOwner'=IF Fault="no-lock" THEN "none" ELSE a
           /\ UNCHANGED <<rows,hints>>
Commit(a) == /\ phase[a]="checked"
             /\ rows'=rows+1 /\ phase'=[phase EXCEPT ![a]="committed"]
             /\ lockOwner'="none" /\ UNCHANGED hints
Rollback(a) == /\ phase[a]="checked" /\ phase'=[phase EXCEPT ![a]="idle"]
               /\ lockOwner'="none" /\ UNCHANGED <<rows,hints>>
Hint(a) == /\ phase[a]="committed" \/ (Fault="premature-hint" /\ phase[a]="checked")
           /\ hints'=hints+1 /\ phase'=[phase EXCEPT ![a]="hinted"]
           /\ UNCHANGED <<lockOwner,rows>>
Next == \E a \in Actors: Read(a) \/ Commit(a) \/ Rollback(a) \/ Hint(a)
Spec == Init /\ [][Next]_vars
OneRowPerKeyWindow == rows<=1
NoHintBeforeCommit == hints<=rows
=============================================================================
