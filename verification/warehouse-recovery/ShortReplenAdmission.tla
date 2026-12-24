----------------------- MODULE ShortReplenAdmission -----------------------
EXTENDS Naturals, FiniteSets
CONSTANT Fault
VARIABLES state, latest, marker, held, designated, decisions, unsafe, queuedWrites
vars == <<state, latest, marker, held, designated, decisions, unsafe, queuedWrites>>
Init == /\ state="open" /\ latest=0 /\ marker=0 /\ held=FALSE
        /\ designated=300 /\ decisions={} /\ unsafe=FALSE /\ queuedWrites=0
Short == /\ state="open" /\ latest<2 /\ latest'=latest+1
         /\ state'="short" /\ marker'=latest'
         /\ UNCHANGED <<held,designated,decisions,unsafe,queuedWrites>>
Reopen == /\ state="short" /\ state'="open" /\ marker'=0
          /\ UNCHANGED <<latest,held,designated,decisions,unsafe,queuedWrites>>
OldWriterShort == /\ state="open" /\ latest>0 /\ state'="short" /\ marker'=0
                  /\ UNCHANGED <<latest,held,designated,decisions,unsafe,queuedWrites>>
Hold == /\ ~held /\ held'=TRUE
        /\ UNCHANGED <<state,latest,marker,designated,decisions,unsafe,queuedWrites>>
ChangeSource == /\ designated=300 /\ designated'=400
                /\ UNCHANGED <<state,latest,marker,held,decisions,unsafe,queuedWrites>>
Current(c) == state="short" /\ marker=c /\ ~held
SourceOK(kind,source) == kind="no-work" \/ source=designated
Admit(c,kind,source) == /\ c \in 1..latest /\ c \notin {d.command : d \in decisions}
                        /\ kind \in {"queued","no-work"} /\ source \in {300,400}
                        /\ ( (Current(c) /\ SourceOK(kind,source))
                             \/ (Fault="trust-equal-state" /\ state="short" /\ ~held /\ SourceOK(kind,source))
                             \/ (Fault="ignore-reopened" /\ ~held /\ SourceOK(kind,source))
                             \/ (Fault="ignore-source" /\ Current(c))
                             \/ (Fault="unguarded-no-work" /\ kind="no-work"))
                        /\ decisions'=decisions \cup {[command |-> c, decision |-> kind, source |-> source]}
                        /\ unsafe'=(unsafe \/ ~(Current(c) /\ SourceOK(kind,source)))
                        /\ queuedWrites'=queuedWrites + IF kind="queued" THEN 1 ELSE 0
                        /\ UNCHANGED <<state,latest,marker,held,designated>>
Replay(c) == /\ c \in {d.command : d \in decisions} /\ UNCHANGED vars
Next == Short \/ Reopen \/ OldWriterShort \/ Hold \/ ChangeSource
        \/ (\E c \in 1..2, kind \in {"queued","no-work"}, source \in {300,400}: Admit(c,kind,source))
        \/ (\E replayKey \in 1..2: Replay(replayKey))
Spec == Init /\ [][Next]_vars
AuthorizedAtCommit == ~unsafe
SingleDecisionPerCommand == Cardinality(decisions)=Cardinality({d.command : d \in decisions})
NoExtraQueueWrites == queuedWrites=Cardinality({d \in decisions : d.decision="queued"})
=============================================================================
