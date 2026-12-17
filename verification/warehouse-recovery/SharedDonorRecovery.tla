----------------------- MODULE SharedDonorRecovery -----------------------
EXTENDS Naturals, FiniteSets

CONSTANT Fault
Orders == {"donor", "follower"}
Keys == 1..2
Yield == 5
Demand == 2
ProtectedPacks == 2

VARIABLES cases, breaks, packs, reserved, protected, picked, receipts, lost, short
vars == <<cases, breaks, packs, reserved, protected, picked, receipts, lost, short>>

Init ==
    /\ cases = 2
    /\ breaks = 0
    /\ packs = ProtectedPacks
    /\ protected = ProtectedPacks
    /\ reserved = [o \in Orders |-> 0]
    /\ picked = [o \in Orders |-> 0]
    /\ receipts = [o \in Orders |-> {}]
    /\ lost = [o \in Orders |-> {}]
    /\ short = {}

\* Either order may trigger the one shared conversion. It binds both orders'
\* demand, leaves one surplus pack, and may not consume the other reserved case.
\* Case work, this pick, and the receipt commit atomically in the model.
Scan(o, k, drop) ==
    /\ o \notin short
    /\ k \notin receipts[o]
    /\ picked[o] < Demand
    /\ LET open == breaks = 0
       IN /\ cases' = IF open THEN cases - 1 ELSE cases
          /\ breaks' = IF open THEN breaks + 1 ELSE breaks
          /\ packs' = (IF open THEN packs + Yield ELSE packs) - 1
          /\ reserved' = [a \in Orders |->
                 (IF open THEN Demand ELSE reserved[a]) - (IF a = o THEN 1 ELSE 0)]
    /\ picked' = [picked EXCEPT ![o] = @ + 1]
    /\ receipts' = [receipts EXCEPT ![o] = @ \cup {k}]
    /\ lost' = IF drop THEN [lost EXCEPT ![o] = @ \cup {k}] ELSE lost
    /\ UNCHANGED <<protected, short>>

Replay(o, k) ==
    /\ k \in lost[o]
    /\ lost' = [lost EXCEPT ![o] = @ \ {k}]
    /\ IF Fault = "split-on-replay" /\ cases > 0
       THEN /\ cases' = cases - 1
            /\ breaks' = breaks + 1
            /\ packs' = packs + Yield
       ELSE UNCHANGED <<cases, breaks, packs>>
    /\ UNCHANGED <<reserved, protected, picked, receipts, short>>

MarkShort(o) ==
    /\ o \notin short
    /\ picked[o] < Demand
    /\ short' = short \cup {o}
    /\ UNCHANGED <<cases, breaks, packs, reserved, protected, picked, receipts, lost>>

Reopen(o) ==
    /\ o \in short
    /\ short' = short \ {o}
    /\ UNCHANGED <<cases, breaks, packs, reserved, protected, picked, receipts, lost>>

BorrowProtected ==
    /\ Fault = "borrow-protected"
    /\ protected > 0
    /\ protected' = protected - 1
    /\ UNCHANGED <<cases, breaks, packs, reserved, picked, receipts, lost, short>>

Next ==
    \/ \E o \in Orders, k \in Keys, drop \in BOOLEAN: Scan(o, k, drop)
    \/ \E o \in Orders, k \in Keys: Replay(o, k)
    \/ \E o \in Orders: MarkShort(o) \/ Reopen(o)
    \/ BorrowProtected

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ cases \in 0..2
    /\ breaks \in 0..2
    /\ packs \in 0..(2 * Yield + ProtectedPacks)
    /\ protected \in 0..ProtectedPacks
    /\ reserved \in [Orders -> 0..Demand]
    /\ picked \in [Orders -> 0..Demand]
    /\ receipts \in [Orders -> SUBSET Keys]
    /\ lost \in [Orders -> SUBSET Keys]
    /\ \A o \in Orders: lost[o] \subseteq receipts[o]
    /\ short \subseteq Orders

OneBreak == breaks <= 1 /\ cases >= 1
ExactProgress == \A o \in Orders: picked[o] = Cardinality(receipts[o])
ReservationsProtected ==
    /\ protected = ProtectedPacks
    /\ \A o \in Orders: reserved[o] + picked[o] = IF breaks = 0 THEN 0 ELSE Demand
    /\ reserved["donor"] + reserved["follower"] + protected <= packs
Conservation ==
    cases * Yield + packs + picked["donor"] + picked["follower"] = 2 * Yield + ProtectedPacks

=============================================================================
