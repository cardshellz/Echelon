------------------------ MODULE WarehouseRecovery ------------------------
EXTENDS Naturals, FiniteSets

CONSTANT Fault
Orders == {"A", "B"}
Keys == 1..2
MaxPick == 2
InitialFree == 2
Total == 6

VARIABLES picked, reserved, free, destination, committed, lost, short
vars == <<picked, reserved, free, destination, committed, lost, short>>

Init ==
    /\ picked = [o \in Orders |-> 0]
    /\ reserved = [o \in Orders |-> MaxPick]
    /\ committed = [o \in Orders |-> {}]
    /\ lost = [o \in Orders |-> {}]
    /\ free = InitialFree
    /\ destination = 0
    /\ short = {}

\* The transfer and its stable command receipt are modeled as one atomic write.
\* Lost responses change what the scanner knows, not what PostgreSQL committed.
Pick(o, k, dropReply) ==
    /\ k \notin committed[o]
    /\ reserved[o] > 0
    /\ picked' = [picked EXCEPT ![o] = @ + 1]
    /\ reserved' = [reserved EXCEPT ![o] = @ - 1]
    /\ committed' = [committed EXCEPT ![o] = @ \cup {k}]
    /\ lost' = IF dropReply THEN [lost EXCEPT ![o] = @ \cup {k}] ELSE lost
    /\ UNCHANGED <<free, destination, short>>

Replay(o, k) ==
    /\ k \in lost[o]
    /\ lost' = [lost EXCEPT ![o] = @ \ {k}]
    /\ IF Fault = "duplicate-replay" /\ reserved[o] > 0
       THEN /\ picked' = [picked EXCEPT ![o] = @ + 1]
            /\ reserved' = [reserved EXCEPT ![o] = @ - 1]
       ELSE UNCHANGED <<picked, reserved>>
    /\ UNCHANGED <<free, destination, committed, short>>

Short(o) ==
    /\ o \notin short
    /\ reserved[o] > 0
    /\ short' = short \cup {o}
    /\ picked' = IF Fault = "discard-short-progress"
                 THEN [picked EXCEPT ![o] = 0] ELSE picked
    /\ UNCHANGED <<reserved, free, destination, committed, lost>>

Reopen(o) ==
    /\ o \in short
    /\ short' = short \ {o}
    /\ UNCHANGED <<picked, reserved, free, destination, committed, lost>>

Replenish(o) ==
    /\ IF free > 0
       THEN /\ free' = free - 1
            /\ UNCHANGED reserved
       ELSE /\ Fault = "borrow-reserved"
            /\ \E other \in Orders \ {o}:
                  /\ reserved[other] > 0
                  /\ reserved' = [reserved EXCEPT ![other] = @ - 1]
            /\ UNCHANGED free
    /\ destination' = destination + 1
    /\ UNCHANGED <<picked, committed, lost, short>>

Next ==
    \/ \E o \in Orders, k \in Keys, dropReply \in BOOLEAN: Pick(o, k, dropReply)
    \/ \E o \in Orders, k \in Keys: Replay(o, k)
    \/ \E o \in Orders: Short(o) \/ Reopen(o) \/ Replenish(o)

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ picked \in [Orders -> 0..MaxPick]
    /\ reserved \in [Orders -> 0..MaxPick]
    /\ free \in 0..InitialFree
    /\ destination \in 0..Total
    /\ committed \in [Orders -> SUBSET Keys]
    /\ lost \in [Orders -> SUBSET Keys]
    /\ \A o \in Orders: lost[o] \subseteq committed[o]
    /\ short \subseteq Orders

NoDuplicateMoves == \A o \in Orders: picked[o] <= Cardinality(committed[o])
NoLostProgress == \A o \in Orders: picked[o] >= Cardinality(committed[o])
ReservationsProtected == \A o \in Orders: reserved[o] + picked[o] = MaxPick
Conservation ==
    free + destination + reserved["A"] + reserved["B"] + picked["A"] + picked["B"] = Total

=============================================================================
