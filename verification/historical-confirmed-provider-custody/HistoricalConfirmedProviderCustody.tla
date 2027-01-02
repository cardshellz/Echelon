---------------- MODULE HistoricalConfirmedProviderCustody ----------------
EXTENDS Naturals, FiniteSets, Sequences
CONSTANT Fault
Required == {"explicit","closed-scope","nonvoid-package","historical-projection","whole-source","matched-carrier","complete-line","neutral"}
VARIABLES evidence,revision,reviewed,reviewEvidence,reviewRevision,settled,
          receipts,picked,consumed,validAtApply,freshAtApply,historyChanged,authorityRecorded
vars == <<evidence,revision,reviewed,reviewEvidence,reviewRevision,settled,receipts,
          picked,consumed,validAtApply,freshAtApply,historyChanged,authorityRecorded>>
Init == /\ evidence \in SUBSET Required /\ revision=0 /\ reviewed=FALSE
        /\ reviewEvidence={} /\ reviewRevision=0 /\ settled=FALSE /\ receipts=0
        /\ picked=1 /\ consumed=0 /\ validAtApply=TRUE /\ freshAtApply=TRUE
        /\ historyChanged=FALSE /\ authorityRecorded=FALSE
Valid == evidence=Required
Gate == Valid \/ (\E name \in Required: Fault=("ignore-" \o name) /\ Required\{name} \subseteq evidence)
Fresh == reviewEvidence=evidence /\ reviewRevision=revision
Review == /\ ~reviewed /\ ~settled /\ Gate
          /\ reviewed'=TRUE /\ reviewEvidence'=evidence /\ reviewRevision'=revision
          /\ UNCHANGED <<evidence,revision,settled,receipts,picked,consumed,
                         validAtApply,freshAtApply,historyChanged,authorityRecorded>>
Change == /\ reviewed /\ ~settled /\ revision=0
          /\ evidence' \in SUBSET Required /\ revision'=1
          /\ UNCHANGED <<reviewed,reviewEvidence,reviewRevision,settled,receipts,
                         picked,consumed,validAtApply,freshAtApply,historyChanged,authorityRecorded>>
Apply == /\ reviewed /\ ~settled /\ Gate /\ (Fresh \/ Fault="ignore-stale")
         /\ settled'=TRUE /\ receipts'=receipts+1 /\ picked'=0 /\ consumed'=1
         /\ validAtApply'=Valid /\ freshAtApply'=Fresh
         /\ historyChanged'=(Fault="change-history") /\ authorityRecorded'=(Fault/="omit-authority")
         /\ UNCHANGED <<evidence,revision,reviewed,reviewEvidence,reviewRevision>>
Replay == /\ settled /\ Fault="duplicate-receipt" /\ receipts=1 /\ receipts'=2
          /\ UNCHANGED <<evidence,revision,reviewed,reviewEvidence,reviewRevision,settled,
                         picked,consumed,validAtApply,freshAtApply,historyChanged,authorityRecorded>>
Next == Review \/ Change \/ Apply \/ Replay
Spec == Init /\ [][Next]_vars
NoUnprovedCustody == ~settled \/ validAtApply
FreshReview == ~settled \/ freshAtApply
PreserveHistory == ~historyChanged
DurableAuthority == ~settled \/ authorityRecorded
OneReceipt == receipts=(IF settled THEN 1 ELSE 0)
ConservePicked == picked+consumed=1
=============================================================================
