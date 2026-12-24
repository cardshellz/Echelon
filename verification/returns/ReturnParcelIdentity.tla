-------------------------- MODULE ReturnParcelIdentity ----------------------
EXTENDS Naturals
CONSTANT Fault
Lines == {"A","B"}
Selected == [line \in Lines |-> IF line="A" THEN 2 ELSE 1]
VARIABLES manifest, phase, labels, receipts, received
vars == <<manifest,phase,labels,receipts,received>>
Init == /\ manifest=[line \in Lines |-> 0] /\ phase="none"
        /\ labels=0 /\ receipts=0 /\ received=[line \in Lines |-> 0]
Authorize == /\ phase="none" /\ phase'="authorized"
             /\ manifest'=IF Fault="collapse-sku" THEN [line \in Lines |-> IF line="A" THEN 3 ELSE 0] ELSE Selected
             /\ UNCHANGED <<labels,receipts,received>>
Purchase(outcome) == /\ outcome \in {"uncertain","ready"}
                     /\ phase="authorized" \/ (phase="uncertain" /\ Fault="repurchase-unknown" /\ labels<2)
                     /\ labels'=labels+1 /\ phase'=outcome
                     /\ UNCHANGED <<manifest,receipts,received>>
Recover == /\ phase="uncertain" /\ labels=1 /\ phase'="ready"
           /\ UNCHANGED <<manifest,labels,receipts,received>>
Receive == /\ phase="ready" \/ (phase="received" /\ Fault="repeat-receipt" /\ receipts<2)
           /\ phase'="received" /\ receipts'=receipts+1
           /\ received'=[line \in Lines |-> received[line]+manifest[line]]
           /\ UNCHANGED <<manifest,labels>>
Next == Authorize \/ (\E outcome \in {"uncertain","ready"}: Purchase(outcome)) \/ Recover \/ Receive
Spec == Init /\ [][Next]_vars
ExactPurchasedLines == phase="none" \/ manifest=Selected
OneLabel == labels<=1
OneReceipt == receipts<=1 /\ \A line \in Lines: received[line]<=Selected[line]
=============================================================================
