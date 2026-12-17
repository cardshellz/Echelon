---- MODULE AssignmentFence ----
EXTENDS Naturals, Integers
CONSTANT Fence, MatchEpoch
VARIABLES owner, epoch, phase, actor, admitted, mode, picked, stock, ledger, late
vars == <<owner, epoch, phase, actor, admitted, mode, picked, stock, ledger, late>>
Init == /\ owner = "A" /\ epoch = 1 /\ phase = "idle"
        /\ actor = "A" /\ admitted = 0 /\ mode = 1
        /\ picked = 1 /\ stock = 3 /\ ledger = 0 /\ late = FALSE
Prepare == /\ phase = "idle" /\ owner # "none"
           /\ \E d \in {-1,1} : mode' = d
           /\ phase' = "prepared" /\ actor' = owner /\ admitted' = epoch
           /\ UNCHANGED <<owner, epoch, picked, stock, ledger, late>>
Release == /\ owner # "none" /\ owner' = "none"
           /\ UNCHANGED <<epoch, phase, actor, admitted, mode, picked, stock, ledger, late>>
Claim == /\ owner = "none" /\ epoch < 3
         /\ \E who \in {"A","B"} : owner' = who
         /\ epoch' = epoch + 1
         /\ UNCHANGED <<phase, actor, admitted, mode, picked, stock, ledger, late>>
Allowed == owner = actor /\ epoch = admitted
Guard == owner = actor /\ (~MatchEpoch \/ epoch = admitted)
Commit == /\ phase = "prepared" /\ (~Fence \/ Guard)
          /\ phase' = "committed" /\ picked' = picked + mode /\ stock' = stock - mode
          /\ ledger' = ledger + 1 /\ late' = ~Allowed
          /\ UNCHANGED <<owner, epoch, actor, admitted, mode>>
Reject == /\ phase = "prepared" /\ Fence /\ ~Guard
          /\ phase' = "rejected"
          /\ UNCHANGED <<owner, epoch, actor, admitted, mode, picked, stock, ledger, late>>
Replay == /\ phase = "committed" /\ UNCHANGED vars
Spec == Init /\ [][Prepare \/ Release \/ Claim \/ Commit \/ Reject \/ Replay]_vars
NoStaleCommit == ~late
ConservesCustody == picked + stock = 4
AtMostOneMovement == ledger <= 1 /\ (ledger = 1 <=> phase = "committed")
====
