--------------------- MODULE ControlTowerSegmentedProjection ---------------------
EXTENDS Naturals, FiniteSets
CONSTANT Fault
VARIABLES cursor, generation, work, phase, startCursor, staged, full,
          lastWrite, lastExpected, lastComplete, lastResolved, abortMismatch, cursorMismatch
vars == <<cursor,generation,work,phase,startCursor,staged,full,lastWrite,lastExpected,lastComplete,lastResolved,abortMismatch,cursorMismatch>>
Init == /\ cursor=0 /\ generation=0 /\ work={9} /\ phase="idle"
        /\ startCursor=0 /\ staged={} /\ full=FALSE
        /\ lastWrite={} /\ lastExpected={} /\ lastComplete=FALSE /\ lastResolved={}
        /\ abortMismatch=FALSE /\ cursorMismatch=FALSE
Prepare == /\ phase="idle" /\ generation<3
           /\ startCursor'=cursor /\ phase'="staged"
           /\ full' \in IF cursor=0 THEN BOOLEAN ELSE {FALSE}
           /\ staged'=IF cursor=2 THEN {3,4} ELSE {1,2}
           /\ UNCHANGED <<cursor,generation,work,lastWrite,lastExpected,lastComplete,lastResolved,abortMismatch,cursorMismatch>>
Commit == /\ phase="staged"
          /\ phase'="idle" /\ generation'=generation+1
          /\ cursor'=IF startCursor=0 /\ ~full /\ Fault/="skip-resume" THEN 2 ELSE 0
          /\ lastExpected'=staged
          /\ lastWrite'=IF Fault="partial-commit" THEN staged\{2,4} ELSE staged
          /\ lastComplete'=(startCursor=0 /\ full)
          /\ lastResolved'=IF lastComplete' \/ Fault="resolve-partial" THEN work\staged ELSE {}
          /\ work'=(work\lastResolved')\cup lastWrite'
          /\ cursorMismatch'=(cursor' # (IF startCursor=0 /\ ~full THEN 2 ELSE 0))
          /\ UNCHANGED <<startCursor,staged,full,abortMismatch>>
Abort == /\ phase="staged" /\ phase'="idle"
         /\ cursor'=IF Fault="advance-on-failure" THEN 2-cursor ELSE cursor
         /\ abortMismatch'=(cursor' # cursor)
         /\ UNCHANGED <<generation,work,startCursor,staged,full,lastWrite,lastExpected,lastComplete,lastResolved,cursorMismatch>>
Next == Prepare \/ Commit \/ Abort
Spec == Init /\ [][Next]_vars
NoUnseenResolution == lastComplete \/ lastResolved={}
AtomicWindowWrites == lastWrite=lastExpected
NoFailedAdvance == ~abortMismatch
DurableContinuation == ~cursorMismatch
=============================================================================
