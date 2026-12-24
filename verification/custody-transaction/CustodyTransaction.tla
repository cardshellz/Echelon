---------------------- MODULE CustodyTransaction --------------------------
EXTENDS Naturals
CONSTANT Fault
\* One original two-unit physical pick, each with exact cost. The command is
\* the already-recorded unpick operation, not an unrestricted stock adjustment.
Requested == {1,2,3}
VARIABLES request, picked, restored, costUnits, journal, receipt, attempted
vars == <<request,picked,restored,costUnits,journal,receipt,attempted>>
Init == /\ request=0 /\ picked=2 /\ restored=0 /\ costUnits=2
        /\ journal=0 /\ receipt="none" /\ attempted=FALSE
Select(q) == /\ request=0 /\ q\in Requested /\ request'=q
             /\ UNCHANGED <<picked,restored,costUnits,journal,receipt,attempted>>
Attempt(phase) == /\ request>0 /\ receipt="none" /\ phase\in {"commit","crash"}
  /\ attempted'=TRUE /\ UNCHANGED request
  /\ IF request>picked THEN
       /\ receipt'="rejected"
       /\ IF Fault="partial-shortfall" THEN /\ picked'=0 /\ restored'=restored+picked /\ UNCHANGED <<costUnits,journal>>
          ELSE UNCHANGED <<picked,restored,costUnits,journal>>
     ELSE IF phase="crash" THEN
       /\ receipt'=IF Fault="crash-terminal" THEN "rejected" ELSE "none"
       /\ IF Fault="journal-outside-tx" THEN journal'=journal+request ELSE journal'=journal
       /\ UNCHANGED <<picked,restored,costUnits>>
     ELSE /\ picked'=picked-request /\ restored'=restored+request /\ costUnits'=costUnits-request
          /\ journal'=journal+request /\ receipt'="committed"
Replay == /\ receipt\in {"committed","rejected"}
          /\ UNCHANGED <<request,receipt,attempted>>
          /\ IF Fault="retry-terminal" /\ request<=picked /\ receipt="committed" THEN
               /\ picked'=picked-request /\ restored'=restored+request /\ costUnits'=costUnits-request /\ journal'=journal+request
             ELSE UNCHANGED <<picked,restored,costUnits,journal>>
Next == (\E q\in Requested:Select(q)) \/ (\E p\in {"commit","crash"}:Attempt(p)) \/ Replay
Spec == Init /\ [][Next]_vars
AtomicEvidence == picked+restored=2 /\ costUnits=picked /\ journal=restored
RejectedNoMovement == receipt="rejected" => restored=0 /\ journal=0 /\ costUnits=2
NoFalseTerminal == receipt="rejected" => request>2
OneRecordedOperation == receipt="committed" => restored=request
=============================================================================
