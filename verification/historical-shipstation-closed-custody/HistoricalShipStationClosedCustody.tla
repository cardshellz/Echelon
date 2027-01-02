------------------- MODULE HistoricalShipStationClosedCustody -------------------
EXTENDS Naturals, FiniteSets
CONSTANT Fault
Required == {"explicit", "provider-terminal", "whole-source", "no-physical", "commercial", "neutral"}
VARIABLES facts, version, reviewed, reviewFacts, reviewVersion,
          settled, receipts, validAtApply, freshAtApply, ownerChanged,
          picked, consumed, physicalFabricated, authorityRecorded
vars == <<facts,version,reviewed,reviewFacts,reviewVersion,settled,receipts,
          validAtApply,freshAtApply,ownerChanged,picked,consumed,physicalFabricated,authorityRecorded>>
Init == /\ facts \in SUBSET Required /\ version=0 /\ reviewed=FALSE
        /\ reviewFacts={} /\ reviewVersion=0 /\ settled=FALSE /\ receipts=0
        /\ validAtApply=TRUE /\ freshAtApply=TRUE /\ ownerChanged=FALSE
        /\ picked=1 /\ consumed=0 /\ physicalFabricated=FALSE /\ authorityRecorded=FALSE
Valid == facts=Required
Gate == Valid
        \/ (Fault="ignore-explicit" /\ Required\{"explicit"} \subseteq facts)
        \/ (Fault="ignore-provider-terminal" /\ Required\{"provider-terminal"} \subseteq facts)
        \/ (Fault="ignore-whole-source" /\ Required\{"whole-source"} \subseteq facts)
        \/ (Fault="ignore-no-physical" /\ Required\{"no-physical"} \subseteq facts)
        \/ (Fault="ignore-commercial" /\ Required\{"commercial"} \subseteq facts)
        \/ (Fault="ignore-neutral" /\ Required\{"neutral"} \subseteq facts)
Fresh == reviewFacts=facts /\ reviewVersion=version
Review == /\ ~reviewed /\ ~settled /\ Gate
          /\ reviewed'=TRUE /\ reviewFacts'=facts /\ reviewVersion'=version
          /\ UNCHANGED <<facts,version,settled,receipts,validAtApply,freshAtApply,ownerChanged,
                         picked,consumed,physicalFabricated,authorityRecorded>>
Change == /\ reviewed /\ ~settled /\ version=0
          /\ facts' \in SUBSET Required /\ version'=1
          /\ UNCHANGED <<reviewed,reviewFacts,reviewVersion,settled,receipts,validAtApply,freshAtApply,
                         ownerChanged,picked,consumed,physicalFabricated,authorityRecorded>>
Apply == /\ reviewed /\ ~settled /\ Gate /\ (Fresh \/ Fault="ignore-stale")
         /\ settled'=TRUE /\ receipts'=receipts+1
         /\ validAtApply'=Valid /\ freshAtApply'=Fresh
         /\ ownerChanged'=(Fault="change-owner")
         /\ picked'=0 /\ consumed'=1
         /\ physicalFabricated'=(Fault="fabricate-physical")
         /\ authorityRecorded'=(Fault/="omit-authority")
         /\ UNCHANGED <<facts,version,reviewed,reviewFacts,reviewVersion>>
Replay == /\ settled /\ Fault="duplicate-receipt" /\ receipts=1 /\ receipts'=2
          /\ UNCHANGED <<facts,version,reviewed,reviewFacts,reviewVersion,settled,
                         validAtApply,freshAtApply,ownerChanged,picked,consumed,physicalFabricated,authorityRecorded>>
Next == Review \/ Change \/ Apply \/ Replay
Spec == Init /\ [][Next]_vars
NoUnprovedCustody == ~settled \/ validAtApply
FreshReview == ~settled \/ freshAtApply
NoOwnerChange == ~ownerChanged
NoFabricatedPhysical == ~physicalFabricated
DurableAuthority == ~settled \/ authorityRecorded
OneReceipt == receipts=(IF settled THEN 1 ELSE 0)
ConservePicked == picked+consumed=1
=============================================================================
