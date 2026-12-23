------------------------- MODULE ReplenSourceFence -------------------------
EXTENDS Naturals, FiniteSets
CONSTANT Fault
Sources == {"W1:A:CASE", "W1:B:CASE", "W1:A:OTHER"}
None == "none"
VARIABLES stock, competingMoves, taskSource, taskRev, ownerRev, shown,
          admittedTask, admittedOwner, phase, receipt, receiptTask, receiptOwner,
          physicalMoves, staleCommit
vars == <<stock, competingMoves, taskSource, taskRev, ownerRev, shown,
          admittedTask, admittedOwner, phase, receipt, receiptTask, receiptOwner,
          physicalMoves, staleCommit>>

Init == /\ stock = [s \in Sources |-> 2]
        /\ competingMoves = [s \in Sources |-> 0]
        /\ taskSource = "W1:A:CASE" /\ taskRev = 1 /\ ownerRev = 1
        /\ shown = None /\ admittedTask = 0 /\ admittedOwner = 0
        /\ phase = "idle" /\ receipt = None /\ receiptTask = 0 /\ receiptOwner = 0
        /\ physicalMoves = [s \in Sources |-> 0] /\ staleCommit = FALSE
Present == /\ phase = "idle" /\ stock[taskSource] > 0
           /\ shown' = taskSource /\ admittedTask' = taskRev /\ admittedOwner' = ownerRev
           /\ phase' = "prepared"
           /\ UNCHANGED <<stock, competingMoves, taskSource, taskRev, ownerRev,
                          receipt, receiptTask, receiptOwner, physicalMoves, staleCommit>>
Drain(s) == /\ stock[s] > 0 /\ stock' = [stock EXCEPT ![s] = @ - 1]
            /\ competingMoves' = [competingMoves EXCEPT ![s] = @ + 1]
            /\ UNCHANGED <<taskSource,taskRev,ownerRev,shown,admittedTask,
                           admittedOwner,phase,receipt,receiptTask,receiptOwner,physicalMoves,staleCommit>>
Replan(s) == /\ taskRev < 2 /\ s # taskSource /\ stock[s] > 0
             /\ taskSource' = s /\ taskRev' = taskRev + 1
             /\ UNCHANGED <<stock,competingMoves,ownerRev,shown,admittedTask,admittedOwner,
                            phase,receipt,receiptTask,receiptOwner,physicalMoves,staleCommit>>
Handoff == /\ ownerRev < 2 /\ ownerRev' = ownerRev + 1
           /\ UNCHANGED <<stock,competingMoves,taskSource,taskRev,shown,admittedTask,admittedOwner,
                          phase,receipt,receiptTask,receiptOwner,physicalMoves,staleCommit>>
Current == taskRev = admittedTask /\ ownerRev = admittedOwner /\ shown = taskSource
Commit(s) == /\ phase = "prepared" /\ stock[s] > 0
             /\ (s = shown \/ Fault = "fallback")
             /\ ((taskRev = admittedTask /\ taskSource = shown) \/ Fault = "stale-task" \/ Fault = "fallback")
             /\ (ownerRev = admittedOwner \/ Fault = "stale-owner")
             /\ stock' = [stock EXCEPT ![s] = @ - 1]
             /\ physicalMoves' = [physicalMoves EXCEPT ![s] = @ + 1]
             /\ receipt' = s /\ receiptTask' = taskRev /\ receiptOwner' = ownerRev
             /\ staleCommit' = ~Current /\ phase' = "committed"
             /\ UNCHANGED <<competingMoves,taskSource,taskRev,ownerRev,shown,admittedTask,admittedOwner>>
Reject == /\ phase = "prepared" /\ (~Current \/ stock[shown] = 0)
          /\ phase' = "rejected"
          /\ UNCHANGED <<stock,competingMoves,taskSource,taskRev,ownerRev,shown,admittedTask,admittedOwner,
                         receipt,receiptTask,receiptOwner,physicalMoves,staleCommit>>
LoseResponse == /\ phase = "committed" /\ phase' = "lost"
                /\ UNCHANGED <<stock,competingMoves,taskSource,taskRev,ownerRev,shown,admittedTask,admittedOwner,
                               receipt,receiptTask,receiptOwner,physicalMoves,staleCommit>>
Replay == /\ phase = "lost" /\ phase' = "committed"
          /\ IF Fault = "duplicate" /\ stock[receipt] > 0
             THEN /\ physicalMoves' = [physicalMoves EXCEPT ![receipt] = @ + 1]
                  /\ stock' = [stock EXCEPT ![receipt] = @ - 1]
             ELSE UNCHANGED <<physicalMoves,stock>>
          /\ UNCHANGED <<competingMoves,taskSource,taskRev,ownerRev,shown,admittedTask,admittedOwner,
                         receipt,receiptTask,receiptOwner,staleCommit>>
Next == Present \/ (\E s \in Sources: Drain(s) \/ Replan(s) \/ Commit(s)) \/ Handoff \/ Reject \/ LoseResponse \/ Replay
Spec == Init /\ [][Next]_vars
ExactSource == receipt = None \/ receipt = shown
AssignmentAndTaskCurrentAtCommit == ~staleCommit
NoDuplicateMovement == \A s \in Sources: physicalMoves[s] <= 1
Conservation == \A s \in Sources: stock[s] + competingMoves[s] + physicalMoves[s] = 2
RejectedHasNoMovement == phase # "rejected" \/ (\A s \in Sources: physicalMoves[s] = 0)
=============================================================================
