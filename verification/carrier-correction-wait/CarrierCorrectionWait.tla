--------------------------- MODULE CarrierCorrectionWait ---------------------------
CONSTANT Fault
VARIABLES status, due, exact, open, priorCorrection, swept, admitted
vars == <<status,due,exact,open,priorCorrection,swept,admitted>>
Init == /\ status \in {"pending","retry","expired"}
        /\ due \in BOOLEAN /\ exact \in BOOLEAN /\ open \in BOOLEAN
        /\ priorCorrection \in BOOLEAN /\ swept=FALSE /\ admitted=FALSE
Waiting == status="retry" /\ exact /\ open /\ priorCorrection
NormallyDue == status="pending" \/ due
Resolve == /\ ~swept /\ open /\ open'=FALSE
           /\ UNCHANGED <<status,due,exact,priorCorrection,swept,admitted>>
Sweep == /\ ~swept /\ swept'=TRUE
         /\ admitted'=(NormallyDue /\
              ~(IF Fault="ignore-wait" THEN FALSE ELSE
                  IF Fault="never-resume" THEN status="retry" /\ exact /\ priorCorrection ELSE Waiting))
         /\ UNCHANGED <<status,due,exact,open,priorCorrection>>
Next == Resolve \/ Sweep
Spec == Init /\ [][Next]_vars
NoRepeatedBlockedWork == ~(swept /\ Waiting /\ admitted)
NoLostEligibleWork == ~(swept /\ NormallyDue /\ ~Waiting /\ ~admitted)
=============================================================================
