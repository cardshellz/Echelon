--------------------------- MODULE ClaimLineage ----------------------------
EXTENDS Naturals, FiniteSets
CONSTANT Fault
Claims == {"old","newA","newB","foreign"}
Order(c) == IF c="foreign" THEN 2 ELSE 1
Candidates == Claims\{"old"}
VARIABLES successors, replacementReceipts, oldReceipt, movement
vars == <<successors,replacementReceipts,oldReceipt,movement>>
Init == /\ successors={} /\ replacementReceipts={} /\ oldReceipt="original" /\ movement="original"
Replace(c) == /\ c\in Candidates /\ c\notin successors
              /\ (Order(c)=Order("old") \/ Fault="cross-order")
              /\ (successors={} \/ Fault="duplicate-successor")
              /\ successors'=successors\cup{c}
              /\ replacementReceipts'=IF Fault="reuse-receipt" THEN replacementReceipts ELSE replacementReceipts\cup{c}
              /\ oldReceipt'=IF Fault="rewrite-command" THEN "changed" ELSE oldReceipt
              /\ UNCHANGED movement
Overwrite == /\ Fault="rewrite-movement" /\ movement'="changed" /\ UNCHANGED <<successors,replacementReceipts,oldReceipt>>
Next == (\E c\in Candidates:Replace(c)) \/ Overwrite
Spec == Init /\ [][Next]_vars
SameOrder == \A c\in successors: Order(c)=Order("old")
OneSuccessor == Cardinality(successors)<=1
DistinctReplacementEvidence == successors=replacementReceipts /\ oldReceipt="original"
ImmutableMovement == movement="original"
=============================================================================
