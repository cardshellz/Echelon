-------------------------- MODULE FillUncounted -----------------------------
EXTENDS Naturals
CONSTANT Fault
VARIABLES accepted, damage, version, reviewed, custody, phase, unsafe
vars == <<accepted,damage,version,reviewed,custody,phase,unsafe>>
Init == /\ accepted=0 /\ damage \in {0,2} /\ version=1
        /\ reviewed=0 /\ custody=FALSE /\ phase="idle" /\ unsafe=FALSE
Review == /\ phase="idle" /\ reviewed'=version /\ phase'="waiting"
          /\ UNCHANGED <<accepted,damage,version,custody,unsafe>>
RecordDamage == /\ damage=0 /\ version<3 /\ damage'=2 /\ version'=version+1
                /\ UNCHANGED <<accepted,reviewed,custody,phase,unsafe>>
RecordCustody == /\ damage=2 /\ ~custody /\ version<3
                 /\ custody'=TRUE /\ damage'=0 /\ version'=version+1
                 /\ UNCHANGED <<accepted,reviewed,phase,unsafe>>
ChangeExpectation == /\ version<3 /\ version'=version+1
                     /\ UNCHANGED <<accepted,damage,reviewed,custody,phase,unsafe>>
CanFill == ~custody /\ (damage=0 \/ Fault="ignore-damage")
           /\ (reviewed=version \/ Fault="ignore-version")
Fill == /\ phase="waiting" /\ phase'="finished"
        /\ IF CanFill THEN
             /\ accepted'=10 /\ unsafe'=(unsafe \/ damage>0 \/ reviewed#version \/ custody)
           ELSE UNCHANGED <<accepted,unsafe>>
        /\ UNCHANGED <<damage,version,reviewed,custody>>
Next == Review \/ RecordDamage \/ RecordCustody \/ ChangeExpectation \/ Fill
Spec == Init /\ [][Next]_vars
NoFabricatedAcceptedCount == ~unsafe
=============================================================================
