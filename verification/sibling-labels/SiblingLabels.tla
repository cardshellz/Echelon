------------------------ MODULE SiblingLabels ------------------------------
EXTENDS Naturals, FiniteSets
CONSTANT Fault
Labels == {"A","B","wrongVariant"}
Qty(l) == IF l="A" THEN 2 ELSE 1
Compatible(l) == l#"wrongVariant"
VARIABLES observed, active, push, sent, materialized
vars == <<observed,active,push,sent,materialized>>
Init == /\ observed={} /\ active={} /\ push={} /\ sent={} /\ materialized=0
Observe(l) == /\ l\in Labels /\ observed'=observed\cup{l}
              /\ UNCHANGED <<active,push,sent,materialized>>
Activate(l,phase) == /\ l\in observed /\ phase\in {"commit","rollback"}
  /\ (Compatible(l) \/ Fault="borrow-variant")
  /\ (l\notin active \/ (Fault="duplicate-activation" /\ materialized<5))
  /\ UNCHANGED <<observed,sent>>
  /\ IF phase="rollback" /\ Fault#"split-commit" THEN UNCHANGED <<active,push,materialized>>
     ELSE /\ active'=active\cup{l} /\ materialized'=materialized+Qty(l)
          /\ push'=IF phase="rollback" THEN push ELSE push\cup{l}
Dispatch(l) == /\ l\in push /\ l\notin sent /\ sent'=sent\cup{l}
               /\ UNCHANGED <<observed,active,push,materialized>>
Next == (\E l\in Labels:Observe(l)) \/ (\E l\in Labels,p\in {"commit","rollback"}:Activate(l,p)) \/ (\E l\in Labels:Dispatch(l))
Spec == Init /\ [][Next]_vars
ExactVariant == \A l\in active: Compatible(l)
ConservedAllocation == materialized<=3
NoDuplicateMaterialization == materialized=(IF "A"\in active THEN 2 ELSE 0)+(IF "B"\in active THEN 1 ELSE 0)+(IF "wrongVariant"\in active THEN 1 ELSE 0)
AtomicActivationAndPush == active=push /\ sent\subseteq push /\ active\subseteq observed
=============================================================================
