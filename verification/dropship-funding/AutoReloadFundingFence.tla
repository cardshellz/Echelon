------------------------ MODULE AutoReloadFundingFence ------------------------
EXTENDS Naturals
CONSTANT Fault
VARIABLES pending, available, providerFailed, settled, marker, posts, wrongCredit, localUnconfirmed
vars == <<pending,available,providerFailed,settled,marker,posts,wrongCredit,localUnconfirmed>>
Init == /\ pending=0 /\ available=0 /\ providerFailed=FALSE /\ settled=FALSE
        /\ marker=0 /\ posts=0 /\ wrongCredit=FALSE /\ localUnconfirmed=FALSE
Pending(match) ==
        /\ match /\ ~providerFailed /\ ~settled
        /\ pending'=100 /\ UNCHANGED <<available,providerFailed,settled,marker,posts,wrongCredit,localUnconfirmed>>
ProviderFailure(match) ==
        /\ match /\ ~settled
        /\ providerFailed'=TRUE /\ pending'=0
        /\ marker'=1
        /\ UNCHANGED <<available,settled,posts,wrongCredit,localUnconfirmed>>
Settle(match) ==
        /\ (match \/ Fault="ignore-identity")
        /\ (~providerFailed \/ Fault="ignore-provider-failure")
        /\ posts<2
        /\ IF ~settled \/ Fault="duplicate-post" THEN
             /\ available'=available+100 /\ posts'=posts+1
             /\ settled'=TRUE /\ wrongCredit'=(wrongCredit \/ ~match)
           ELSE UNCHANGED <<available,posts,settled,wrongCredit>>
        /\ pending'=0 /\ localUnconfirmed'=FALSE /\ UNCHANGED <<providerFailed,marker>>
LocalWorkerFailure ==
        /\ IF Fault="late-local-erases" /\ settled THEN available'=0
           ELSE UNCHANGED available
        /\ localUnconfirmed'=(~settled /\ ~providerFailed)
        /\ UNCHANGED <<pending,providerFailed,settled,marker,posts,wrongCredit>>
Next == LocalWorkerFailure \/ (\E match \in BOOLEAN: Pending(match) \/ ProviderFailure(match) \/ Settle(match))
Spec == Init /\ [][Next]_vars
OneCredit == posts<=1 /\ available<=100
DefinitiveFailureBlocksCredit == ~providerFailed \/ (available=0 /\ pending=0 /\ marker=1)
SettledDoesNotRegress == ~settled \/ available=100
ExactProviderIdentity == ~wrongCredit
=============================================================================
