------------------------- MODULE CurrentPackPlan -------------------------
EXTENDS Naturals
CONSTANT Fault
Workers == {"A","B"}
VARIABLES quantity, held, snapshot, phase, active, created, stale, duplicated
vars == <<quantity,held,snapshot,phase,active,created,stale,duplicated>>
Init == /\ quantity=1 /\ held=FALSE /\ snapshot=[w \in Workers |-> 0]
        /\ phase=[w \in Workers |-> "idle"] /\ active=0 /\ created=0
        /\ stale=FALSE /\ duplicated=FALSE
Prepare(w) == /\ phase[w]="idle"
              /\ snapshot'=[snapshot EXCEPT ![w]=quantity]
              /\ phase'=[phase EXCEPT ![w]="prepared"]
              /\ UNCHANGED <<quantity,held,active,created,stale,duplicated>>
Edit == /\ quantity=1 /\ quantity'=3
        /\ UNCHANGED <<held,snapshot,phase,active,created,stale,duplicated>>
Hold == /\ held'=~held
        /\ UNCHANGED <<quantity,snapshot,phase,active,created,stale,duplicated>>
Allowed(w) == snapshot[w]=quantity /\ ~held
FaultAllows(w) == (Fault="stale" /\ snapshot[w]#quantity /\ ~held)
               \/ (Fault="hold" /\ held /\ snapshot[w]=quantity)
Reuse(w) == active=snapshot[w] /\ Fault#"duplicate"
Commit(w) == /\ phase[w]="prepared" /\ phase'=[phase EXCEPT ![w]="finished"]
             /\ IF Allowed(w) \/ FaultAllows(w) THEN
                 /\ stale'=(stale \/ ~Allowed(w))
                 /\ IF Reuse(w) THEN UNCHANGED <<created,active,duplicated>>
                    ELSE /\ active'=snapshot[w] /\ created'=created+1
                         /\ duplicated'=(duplicated \/ active=snapshot[w])
                ELSE UNCHANGED <<active,created,stale,duplicated>>
             /\ UNCHANGED <<quantity,held,snapshot>>
Next == Edit \/ Hold \/ (\E w \in Workers: Prepare(w) \/ Commit(w))
Spec == Init /\ [][Next]_vars
NoStaleCommit == ~stale
OneEquivalentCreation == ~duplicated
=============================================================================
