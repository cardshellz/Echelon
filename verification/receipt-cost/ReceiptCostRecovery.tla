------------------------- MODULE ReceiptCostRecovery ------------------------
EXTENDS Naturals
CONSTANT Fault
VARIABLES receipt, stockPosts, request, applications, autoPhase
vars == <<receipt,stockPosts,request,applications,autoPhase>>
Init == /\ receipt=FALSE /\ stockPosts=0 /\ request="absent"
        /\ applications=0 /\ autoPhase="idle"
Close == /\ ~receipt \/ (Fault="duplicate-receipt" /\ stockPosts<2)
         /\ receipt'=TRUE /\ stockPosts'=stockPosts+1
         /\ request'=IF Fault="missing-request" THEN "absent" ELSE "pending"
         /\ UNCHANGED <<applications,autoPhase>>
StartAutomatic == /\ receipt /\ request \in {"pending","retry"} /\ autoPhase="idle"
                  /\ autoPhase'="started" /\ UNCHANGED <<receipt,stockPosts,request,applications>>
AutomaticFails == /\ autoPhase="started" /\ autoPhase'="failed"
                  /\ UNCHANGED <<receipt,stockPosts,request,applications>>
RecordFailure == /\ autoPhase="failed" /\ autoPhase'="done"
                 /\ request'=IF request="applied" /\ Fault#"stale-failure" THEN "applied" ELSE "retry"
                 /\ UNCHANGED <<receipt,stockPosts,applications>>
ApplyCost == /\ receipt /\ request \in {"pending","retry","applied"}
             /\ applications=0 \/ (Fault="duplicate-cost" /\ applications<2)
             /\ applications'=applications+1 /\ request'="applied"
             /\ UNCHANGED <<receipt,stockPosts,autoPhase>>
Next == Close \/ StartAutomatic \/ AutomaticFails \/ RecordFailure \/ ApplyCost
Spec == Init /\ [][Next]_vars
OnePhysicalReceipt == stockPosts<=1
DurableRequestWithReceipt == ~receipt \/ request#"absent"
OneUnchangedApplication == applications<=1
NoRegressionAfterApplication == applications=0 \/ request="applied"
=============================================================================
