-------------------- MODULE DesignatedReplenishmentFeeder --------------------
CONSTANT Fault
VARIABLES feeder, plan, method, taskSource, taskMethod, openClaim, frozen, changedActive, changedFrozen
vars == <<feeder, plan, method, taskSource, taskMethod, openClaim, frozen, changedActive, changedFrozen>>
Sources == {"A","B"}
Init == /\ feeder="none" /\ plan="none" /\ method="normal"
        /\ taskSource="none" /\ taskMethod="normal"
        /\ openClaim=FALSE /\ frozen=FALSE /\ changedActive=FALSE /\ changedFrozen=FALSE
Active == taskSource # "none" \/ openClaim
Candidates == IF Fault="invalid-feeder" THEN Sources \cup {"none","invalid"} ELSE Sources \cup {"none"}
Configure == \E new \in Candidates:
  /\ new # feeder
  /\ (~Active \/ Fault="edit-active") /\ (~frozen \/ Fault="edit-frozen")
  /\ feeder'=new /\ changedActive'=(changedActive \/ Active) /\ changedFrozen'=(changedFrozen \/ frozen)
  /\ UNCHANGED <<plan,method,taskSource,taskMethod,openClaim,frozen>>
Plan == \E source \in Sources, mode \in {"normal","pallet"}:
  /\ (mode="pallet" \/ feeder="none" \/ source=feeder)
  /\ plan'=source /\ method'=mode
  /\ UNCHANGED <<feeder,taskSource,taskMethod,openClaim,frozen,changedActive,changedFrozen>>
Admit == /\ taskSource="none" /\ plan # "none"
  /\ (method="pallet" \/ feeder="none" \/ plan=feeder \/ Fault="ignore-feeder")
  /\ taskSource'=plan /\ taskMethod'=method /\ plan'="none"
  /\ UNCHANGED <<feeder,method,openClaim,frozen,changedActive,changedFrozen>>
Finish == /\ taskSource # "none" /\ taskSource'="none"
  /\ UNCHANGED <<feeder,plan,method,taskMethod,openClaim,frozen,changedActive,changedFrozen>>
Claim == /\ openClaim'=~openClaim
  /\ UNCHANGED <<feeder,plan,method,taskSource,taskMethod,frozen,changedActive,changedFrozen>>
Freeze == /\ frozen'=~frozen
  /\ UNCHANGED <<feeder,plan,method,taskSource,taskMethod,openClaim,changedActive,changedFrozen>>
Next == Configure \/ Plan \/ Admit \/ Finish \/ Claim \/ Freeze
Spec == Init /\ [][Next]_vars
ValidFeeder == feeder \in Sources \cup {"none"}
NoWrongSource == taskSource="none" \/ taskMethod="pallet" \/ feeder="none" \/ taskSource=feeder
NoChangeWithActiveWork == ~changedActive
NoChangeWhileFrozen == ~changedFrozen
=============================================================================