------------------------- MODULE ExclusiveConversion ------------------------
EXTENDS Naturals, FiniteSets
CONSTANT Fault
Variants == {"P50","P100","C2500","C5000"}
A == <<"C2500","P50">>
B == <<"C5000","P100">>
Legal == {A,B}
WrongDirect == Legal \cup {<<"C2500","P100">>}
WrongChain == Legal \cup {<<"P100","P50">>}
Removed == {B}
Drafts == {Legal,WrongDirect,WrongChain,Removed}
RECURSIVE Reach(_,_,_)
Reach(graph, source, depth) ==
  IF depth=0 THEN {source}
  ELSE LET previous==Reach(graph,source,depth-1)
       IN previous \cup {destination \in Variants:
            \E from \in previous: <<from,destination>> \in graph}
Exclusive(graph) ==
  /\ Reach(graph,"C2500",3) \ {"C2500"} \subseteq {"P50"}
  /\ Reach(graph,"C5000",3) \ {"C5000"} \subseteq {"P100"}
VARIABLES active, draft, claimed
vars == <<active,draft,claimed>>
Init == /\ active=Legal /\ draft=Legal /\ claimed=FALSE
EditDraft(g) == /\ g \in Drafts /\ draft'=g /\ UNCHANGED <<active,claimed>>
Claim == /\ ~claimed /\ A \in active /\ claimed'=TRUE /\ UNCHANGED <<active,draft>>
Release == /\ claimed /\ claimed'=FALSE /\ UNCHANGED <<active,draft>>
Approve == /\ (Exclusive(draft) \/ Fault="ignore-exclusive")
           /\ (~claimed \/ A \in draft \/ Fault="ignore-open-work")
           /\ active'=draft /\ UNCHANGED <<draft,claimed>>
AutoSync == /\ Fault="overwrite-reviewed" /\ active'=WrongDirect /\ UNCHANGED <<draft,claimed>>
Next == (\E g \in Drafts: EditDraft(g)) \/ Claim \/ Release \/ Approve \/ AutoSync
Spec == Init /\ [][Next]_vars
NoForbiddenReachableOutput == Exclusive(active)
OpenWorkProtected == ~claimed \/ A \in active
=============================================================================
