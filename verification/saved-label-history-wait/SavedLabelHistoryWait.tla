-------------------------- MODULE SavedLabelHistoryWait --------------------------
CONSTANT Fault
VARIABLES state,kind,due,lease,priorRefresh,historyReview,stale,invalidated,swept,claimed
vars == <<state,kind,due,lease,priorRefresh,historyReview,stale,invalidated,swept,claimed>>
Init == /\ state \in {"pending","active"} /\ kind \in {"return","history"}
        /\ due \in BOOLEAN /\ lease \in {"free","expired","live"}
        /\ priorRefresh \in BOOLEAN /\ historyReview \in BOOLEAN /\ stale \in BOOLEAN
        /\ invalidated \in BOOLEAN /\ swept=FALSE /\ claimed=FALSE
NormallyEligible == due /\ lease#"live"
HistoryWait == state="active" /\ kind="history" /\ lease="free" /\ priorRefresh
               /\ historyReview /\ stale /\ ~invalidated
Reopen == /\ ~swept /\ historyReview
          /\ historyReview'=FALSE /\ UNCHANGED <<state,kind,due,lease,priorRefresh,stale,invalidated,swept,claimed>>
Invalidate == /\ ~swept /\ ~invalidated
              /\ invalidated'=TRUE /\ UNCHANGED <<state,kind,due,lease,priorRefresh,historyReview,stale,swept,claimed>>
Ignored == IF Fault="ignore-wait" THEN FALSE
           ELSE IF Fault="never-resume" THEN state="active" /\ kind="history" /\ lease="free" /\ priorRefresh /\ stale
           ELSE IF Fault="ignore-lease" THEN state="active" /\ kind="history" /\ priorRefresh /\ historyReview /\ stale /\ ~invalidated
           ELSE HistoryWait
Sweep == /\ ~swept /\ swept'=TRUE /\ claimed'=(NormallyEligible /\ ~Ignored)
         /\ UNCHANGED <<state,kind,due,lease,priorRefresh,historyReview,stale,invalidated>>
Next == Reopen \/ Invalidate \/ Sweep
Spec == Init /\ [][Next]_vars
NoRetriesWhileBlocked == ~(swept /\ HistoryWait /\ claimed)
NoLostEligibleWork == ~(swept /\ NormallyEligible /\ ~HistoryWait /\ ~claimed)
=============================================================================
