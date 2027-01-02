-------------------------- MODULE AllocatedCommercialEcho --------------------------
EXTENDS Naturals, FiniteSets
CONSTANT Fault
Required == {"activated-command", "exact-provider", "exact-physical", "exact-line-and-quantity", "unique-binding"}
VARIABLES facts, picked, carrierSeen, acknowledgement, acknowledgedWithProof,
          correction, physicalReceipts, echoInventoryWrites
vars == <<facts,picked,carrierSeen,acknowledgement,acknowledgedWithProof,
          correction,physicalReceipts,echoInventoryWrites>>
Init == /\ facts \in SUBSET Required /\ picked \in BOOLEAN
        /\ carrierSeen=FALSE /\ acknowledgement=FALSE /\ acknowledgedWithProof=TRUE
        /\ correction=FALSE /\ physicalReceipts=0 /\ echoInventoryWrites=0
Echo == /\ ~acknowledgement
        /\ (facts=Required \/ Fault="unproven-echo")
        /\ acknowledgement'=TRUE /\ acknowledgedWithProof'=(facts=Required)
        /\ echoInventoryWrites'=IF Fault="echo-inventory" THEN 1 ELSE echoInventoryWrites
        /\ correction'=IF Fault="clear-missed-pick" THEN FALSE ELSE correction
        /\ UNCHANGED <<facts,picked,carrierSeen,physicalReceipts>>
Carrier == /\ ~carrierSeen /\ carrierSeen'=TRUE
           /\ correction'=~picked
           /\ UNCHANGED <<facts,picked,acknowledgement,acknowledgedWithProof,physicalReceipts,echoInventoryWrites>>
Dispatch == /\ picked /\ (carrierSeen \/ Fault="no-carrier-proof")
            /\ (physicalReceipts=0 \/ (Fault="duplicate-carrier" /\ physicalReceipts=1))
            /\ physicalReceipts'=physicalReceipts+1
            /\ UNCHANGED <<facts,picked,carrierSeen,acknowledgement,acknowledgedWithProof,correction,echoInventoryWrites>>
Next == Echo \/ Carrier \/ Dispatch
Spec == Init /\ [][Next]_vars
ExactEcho == ~acknowledgement \/ acknowledgedWithProof
NoEchoInventory == echoInventoryWrites=0
MissedPicksRemainVisible == ~(carrierSeen /\ ~picked) \/ correction
CarrierOwnsPhysicalDispatch == physicalReceipts=0 \/ (carrierSeen /\ picked)
OnePhysicalReceipt == physicalReceipts<=1
=============================================================================
