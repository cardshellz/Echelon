--------------------- MODULE HistoricalSiblingCustody ---------------------
CONSTANT Fault
VARIABLES mode, whole, sameOrder, carrier, targetOpen, siblingOpen, revision,
          reviewed, reviewedRevision, posted, correctionTouched, commandTouched, exposureChanged
vars == <<mode,whole,sameOrder,carrier,targetOpen,siblingOpen,revision,
          reviewed,reviewedRevision,posted,correctionTouched,commandTouched,exposureChanged>>
Init == /\ mode \in {"strict","custody"}
        /\ whole \in BOOLEAN /\ sameOrder \in BOOLEAN /\ carrier \in BOOLEAN
        /\ targetOpen \in BOOLEAN /\ siblingOpen \in BOOLEAN /\ revision=0
        /\ reviewed=FALSE /\ reviewedRevision=0 /\ posted=FALSE
        /\ correctionTouched=FALSE /\ commandTouched=FALSE /\ exposureChanged=FALSE
Evidence == mode="custody" /\ whole /\ sameOrder /\ carrier /\ siblingOpen /\ ~targetOpen
Admission == IF Fault="ignore-target-correction"
             THEN mode="custody" /\ whole /\ sameOrder /\ carrier /\ siblingOpen
             ELSE Evidence
Review == /\ ~reviewed /\ ~posted /\ Admission
          /\ reviewed'=TRUE /\ reviewedRevision'=revision
          /\ UNCHANGED <<mode,whole,sameOrder,carrier,targetOpen,siblingOpen,revision,
                         posted,correctionTouched,commandTouched,exposureChanged>>
ChangeCorrection == /\ reviewed /\ ~posted /\ revision=0
                    /\ siblingOpen' \in BOOLEAN /\ revision'=1
                    /\ UNCHANGED <<mode,whole,sameOrder,carrier,targetOpen,
                                   reviewed,reviewedRevision,posted,correctionTouched,commandTouched,exposureChanged>>
Settle == /\ reviewed /\ ~posted /\ Admission
          /\ (Fault="ignore-revision" \/ reviewedRevision=revision)
          /\ posted'=TRUE
          /\ correctionTouched'=(Fault="mutate-other-owner")
          /\ UNCHANGED <<mode,whole,sameOrder,carrier,targetOpen,siblingOpen,revision,
                          reviewed,reviewedRevision,commandTouched,exposureChanged>>
Next == Review \/ ChangeCorrection \/ Settle
Spec == Init /\ [][Next]_vars
NoUnreviewedSettlement == ~posted \/ (Evidence /\ reviewed /\ reviewedRevision=revision)
NoOtherOwnerChanges == ~correctionTouched /\ ~commandTouched /\ ~exposureChanged
=============================================================================
