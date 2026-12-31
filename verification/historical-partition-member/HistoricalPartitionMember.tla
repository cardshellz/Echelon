----------------------- MODULE HistoricalPartitionMember -----------------------
EXTENDS Naturals, FiniteSets
CONSTANT Fault
Members == {1,2,3}
Qty(m) == IF m=1 THEN 1 ELSE 2
QtySum(S) == (IF 1 \in S THEN 1 ELSE 0)+(IF 2 \in S THEN 2 ELSE 0)+(IF 3 \in S THEN 2 ELSE 0)
Total == QtySum(Members)
VARIABLES initialPicked,picked,receipts,receiptCount,allEvidence,custody,
          selected,reviewedPicked,reviewedReceipts,settled,validAtApply,coverageAtApply,exposureChanged
vars == <<initialPicked,picked,receipts,receiptCount,allEvidence,custody,selected,
          reviewedPicked,reviewedReceipts,settled,validAtApply,coverageAtApply,exposureChanged>>
Init == /\ initialPicked \in {4,5,6} /\ picked=initialPicked
        /\ receipts={} /\ receiptCount=0 /\ allEvidence \in BOOLEAN /\ custody \in BOOLEAN
        /\ selected=0 /\ reviewedPicked=0 /\ reviewedReceipts={}
        /\ settled=FALSE /\ validAtApply=TRUE /\ coverageAtApply=TRUE /\ exposureChanged=FALSE
Coverage == picked=Total-QtySum(receipts)
Eligible == allEvidence /\ custody /\ (Coverage \/ Fault="ignore-coverage")
Review == /\ selected=0 /\ ~settled /\ Eligible
          /\ \E m \in Members\receipts : selected'=m
          /\ reviewedPicked'=picked /\ reviewedReceipts'=receipts
          /\ UNCHANGED <<initialPicked,picked,receipts,receiptCount,allEvidence,custody,settled,
                         validAtApply,coverageAtApply,exposureChanged>>
Concurrent == /\ selected\in Members /\ ~settled /\ allEvidence /\ custody /\ Coverage
              /\ \E m \in Members\receipts :
                  /\ m#selected /\ picked'=picked-Qty(m) /\ receipts'=receipts\cup{m}
              /\ receiptCount'=receiptCount+1
              /\ UNCHANGED <<initialPicked,allEvidence,custody,selected,reviewedPicked,reviewedReceipts,
                             settled,validAtApply,coverageAtApply,exposureChanged>>
Settle == /\ selected\in Members /\ ~settled /\ Eligible /\ selected\notin receipts
          /\ (Fault="ignore-stale" \/ (reviewedPicked=picked /\ reviewedReceipts=receipts))
          /\ picked>=Qty(selected) /\ picked'=picked-Qty(selected)
          /\ receipts'=receipts\cup{selected} /\ receiptCount'=receiptCount+1 /\ settled'=TRUE
          /\ validAtApply'=(reviewedPicked=picked /\ reviewedReceipts=receipts)
          /\ coverageAtApply'=Coverage /\ exposureChanged'=(Fault="change-exposure")
          /\ UNCHANGED <<initialPicked,allEvidence,custody,selected,reviewedPicked,reviewedReceipts>>
Replay == /\ settled /\ selected\in receipts /\ Fault="duplicate-receipt" /\ receiptCount<4
          /\ receiptCount'=receiptCount+1
          /\ UNCHANGED <<initialPicked,picked,receipts,allEvidence,custody,selected,reviewedPicked,
                         reviewedReceipts,settled,validAtApply,coverageAtApply,exposureChanged>>
Next == Review \/ Concurrent \/ Settle \/ Replay
Spec == Init /\ [][Next]_vars
ExactCoverage == ~settled \/ coverageAtApply
FreshReview == ~settled \/ validAtApply
NoDuplicateReceipt == receiptCount=Cardinality(receipts) /\ picked+QtySum(receipts)=initialPicked
NoExposureChange == ~exposureChanged
================================================================================
