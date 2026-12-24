--------------------- MODULE BoundedReadbackRecovery ---------------------
EXTENDS Naturals
CONSTANT Fault
VARIABLES attempts, state, delayElapsed, acknowledged, matchingReadback, early
vars == <<attempts,state,delayElapsed,acknowledged,matchingReadback,early>>
Init == /\ attempts=0 /\ state="queued" /\ delayElapsed=TRUE
        /\ acknowledged=FALSE /\ matchingReadback=FALSE /\ early=FALSE
Start == /\ state="queued" /\ attempts<11
         /\ (delayElapsed \/ Fault="no-backoff")
         /\ attempts'=attempts+1 /\ state'="leased"
         /\ early'=(early \/ ~delayElapsed)
         /\ acknowledged'=FALSE /\ matchingReadback'=FALSE
         /\ UNCHANGED delayElapsed
Tick == /\ state="queued" /\ ~delayElapsed /\ delayElapsed'=TRUE
        /\ UNCHANGED <<attempts,state,acknowledged,matchingReadback,early>>
Match == /\ state="leased" /\ state'="verified"
         /\ acknowledged'=TRUE /\ matchingReadback'=TRUE
         /\ UNCHANGED <<attempts,delayElapsed,early>>
Failure(hasAck) ==
        /\ state="leased" /\ hasAck \in BOOLEAN
        /\ acknowledged'=hasAck /\ matchingReadback'=FALSE
        /\ state'=IF Fault="ack-is-verified" /\ hasAck THEN "verified"
                  ELSE IF attempts>=10 /\ Fault#"no-cap" THEN "dead_letter"
                  ELSE "queued"
        /\ delayElapsed'=FALSE
        /\ UNCHANGED <<attempts,early>>
Next == Start \/ Tick \/ Match \/ (\E hasAck \in BOOLEAN: Failure(hasAck))
Spec == Init /\ [][Next]_vars
RetryBound == attempts<=10 /\ (attempts=10 => state#"queued")
NoEarlyRetry == ~early
VerifiedHasExactReadback == state#"verified" \/ (acknowledged /\ matchingReadback)
=============================================================================
