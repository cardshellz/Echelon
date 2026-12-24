---------------------------- MODULE MemberIdentity ---------------------------
EXTENDS FiniteSets
CONSTANT Fault
Members == {"A","B"}
Statuses == {"active","pending_downgrade","cancelled","expired"}
VARIABLES numeric, gid, aliasNumeric, aliasGid, oldStatus, newStatus, phase, selected, plan
vars == <<numeric,gid,aliasNumeric,aliasGid,oldStatus,newStatus,phase,selected,plan>>
Init == /\ numeric \in Members \cup {"none"} /\ gid \in Members \cup {"none"}
        /\ aliasNumeric \in Members \cup {"none"} /\ aliasGid \in Members \cup {"none"}
        /\ oldStatus \in Statuses /\ newStatus \in Statuses
        /\ phase="undecided" /\ selected="none" /\ plan="none"
Direct == {numeric,gid}\{"none"}
Aliases == {aliasNumeric,aliasGid}\{"none"}
Authoritative == IF Direct#{} THEN Direct ELSE Aliases
ChooseOne(candidates)==IF Cardinality(candidates)=1 THEN CHOOSE m \in candidates:TRUE
                       ELSE IF Cardinality(candidates)=0 THEN "none" ELSE "ambiguous"
Choose == IF Fault="ignore-direct-conflict" /\ Cardinality(Direct)=2 THEN numeric
          ELSE IF Fault="prefer-alias" /\ Direct#{} /\ Cardinality(Aliases)=1 THEN ChooseOne(Aliases)
          ELSE ChooseOne(Authoritative)
Eligible(s)==s \in {"active","pending_downgrade"}
CurrentPlan == IF Eligible(newStatus) THEN "new"
               ELSE IF Eligible(oldStatus) THEN "old" ELSE "none"
Resolve == /\ phase="undecided" /\ phase'="resolved"
           /\ selected'=Choose
           /\ plan'=IF Choose \in Members THEN
               IF Fault="use-cancelled" /\ newStatus="cancelled" THEN "new" ELSE CurrentPlan
              ELSE "none"
           /\ UNCHANGED <<numeric,gid,aliasNumeric,aliasGid,oldStatus,newStatus>>
Next == Resolve
Spec == Init /\ [][Next]_vars
NoAmbiguousSelection == phase#"resolved" \/ selected=ChooseOne(Authoritative)
OnlyCurrentEligiblePlan == phase#"resolved" \/ IF selected \in Members THEN plan=CurrentPlan ELSE plan="none"
=============================================================================
