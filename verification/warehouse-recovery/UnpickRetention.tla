--------------------------- MODULE UnpickRetention ---------------------------
EXTENDS Naturals

CONSTANT AllowMissingRelease, AllowPreparedRelease
VARIABLES server, localState, grantedRelease, receiptCount, lookup, replayed,
          replacementStarted
vars == <<server, localState, grantedRelease, receiptCount, lookup, replayed,
          replacementStarted>>

Init == /\ server = "missing"
        /\ localState = "retained"
        /\ grantedRelease = FALSE
        /\ receiptCount = 0
        /\ lookup = "none"
        /\ replayed = FALSE
        /\ replacementStarted = FALSE

Prepare == /\ server = "missing"
           /\ server' = "prepared"
           /\ UNCHANGED <<localState, grantedRelease, receiptCount, lookup, replayed,
                          replacementStarted>>

Commit == /\ server = "prepared"
          /\ server' = "committed"
          /\ receiptCount' = receiptCount + 1
          /\ UNCHANGED <<localState, grantedRelease, lookup, replayed, replacementStarted>>

Check == /\ lookup' = server
         /\ UNCHANGED <<server, localState, grantedRelease, receiptCount, replayed,
                        replacementStarted>>

ReleaseWithoutFence ==
    /\ localState = "retained"
    /\ \/ (lookup = "missing" /\ AllowMissingRelease)
       \/ (lookup = "prepared" /\ AllowPreparedRelease)
    /\ localState' = "released"
    /\ grantedRelease' = TRUE
    /\ UNCHANGED <<server, receiptCount, lookup, replayed, replacementStarted>>

ObserveExactReceipt ==
    /\ localState = "retained"
    /\ lookup = "committed" \/ replayed
    /\ localState' = "settled"
    /\ UNCHANGED <<server, grantedRelease, receiptCount, lookup, replayed, replacementStarted>>

ReplayOriginal ==
    /\ server = "committed"
    /\ replayed' = TRUE
    /\ UNCHANGED <<server, localState, grantedRelease, receiptCount, lookup, replacementStarted>>

StartReplacement ==
    /\ localState # "retained"
    /\ replacementStarted' = TRUE
    /\ UNCHANGED <<server, localState, grantedRelease, receiptCount, lookup, replayed>>

Next == Prepare \/ Commit \/ Check \/ ReleaseWithoutFence \/ ObserveExactReceipt
        \/ ReplayOriginal \/ StartReplacement
Spec == Init /\ [][Next]_vars

NoLateCommitAfterRelease == ~(grantedRelease /\ server = "committed")
ExactReceiptSettles ==
    ((localState = "settled" \/ replacementStarted) /\ ~grantedRelease) => receiptCount = 1
OneReceipt == receiptCount <= 1
=============================================================================
