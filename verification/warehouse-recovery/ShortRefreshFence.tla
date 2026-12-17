---- MODULE ShortRefreshFence ----
EXTENDS Naturals
CONSTANT GuardRefresh
VARIABLES owner, epoch, actor, admitted, phase, reserved, picked, staleReserve
vars == <<owner, epoch, actor, admitted, phase, reserved, picked, staleReserve>>

Init == /\ owner = "A" /\ epoch = 1
        /\ actor = "none" /\ admitted = 0 /\ phase = "idle"
        /\ reserved = 0 /\ picked = 0 /\ staleReserve = FALSE
Admit == /\ phase = "idle" /\ owner # "none"
         /\ actor' = owner /\ admitted' = epoch /\ phase' = "prepared"
         /\ UNCHANGED <<owner, epoch, reserved, picked, staleReserve>>
Release == /\ owner # "none" /\ epoch < 4 /\ owner' = "none"
           /\ epoch' = epoch + 1
           /\ UNCHANGED <<actor, admitted, phase, reserved, picked, staleReserve>>
Claim == /\ owner = "none" /\ epoch < 4
         /\ \E picker \in {"A","B"} : owner' = picker
         /\ epoch' = epoch + 1
         /\ UNCHANGED <<actor, admitted, phase, reserved, picked, staleReserve>>
Current == owner = actor /\ epoch = admitted
Refresh == /\ phase = "prepared" /\ (~GuardRefresh \/ Current)
           /\ phase' = "refreshed" /\ reserved' = 1 /\ staleReserve' = ~Current
           /\ UNCHANGED <<owner, epoch, actor, admitted, picked>>
Pick == /\ phase = "refreshed" /\ Current
        /\ phase' = "committed" /\ picked' = 1 /\ reserved' = 0
        /\ UNCHANGED <<owner, epoch, actor, admitted, staleReserve>>
Reject == /\ phase \in {"prepared", "refreshed"} /\ ~Current
          /\ phase' = "rejected"
          /\ UNCHANGED <<owner, epoch, actor, admitted, reserved, picked, staleReserve>>
Replay == /\ phase \in {"refreshed", "committed"} /\ UNCHANGED vars

Spec == Init /\ [][Admit \/ Release \/ Claim \/ Refresh \/ Pick \/ Reject \/ Replay]_vars
NoStaleReservation == ~staleReserve
AtMostOneUnit == reserved + picked <= 1
====
