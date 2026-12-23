------------------------- MODULE FoundStockConfirmation -------------------------
EXTENDS Naturals
CONSTANT Fault
VARIABLES owner, bin, stock, displayed, prepared, phase, posted, receipt, review, stale, other
vars == <<owner, bin, stock, displayed, prepared, phase, posted, receipt, review, stale, other>>
Snapshot == [owner |-> owner, bin |-> bin, basis |-> stock]
Initial == [owner |-> 1, bin |-> 1, basis |-> 1]
Physical == 4
Init == /\ owner=1 /\ bin=1 /\ stock=1 /\ other=0
        /\ displayed=Initial /\ prepared=Initial /\ phase="idle"
        /\ posted=0 /\ receipt=FALSE /\ review=FALSE /\ stale=FALSE
Show == /\ phase="idle" /\ stock<Physical
        /\ displayed'=Snapshot /\ phase'="displayed"
        /\ UNCHANGED <<owner,bin,stock,prepared,posted,receipt,review,stale,other>>
Handoff == /\ owner<2 /\ owner'=owner+1
           /\ UNCHANGED <<bin,stock,displayed,prepared,phase,posted,receipt,review,stale,other>>
Replan == /\ bin<2 /\ bin'=bin+1
          /\ UNCHANGED <<owner,stock,displayed,prepared,phase,posted,receipt,review,stale,other>>
Count == /\ other=0 /\ stock'=stock+1 /\ other'=1
         /\ UNCHANGED <<owner,bin,displayed,prepared,phase,posted,receipt,review,stale>>
Confirm == /\ phase="displayed"
           /\ prepared'=CASE Fault="recompute-count" -> [displayed EXCEPT !.basis=stock]
                        [] Fault="retarget-bin" -> [displayed EXCEPT !.bin=bin]
                        [] Fault="new-owner" -> [displayed EXCEPT !.owner=owner]
                        [] OTHER -> displayed
           /\ phase'="prepared"
           /\ UNCHANGED <<owner,bin,stock,displayed,posted,receipt,review,stale,other>>
Commit == /\ phase="prepared" /\ prepared=Snapshot
          /\ posted'=Physical-prepared.basis /\ stock'=stock+posted'
          /\ stale'=(displayed/=Snapshot) /\ receipt'=TRUE /\ review'=TRUE
          /\ phase'="committed"
          /\ UNCHANGED <<owner,bin,displayed,prepared,other>>
Reject == /\ phase="prepared" /\ prepared/=Snapshot
          /\ phase'="rejected"
          /\ UNCHANGED <<owner,bin,stock,displayed,prepared,posted,receipt,review,stale,other>>
LoseResponse == /\ phase="committed" /\ phase'="lost"
                /\ UNCHANGED <<owner,bin,stock,displayed,prepared,posted,receipt,review,stale,other>>
Replay == /\ phase="lost" /\ phase'="committed"
          /\ UNCHANGED <<owner,bin,stock,displayed,prepared,posted,receipt,review,stale,other>>
Next == Show \/ Handoff \/ Replan \/ Count \/ Confirm \/ Commit \/ Reject \/ LoseResponse \/ Replay
Spec == Init /\ [][Next]_vars
ExactDisplayedObservation == ~stale
AtomicEvidence == receipt=review /\ (posted>0)=receipt
NoDuplicate == posted=0 \/ posted=Physical-prepared.basis
Conservation == stock=1+other+posted
RejectedNoEffects == phase/="rejected" \/ (posted=0 /\ ~receipt /\ ~review)
=============================================================================
