---------------------- MODULE ScannerReservationRetry ----------------------
EXTENDS Naturals

CONSTANT Fault
Kinds == {"none", "same", "moved-bin", "changed-demand", "released"}
VARIABLES phase, kind, revision, bound, quantity, movements, receipt, lost
vars == <<phase, kind, revision, bound, quantity, movements, receipt, lost>>

Init ==
    /\ phase = "ready"
    /\ kind = "none"
    /\ revision = 1
    /\ bound = 0
    /\ quantity = 2
    /\ movements = 0
    /\ receipt = FALSE
    /\ lost = FALSE

Freeze ==
    /\ phase = "ready"
    /\ phase' = "frozen"
    /\ bound' = revision
    /\ UNCHANGED <<kind, revision, quantity, movements, receipt, lost>>

Replace(k) ==
    /\ phase = "frozen"
    /\ revision = 1
    /\ revision' = 2
    /\ kind' = k
    /\ UNCHANGED <<phase, bound, quantity, movements, receipt, lost>>

Rebind ==
    /\ phase = "frozen"
    /\ bound < revision
    /\ (kind = "same" \/ (kind = "released" /\ Fault = "ignore-lineage"))
    /\ bound' = revision
    /\ phase' = "rebound"
    /\ UNCHANGED <<kind, revision, quantity, movements, receipt, lost>>

EditAtCommit ==
    /\ phase = "rebound"
    /\ quantity = 2
    /\ quantity' = 3
    /\ UNCHANGED <<phase, kind, revision, bound, movements, receipt, lost>>

Commit(drop) ==
    /\ phase \in {"frozen", "rebound"}
    /\ revision = bound
    /\ (quantity = 2 \/ Fault = "ignore-commit-quantity")
    /\ movements' = movements + 1
    /\ phase' = "committed"
    /\ receipt' = TRUE
    /\ lost' = drop
    /\ UNCHANGED <<kind, revision, bound, quantity>>

Reject ==
    /\ ((phase = "frozen" /\ bound < revision /\ kind \notin {"same"})
        \/ (phase = "rebound" /\ quantity # 2))
    /\ phase' = "rejected"
    /\ UNCHANGED <<kind, revision, bound, quantity, movements, receipt, lost>>

Replay ==
    /\ phase = "committed" /\ receipt /\ lost
    /\ lost' = FALSE
    /\ UNCHANGED <<phase, kind, revision, bound, quantity, movements, receipt>>

Next ==
    \/ Freeze
    \/ \E k \in Kinds \ {"none"}: Replace(k)
    \/ Rebind
    \/ EditAtCommit
    \/ \E drop \in BOOLEAN: Commit(drop)
    \/ Reject
    \/ Replay

Spec == Init /\ [][Next]_vars

OneWrite == movements \in 0..1 /\ (receipt <=> movements = 1)
UnchangedWork == movements = 0 \/ (kind \in {"none", "same"} /\ quantity = 2)
NoRejectedWrite == phase # "rejected" \/ (movements = 0 /\ ~receipt)

=============================================================================
