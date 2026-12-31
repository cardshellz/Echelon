----------------------- MODULE HistoricalPartitionMember -----------------------
EXTENDS Naturals, FiniteSets
CONSTANT Fault
Members == {1,2,3}
Qty(m) == IF m=1 THEN 1 ELSE 2
QtySum(S) == (IF 1 \in S THEN 1 ELSE 0)+(IF 2 \in S THEN 2 ELSE 0)+(IF 3 \in S THEN 2 ELSE 0)
Total == QtySum(Members)
ReviewStates == {"unflagged","exact-root-1","exact-root-2","unproved-root","flagged-child"}
VARIABLES initialPicked,picked,receipts,receiptCount,allEvidence,custody,
          selected,reviewedPicked,reviewedReceipts,settled,validAtApply,coverageAtApply,exposureChanged,
          reviewState,reviewedState,reviewAllowedAtApply
vars == <<initialPicked,picked,receipts,receiptCount,allEvidence,custody,selected,
          reviewedPicked,reviewedReceipts,settled,validAtApply,coverageAtApply,exposureChanged,
          reviewState,reviewedState,reviewAllowedAtApply>>
Init == /\ initialPicked \in {4,5,6} /\ picked=initialPicked
        /\ receipts={} /\ receiptCount=0 /\ allEvidence \in BOOLEAN /\ custody \in BOOLEAN
        /\ selected=0 /\ reviewedPicked=0 /\ reviewedReceipts={}
        /\ settled=FALSE /\ validAtApply=TRUE /\ coverageAtApply=TRUE /\ exposureChanged=FALSE
        /\ reviewState \in ReviewStates /\ reviewedState="" /\ reviewAllowedAtApply=TRUE
Coverage == picked=Total-QtySum(receipts)
ReviewMappingAllowed == reviewState \in {"unflagged","exact-root-1","exact-root-2"}
ReviewGate == ReviewMappingAllowed
              \/ (Fault="ignore-root-review" /\ reviewState="unproved-root")
              \/ (Fault="allow-child-review" /\ reviewState="flagged-child")
Eligible == allEvidence /\ custody /\ ReviewGate /\ (Coverage \/ Fault="ignore-coverage")
Fresh == reviewedPicked=picked /\ reviewedReceipts=receipts /\ reviewedState=reviewState
Review == /\ selected=0 /\ ~settled /\ Eligible
          /\ \E m \in Members\receipts : selected'=m
          /\ reviewedPicked'=picked /\ reviewedReceipts'=receipts /\ reviewedState'=reviewState
          /\ UNCHANGED <<initialPicked,picked,receipts,receiptCount,allEvidence,custody,settled,
                         validAtApply,coverageAtApply,exposureChanged,reviewState,reviewAllowedAtApply>>
ChangeReview == /\ selected\in Members /\ ~settled
                /\ reviewState' \in ReviewStates\{reviewState}
                /\ UNCHANGED <<initialPicked,picked,receipts,receiptCount,allEvidence,custody,selected,
                               reviewedPicked,reviewedReceipts,reviewedState,settled,validAtApply,
                               coverageAtApply,exposureChanged,reviewAllowedAtApply>>
Concurrent == /\ selected\in Members /\ ~settled /\ allEvidence /\ custody /\ Coverage /\ ReviewMappingAllowed
              /\ \E m \in Members\receipts :
                  /\ m#selected /\ picked'=picked-Qty(m) /\ receipts'=receipts\cup{m}
              /\ receiptCount'=receiptCount+1
              /\ UNCHANGED <<initialPicked,allEvidence,custody,selected,reviewedPicked,reviewedReceipts,
                             settled,validAtApply,coverageAtApply,exposureChanged,
                             reviewState,reviewedState,reviewAllowedAtApply>>
Settle == /\ selected\in Members /\ ~settled /\ Eligible /\ selected\notin receipts
          /\ (Fault="ignore-stale" \/ Fresh)
          /\ picked>=Qty(selected) /\ picked'=picked-Qty(selected)
          /\ receipts'=receipts\cup{selected} /\ receiptCount'=receiptCount+1 /\ settled'=TRUE
          /\ validAtApply'=Fresh
          /\ coverageAtApply'=Coverage /\ exposureChanged'=(Fault="change-exposure")
          /\ reviewAllowedAtApply'=ReviewMappingAllowed
          /\ UNCHANGED <<initialPicked,allEvidence,custody,selected,reviewedPicked,reviewedReceipts,reviewState,reviewedState>>
Replay == /\ settled /\ selected\in receipts /\ Fault="duplicate-receipt" /\ receiptCount<4
          /\ receiptCount'=receiptCount+1
          /\ UNCHANGED <<initialPicked,picked,receipts,allEvidence,custody,selected,reviewedPicked,reviewedReceipts,
                         settled,validAtApply,coverageAtApply,exposureChanged,reviewState,reviewedState,reviewAllowedAtApply>>
Next == Review \/ ChangeReview \/ Concurrent \/ Settle \/ Replay
Spec == Init /\ [][Next]_vars
ExactCoverage == ~settled \/ coverageAtApply
FreshReview == ~settled \/ validAtApply
NoDuplicateReceipt == receiptCount=Cardinality(receipts) /\ picked+QtySum(receipts)=initialPicked
NoExposureChange == ~exposureChanged
NoUnprovedReview == ~settled \/ reviewAllowedAtApply
================================================================================
