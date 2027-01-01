-------------------- MODULE HistoricalSplitHeaderProjection --------------------
EXTENDS Naturals, FiniteSets
CONSTANT Fault
Required == {"root", "link", "commercial", "carrier", "partition"}
VARIABLES facts, version, reviewed, reviewFacts, reviewVersion,
          projected, receipts, validAtApply, freshAtApply, ownerChanged
vars == <<facts, version, reviewed, reviewFacts, reviewVersion,
          projected, receipts, validAtApply, freshAtApply, ownerChanged>>
Init == /\ facts \in SUBSET Required /\ version=0 /\ reviewed=FALSE
        /\ reviewFacts={} /\ reviewVersion=0 /\ projected=FALSE
        /\ receipts=0 /\ validAtApply=TRUE /\ freshAtApply=TRUE /\ ownerChanged=FALSE
Valid == facts=Required
Gate == Valid
        \/ (Fault="ignore-root" /\ Required\{"root"} \subseteq facts)
        \/ (Fault="ignore-link" /\ Required\{"link"} \subseteq facts)
        \/ (Fault="ignore-commercial" /\ Required\{"commercial"} \subseteq facts)
        \/ (Fault="ignore-carrier" /\ Required\{"carrier"} \subseteq facts)
        \/ (Fault="ignore-partition" /\ Required\{"partition"} \subseteq facts)
Fresh == reviewFacts=facts /\ reviewVersion=version
Review == /\ ~reviewed /\ ~projected /\ Gate
          /\ reviewed'=TRUE /\ reviewFacts'=facts /\ reviewVersion'=version
          /\ UNCHANGED <<facts,version,projected,receipts,validAtApply,freshAtApply,ownerChanged>>
Change == /\ reviewed /\ ~projected /\ version=0
          /\ facts' \in SUBSET Required /\ version'=1
          /\ UNCHANGED <<reviewed,reviewFacts,reviewVersion,projected,receipts,validAtApply,freshAtApply,ownerChanged>>
Apply == /\ reviewed /\ ~projected /\ Gate /\ (Fresh \/ Fault="ignore-stale")
         /\ projected'=TRUE /\ receipts'=receipts+1
         /\ validAtApply'=Valid /\ freshAtApply'=Fresh
         /\ ownerChanged'=(Fault="change-owner")
         /\ UNCHANGED <<facts,version,reviewed,reviewFacts,reviewVersion>>
Replay == /\ projected /\ Fault="duplicate-receipt" /\ receipts=1 /\ receipts'=2
          /\ UNCHANGED <<facts,version,reviewed,reviewFacts,reviewVersion,projected,
                         validAtApply,freshAtApply,ownerChanged>>
Next == Review \/ Change \/ Apply \/ Replay
Spec == Init /\ [][Next]_vars
NoUnprovedProjection == ~projected \/ validAtApply
FreshReview == ~projected \/ freshAtApply
HeaderOnly == ~ownerChanged
OneReceipt == receipts=(IF projected THEN 1 ELSE 0)
==============================================================================
