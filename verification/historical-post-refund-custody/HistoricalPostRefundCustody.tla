------------------- MODULE HistoricalPostRefundCustody -------------------
EXTENDS Naturals, FiniteSets
CONSTANT Fault
Required == {"explicit", "chronology", "package", "carrier", "carrier-time", "delivery-if-late", "unaffected", "neutral"}
VARIABLES facts, version, reviewed, reviewFacts, reviewVersion,
          settled, receipts, validAtApply, freshAtApply, ownerChanged,
          picked, consumed, refundedPicked
vars == <<facts, version, reviewed, reviewFacts, reviewVersion, settled,
          receipts, validAtApply, freshAtApply, ownerChanged, picked, consumed, refundedPicked>>
Init == /\ facts \in SUBSET Required /\ version=0 /\ reviewed=FALSE
        /\ reviewFacts={} /\ reviewVersion=0 /\ settled=FALSE /\ receipts=0
        /\ validAtApply=TRUE /\ freshAtApply=TRUE /\ ownerChanged=FALSE
        /\ picked=1 /\ consumed=0 /\ refundedPicked=1
Valid == facts=Required
Gate == Valid
        \/ (Fault="ignore-explicit" /\ Required\{"explicit"} \subseteq facts)
        \/ (Fault="ignore-chronology" /\ Required\{"chronology"} \subseteq facts)
        \/ (Fault="ignore-package" /\ Required\{"package"} \subseteq facts)
        \/ (Fault="ignore-carrier" /\ Required\{"carrier"} \subseteq facts)
        \/ (Fault="ignore-carrier-time" /\ Required\{"carrier-time"} \subseteq facts)
        \/ (Fault="ignore-delivery-if-late" /\ Required\{"delivery-if-late"} \subseteq facts)
        \/ (Fault="ignore-unaffected" /\ Required\{"unaffected"} \subseteq facts)
        \/ (Fault="ignore-neutral" /\ Required\{"neutral"} \subseteq facts)
Fresh == reviewFacts=facts /\ reviewVersion=version
Review == /\ ~reviewed /\ ~settled /\ Gate
          /\ reviewed'=TRUE /\ reviewFacts'=facts /\ reviewVersion'=version
          /\ UNCHANGED <<facts,version,settled,receipts,validAtApply,freshAtApply,ownerChanged,
                         picked,consumed,refundedPicked>>
Change == /\ reviewed /\ ~settled /\ version=0
          /\ facts' \in SUBSET Required /\ version'=1
          /\ UNCHANGED <<reviewed,reviewFacts,reviewVersion,settled,receipts,validAtApply,freshAtApply,
                         ownerChanged,picked,consumed,refundedPicked>>
Apply == /\ reviewed /\ ~settled /\ Gate /\ (Fresh \/ Fault="ignore-stale")
         /\ settled'=TRUE /\ receipts'=receipts+1
         /\ validAtApply'=Valid /\ freshAtApply'=Fresh
         /\ ownerChanged'=(Fault="change-owner")
         /\ picked'=0 /\ consumed'=1
         /\ refundedPicked'=(IF Fault="consume-refunded" THEN 0 ELSE refundedPicked)
         /\ UNCHANGED <<facts,version,reviewed,reviewFacts,reviewVersion>>
Replay == /\ settled /\ Fault="duplicate-receipt" /\ receipts=1 /\ receipts'=2
          /\ UNCHANGED <<facts,version,reviewed,reviewFacts,reviewVersion,settled,
                         validAtApply,freshAtApply,ownerChanged,picked,consumed,refundedPicked>>
Next == Review \/ Change \/ Apply \/ Replay
Spec == Init /\ [][Next]_vars
NoUnprovedCustody == ~settled \/ validAtApply
FreshReview == ~settled \/ freshAtApply
NoOwnerChange == ~ownerChanged
NoRefundedCustodyChange == refundedPicked=1
OneReceipt == receipts=(IF settled THEN 1 ELSE 0)
ConservePicked == picked+consumed=1
=============================================================================
