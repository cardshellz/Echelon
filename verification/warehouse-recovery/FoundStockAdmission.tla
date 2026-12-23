------------------------- MODULE FoundStockAdmission ------------------------
EXTENDS Naturals
CONSTANT Fault
InitialStock == 1
ConfirmedStock == 4
VARIABLES stock, competingAdd, ownerRev, lineRev, held, preparedOwner, preparedLine,
          observed, phase, posted, receipt, review, staleAdmission, staleCount
vars == <<stock, competingAdd, ownerRev, lineRev, held, preparedOwner, preparedLine,
          observed, phase, posted, receipt, review, staleAdmission, staleCount>>
Init == /\ stock = InitialStock /\ competingAdd = 0
        /\ ownerRev = 1 /\ lineRev = 1 /\ held = FALSE
        /\ preparedOwner = 0 /\ preparedLine = 0 /\ observed = 0
        /\ phase = "idle" /\ posted = 0 /\ receipt = FALSE /\ review = FALSE
        /\ staleAdmission = FALSE /\ staleCount = FALSE
Prepare == /\ phase = "idle" /\ ~held /\ stock < ConfirmedStock
           /\ preparedOwner' = ownerRev /\ preparedLine' = lineRev /\ observed' = stock
           /\ phase' = "prepared"
           /\ UNCHANGED <<stock,competingAdd,ownerRev,lineRev,held,posted,receipt,review,staleAdmission,staleCount>>
Handoff == /\ ownerRev < 2 /\ ownerRev' = ownerRev + 1
           /\ UNCHANGED <<stock,competingAdd,lineRev,held,preparedOwner,preparedLine,observed,phase,posted,receipt,review,staleAdmission,staleCount>>
EditLine == /\ lineRev < 2 /\ lineRev' = lineRev + 1
            /\ UNCHANGED <<stock,competingAdd,ownerRev,held,preparedOwner,preparedLine,observed,phase,posted,receipt,review,staleAdmission,staleCount>>
Hold == /\ ~held /\ held' = TRUE
        /\ UNCHANGED <<stock,competingAdd,ownerRev,lineRev,preparedOwner,preparedLine,observed,phase,posted,receipt,review,staleAdmission,staleCount>>
OtherCount == /\ competingAdd = 0 /\ competingAdd' = 1 /\ stock' = stock + 1
              /\ UNCHANGED <<ownerRev,lineRev,held,preparedOwner,preparedLine,observed,phase,posted,receipt,review,staleAdmission,staleCount>>
Current == ownerRev = preparedOwner /\ lineRev = preparedLine /\ ~held
Commit == /\ phase = "prepared"
          /\ (Current \/ Fault = "stale-owner")
          /\ (stock = observed \/ Fault = "stale-count")
          /\ posted' = ConfirmedStock - observed
          /\ stock' = stock + posted'
          /\ receipt' = TRUE /\ review' = (Fault # "missing-review")
          /\ staleAdmission' = ~Current /\ staleCount' = (stock # observed)
          /\ phase' = "committed"
          /\ UNCHANGED <<competingAdd,ownerRev,lineRev,held,preparedOwner,preparedLine,observed>>
Reject == /\ phase = "prepared" /\ (~Current \/ stock # observed)
          /\ phase'="rejected"
          /\ UNCHANGED <<stock,competingAdd,ownerRev,lineRev,held,preparedOwner,preparedLine,observed,posted,receipt,review,staleAdmission,staleCount>>
LoseResponse == /\ phase="committed" /\ phase'="lost"
                /\ UNCHANGED <<stock,competingAdd,ownerRev,lineRev,held,preparedOwner,preparedLine,observed,posted,receipt,review,staleAdmission,staleCount>>
Replay == /\ phase="lost" /\ phase'="committed"
          /\ IF Fault="duplicate" /\ posted=ConfirmedStock-observed
             THEN /\ stock'=stock+posted /\ posted'=2*posted
             ELSE UNCHANGED <<stock,posted>>
          /\ UNCHANGED <<competingAdd,ownerRev,lineRev,held,preparedOwner,preparedLine,observed,receipt,review,staleAdmission,staleCount>>
Next == Prepare \/ Handoff \/ EditLine \/ Hold \/ OtherCount \/ Commit \/ Reject \/ LoseResponse \/ Replay
Spec == Init /\ [][Next]_vars
CurrentAtCommit == ~staleAdmission
ExactCountBasis == ~staleCount
NoDuplicateAdjustment == posted=0 \/ posted=ConfirmedStock-observed
ReceiptReviewAtomic == receipt=review /\ (posted>0)=receipt
QuantityConservation == stock=InitialStock+competingAdd+posted
RejectedHasNoEffects == phase # "rejected" \/ (posted=0 /\ ~receipt /\ ~review)
=============================================================================
