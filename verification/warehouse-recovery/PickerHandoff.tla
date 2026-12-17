---------------------------- MODULE PickerHandoff ----------------------------
EXTENDS Naturals

CONSTANT UseSharedSlot
VARIABLES actor, pendingA, ownB, receiptA, receiptB, foreignReplay, erasedA
vars == <<actor, pendingA, ownB, receiptA, receiptB, foreignReplay, erasedA>>

Init ==
    /\ actor = "A"
    /\ pendingA = TRUE
    /\ ownB = FALSE
    /\ receiptA = FALSE
    /\ receiptB = FALSE
    /\ foreignReplay = FALSE
    /\ erasedA = FALSE

OriginalFinishes ==
    /\ pendingA /\ ~receiptA
    /\ receiptA' = TRUE
    /\ UNCHANGED <<actor, pendingA, ownB, receiptB, foreignReplay, erasedA>>

Handoff ==
    /\ actor = "A"
    /\ actor' = "B"
    /\ UNCHANGED <<pendingA, ownB, receiptA, receiptB, foreignReplay, erasedA>>

Return ==
    /\ actor = "B"
    /\ actor' = "A"
    /\ UNCHANGED <<pendingA, ownB, receiptA, receiptB, foreignReplay, erasedA>>

ReadOwnReceipt ==
    /\ actor = "A" /\ pendingA /\ receiptA
    /\ pendingA' = FALSE
    /\ UNCHANGED <<actor, ownB, receiptA, receiptB, foreignReplay, erasedA>>

BNormallyPicks ==
    /\ actor = "B" /\ ~ownB
    /\ ~(UseSharedSlot /\ pendingA)
    /\ ownB' = TRUE /\ receiptB' = TRUE
    /\ UNCHANGED <<actor, pendingA, receiptA, foreignReplay, erasedA>>

LegacyBReplayAndReject ==
    /\ actor = "B" /\ UseSharedSlot /\ pendingA
    /\ foreignReplay' = TRUE /\ erasedA' = TRUE /\ pendingA' = FALSE
    /\ UNCHANGED <<actor, ownB, receiptA, receiptB>>

Next == OriginalFinishes \/ Handoff \/ Return \/ ReadOwnReceipt
        \/ BNormallyPicks \/ LegacyBReplayAndReject
Spec == Init /\ [][Next]_vars
NoForeignReplay == ~foreignReplay
ForeignRejectionCannotSettle == ~erasedA
OwnReceiptIsolated == receiptB => ownB
=============================================================================
