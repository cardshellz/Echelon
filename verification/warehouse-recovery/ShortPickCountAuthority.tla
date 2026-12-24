-------------------- MODULE ShortPickCountAuthority --------------------
EXTENDS Integers
CONSTANT Fault
VARIABLES phase, onHand, arrival, shortClaim, siblingClaim, unrelatedClaim, reviewDelta
vars == <<phase,onHand,arrival,shortClaim,siblingClaim,unrelatedClaim,reviewDelta>>
Init == /\ phase="not_reported" /\ onHand=20 /\ arrival=0
        /\ shortClaim=3 /\ siblingClaim=4 /\ unrelatedClaim=2 /\ reviewDelta=0
Report == /\ phase="not_reported" /\ phase'="receipt"
          /\ UNCHANGED <<onHand,arrival,shortClaim,siblingClaim,unrelatedClaim,reviewDelta>>
Receive == /\ arrival=0 /\ arrival'=5 /\ onHand'=onHand+5
           /\ UNCHANGED <<phase,shortClaim,siblingClaim,unrelatedClaim,reviewDelta>>
Followup == /\ phase="receipt" /\ phase'="review"
            /\ CASE Fault="inferred-order-count" ->
                       /\ onHand'=unrelatedClaim /\ shortClaim'=0 /\ siblingClaim'=0
                       /\ reviewDelta'=onHand'-onHand
                 [] Fault="unreserved-zero" ->
                       /\ onHand'=shortClaim+siblingClaim+unrelatedClaim
                       /\ UNCHANGED <<shortClaim,siblingClaim>> /\ reviewDelta'=onHand'-onHand
                 [] Fault="false-review" ->
                       /\ reviewDelta'=unrelatedClaim-onHand
                       /\ UNCHANGED <<onHand,shortClaim,siblingClaim>>
                 [] OTHER -> UNCHANGED <<onHand,shortClaim,siblingClaim,reviewDelta>>
            /\ UNCHANGED <<arrival,unrelatedClaim>>
Next == Report \/ Receive \/ Followup
Spec == Init /\ [][Next]_vars
NoInventedCount == onHand=20+arrival
ClaimsPreserved == shortClaim=3 /\ siblingClaim=4 /\ unrelatedClaim=2
TruthfulReview == reviewDelta=0
=============================================================================
