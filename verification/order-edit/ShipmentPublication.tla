------------------------- MODULE ShipmentPublication ------------------------
EXTENDS Naturals
CONSTANT Fault
VARIABLES revision, editOwned, mutex, phase, inbound, snapshot, provider,
          admittedRevision, unsafe
vars == <<revision,editOwned,mutex,phase,inbound,snapshot,provider,admittedRevision,unsafe>>
Init == /\ revision=1 /\ provider=1 /\ editOwned=FALSE /\ mutex="free"
        /\ phase="idle" /\ inbound=0 /\ snapshot=0 /\ admittedRevision=0 /\ unsafe=FALSE
Prehydrate == /\ phase="idle" /\ ~editOwned
              /\ inbound'=revision /\ phase'="waiting"
              /\ UNCHANGED <<revision,editOwned,mutex,snapshot,provider,admittedRevision,unsafe>>
BeginEdit == /\ ~editOwned /\ revision<3 /\ editOwned'=TRUE
             /\ UNCHANGED <<revision,mutex,phase,inbound,snapshot,provider,admittedRevision,unsafe>>
AcquireEditLock == /\ editOwned /\ mutex="free" /\ mutex'="edit"
                   /\ UNCHANGED <<revision,editOwned,phase,inbound,snapshot,provider,admittedRevision,unsafe>>
PublishEdit == /\ mutex="edit" /\ editOwned /\ revision<3
               /\ revision'=revision+1 /\ provider'=revision+1
               /\ editOwned'=FALSE /\ mutex'="free"
               /\ UNCHANGED <<phase,inbound,snapshot,admittedRevision,unsafe>>
AcquireOrdinary == /\ mutex="free" /\ phase="waiting"
                   /\ IF editOwned /\ Fault#"ignore-edit" THEN
                         /\ phase'="deferred" /\ UNCHANGED <<mutex,snapshot,admittedRevision,unsafe>>
                       ELSE
                         /\ mutex'="ordinary" /\ phase'="publishing"
                         /\ admittedRevision'=revision
                         /\ snapshot'=IF Fault="stale-inbound" THEN inbound ELSE revision
                         /\ unsafe'=(unsafe \/ editOwned)
                   /\ UNCHANGED <<revision,editOwned,inbound,provider>>
PublishOrdinary == /\ mutex="ordinary" /\ phase="publishing"
                   /\ provider'=snapshot /\ phase'="done" /\ mutex'="free"
                   /\ unsafe'=(unsafe \/ snapshot#admittedRevision \/ snapshot<provider)
                   /\ UNCHANGED <<revision,editOwned,inbound,snapshot,admittedRevision>>
Next == Prehydrate \/ BeginEdit \/ AcquireEditLock \/ PublishEdit \/ AcquireOrdinary \/ PublishOrdinary
Spec == Init /\ [][Next]_vars
NoStaleOrUnauthorizedPublication == ~unsafe
ProviderNeverRegresses == provider=revision
=============================================================================
