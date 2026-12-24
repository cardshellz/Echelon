----------------------------- MODULE TechnicalAccess -----------------------
EXTENDS FiniteSets
CONSTANT Fault
Roles == {"A","B"}
Grants == {"none","restricted","unrestricted"}
VARIABLES assigned, viewGrants, technicalGrants, unauthorizedView, unauthorizedTechnical
vars == <<assigned,viewGrants,technicalGrants,unauthorizedView,unauthorizedTechnical>>
Init == /\ assigned \subseteq Roles
        /\ viewGrants \in [Roles -> Grants] /\ technicalGrants \in [Roles -> Grants]
        /\ unauthorizedView=FALSE /\ unauthorizedTechnical=FALSE
HasView == \E role \in assigned: viewGrants[role]="unrestricted"
HasTechnical == \E role \in assigned: technicalGrants[role]="unrestricted"
RelaxedView == \E role \in assigned: viewGrants[role]#"none"
Visible == HasView \/ (Fault="auto-grant-view" /\ HasTechnical)
Technical == HasTechnical /\ (HasView \/ Fault="ignore-view" \/
             (Fault="restricted-as-global" /\ RelaxedView))
Read == /\ unauthorizedView'=(unauthorizedView \/ (Visible /\ ~HasView))
        /\ unauthorizedTechnical'=(unauthorizedTechnical \/ (Technical /\ ~(HasView /\ HasTechnical)))
        /\ UNCHANGED <<assigned,viewGrants,technicalGrants>>
Assign(role) == /\ role \in Roles /\ assigned'=assigned \cup {role}
                /\ UNCHANGED <<viewGrants,technicalGrants,unauthorizedView,unauthorizedTechnical>>
Revoke(role) == /\ role \in Roles /\ assigned'=assigned \ {role}
                /\ UNCHANGED <<viewGrants,technicalGrants,unauthorizedView,unauthorizedTechnical>>
Next == Read \/ (\E role \in Roles: Assign(role) \/ Revoke(role))
Spec == Init /\ [][Next]_vars
NoAutoGrant == ~unauthorizedView
NoTechnicalWithoutBoth == ~unauthorizedTechnical
=============================================================================
