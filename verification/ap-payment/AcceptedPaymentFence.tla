------------------------- MODULE AcceptedPaymentFence -------------------------
EXTENDS Naturals
CONSTANT Fault
Workers == {"A","B"}
VARIABLES accepted, source, grant, version, paid, phase, mode, reviewedVersion, reviewedHeld, reviewedOrdinary,
          receipts, unsafe, duplicate
vars == <<accepted,source,grant,version,paid,phase,mode,reviewedVersion,reviewedHeld,reviewedOrdinary,receipts,unsafe,duplicate>>
Init == /\ accepted=1 /\ source=TRUE /\ grant=TRUE /\ version=1 /\ paid=0
        /\ phase=[w \in Workers|->"idle"] /\ mode=[w \in Workers|->"ordinary"]
        /\ reviewedVersion=[w \in Workers|->0] /\ reviewedHeld=[w \in Workers|->0]
        /\ reviewedOrdinary=[w \in Workers|->FALSE]
        /\ receipts={} /\ unsafe=FALSE /\ duplicate=FALSE
Amount(w)==IF mode[w]="ordinary" THEN 1 ELSE 2
Held(a)==IF paid+a>accepted THEN paid+a-accepted ELSE 0
Prepare(w,m) ==
    /\ phase[w]="idle" /\ m \in {"ordinary","override"}
    /\ phase'=[phase EXCEPT ![w]="prepared"] /\ mode'=[mode EXCEPT ![w]=m]
    /\ reviewedVersion'=[reviewedVersion EXCEPT ![w]=version]
    /\ reviewedHeld'=[reviewedHeld EXCEPT ![w]=Held(IF m="ordinary" THEN 1 ELSE 2)]
    /\ reviewedOrdinary'=[reviewedOrdinary EXCEPT ![w]=(paid+1<=accepted)]
    /\ UNCHANGED <<accepted,source,grant,version,paid,receipts,unsafe,duplicate>>
AcceptMore == /\ accepted=1 /\ accepted'=2 /\ version'=version+1
    /\ UNCHANGED <<source,grant,paid,phase,mode,reviewedVersion,reviewedHeld,reviewedOrdinary,receipts,unsafe,duplicate>>
LoseSource == /\ source /\ source'=FALSE /\ version'=version+1
    /\ UNCHANGED <<accepted,grant,paid,phase,mode,reviewedVersion,reviewedHeld,reviewedOrdinary,receipts,unsafe,duplicate>>
Revoke == /\ grant /\ grant'=FALSE
    /\ UNCHANGED <<accepted,source,version,paid,phase,mode,reviewedVersion,reviewedHeld,reviewedOrdinary,receipts,unsafe,duplicate>>
CurrentOverride(w)==grant /\ reviewedVersion[w]=version /\ reviewedHeld[w]=Held(Amount(w)) /\ reviewedHeld[w]>0
Allowed(w)==source /\ (IF mode[w]="ordinary" THEN paid+Amount(w)<=accepted ELSE CurrentOverride(w))
FaultAllows(w)== (Fault="stale-match" /\ source /\ mode[w]="ordinary" /\ reviewedOrdinary[w])
                \/ (Fault="ignore-source" /\ ~source /\ mode[w]="ordinary" /\ paid+Amount(w)<=accepted)
                \/ (Fault="stale-override" /\ source /\ mode[w]="override" /\ reviewedHeld[w]>0)
Commit(w) == /\ phase[w]="prepared" /\ phase'=[phase EXCEPT ![w]="finished"]
    /\ (IF Allowed(w) \/ FaultAllows(w) THEN
         /\ paid'=paid+Amount(w) /\ version'=version+1
         /\ receipts'=receipts \cup {w}
         /\ unsafe'=(unsafe \/ ~Allowed(w))
       ELSE UNCHANGED <<paid,version,receipts,unsafe>>)
    /\ UNCHANGED <<accepted,source,grant,mode,reviewedVersion,reviewedHeld,reviewedOrdinary,duplicate>>
Replay(w) == /\ w \in receipts /\ phase[w]="finished"
    /\ (IF Fault="duplicate-replay" /\ ~duplicate THEN
         /\ paid'=paid+Amount(w) /\ duplicate'=TRUE
       ELSE UNCHANGED <<paid,duplicate>>)
    /\ UNCHANGED <<accepted,source,grant,version,phase,mode,reviewedVersion,reviewedHeld,reviewedOrdinary,receipts,unsafe>>
Next == AcceptMore \/ LoseSource \/ Revoke \/ (\E w \in Workers: Commit(w) \/ Replay(w) \/ (\E m \in {"ordinary","override"}:Prepare(w,m)))
Spec == Init /\ [][Next]_vars
CurrentMatchedPaymentAuthority == ~unsafe
OnePostingPerCommand == ~duplicate
=============================================================================
