--------------------------- MODULE EditPushFailure ---------------------------
EXTENDS Naturals
CONSTANT Fault
VARIABLES editOwned, held, lease, startedLease, startedEdit, failure, phase,
          attempts, retryState, review, unsafe
vars == <<editOwned,held,lease,startedLease,startedEdit,failure,phase,attempts,retryState,review,unsafe>>
Init == /\ editOwned \in BOOLEAN /\ held \in BOOLEAN /\ lease=1
        /\ startedLease=0 /\ startedEdit=FALSE /\ failure="none" /\ phase="idle"
        /\ attempts=4 /\ retryState="pending" /\ review=FALSE /\ unsafe=FALSE
Start(kind) == /\ phase="idle" /\ kind \in {"permanent","transient"}
               /\ startedLease'=lease /\ startedEdit'=editOwned /\ failure'=kind /\ phase'="failed"
               /\ UNCHANGED <<editOwned,held,lease,attempts,retryState,review,unsafe>>
AcquireEdit == /\ ~editOwned /\ editOwned'=TRUE
               /\ UNCHANGED <<held,lease,startedLease,startedEdit,failure,phase,attempts,retryState,review,unsafe>>
ReleaseEdit == /\ editOwned /\ editOwned'=FALSE
               /\ UNCHANGED <<held,lease,startedLease,startedEdit,failure,phase,attempts,retryState,review,unsafe>>
Reclaim == /\ lease=1 /\ lease'=2
           /\ UNCHANGED <<editOwned,held,startedLease,startedEdit,failure,phase,attempts,retryState,review,unsafe>>
CanStamp == ~editOwned /\ lease=startedLease
FaultAllowsStamp == (Fault="guard-first" /\ held /\ editOwned)
                    \/ (Fault="ignore-edit-race" /\ ~startedEdit /\ editOwned)
                    \/ (Fault="ignore-lease" /\ lease#startedLease)
Classify == /\ phase="failed" /\ phase'="classified"
            /\ IF CanStamp \/ FaultAllowsStamp THEN
                 /\ retryState'="dead" /\ review'=TRUE /\ unsafe'=(unsafe \/ ~CanStamp)
                 /\ attempts'=IF failure="transient" THEN attempts+1 ELSE attempts
               ELSE UNCHANGED <<attempts,retryState,review,unsafe>>
            /\ UNCHANGED <<editOwned,held,lease,startedLease,startedEdit,failure>>
Next == AcquireEdit \/ ReleaseEdit \/ Reclaim \/ Classify
        \/ (\E kind \in {"permanent","transient"}: Start(kind))
Spec == Init /\ [][Next]_vars
ReviewOnlyWithCurrentLeaseAndOwnership == ~unsafe
NoReviewWithoutDeadRetry == ~review \/ retryState="dead"
=============================================================================
