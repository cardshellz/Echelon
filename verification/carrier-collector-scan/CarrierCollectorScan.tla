-------------------------- MODULE CarrierCollectorScan -------------------------
EXTENDS Naturals, FiniteSets
CONSTANT Fault
VARIABLES phase, declaredVersion, rowVersion, queries, startKey, lastKey, seen,
          duplicateFound, observedCount, generation, committedKey
vars == <<phase,declaredVersion,rowVersion,queries,startKey,lastKey,seen,
          duplicateFound,observedCount,generation,committedKey>>
Init == /\ phase="idle" /\ declaredVersion=3 /\ rowVersion=3 /\ queries=0
        /\ startKey=0 /\ lastKey=0 /\ seen={} /\ duplicateFound=FALSE
        /\ observedCount=0 /\ generation=0 /\ committedKey=0
Open == /\ phase="idle" /\ generation<2
        /\ phase'="open" /\ declaredVersion'=IF Fault="version-drift" THEN 2 ELSE 3
        /\ rowVersion'=3 /\ queries'=1 /\ startKey'=committedKey
        /\ lastKey'=committedKey /\ seen'={} /\ duplicateFound'=FALSE /\ observedCount'=0
        /\ UNCHANGED <<generation,committedKey>>
Fetch == /\ phase="open" /\ lastKey<4 /\ observedCount<2
         /\ LET k == IF Fault="duplicate" /\ observedCount>0 THEN lastKey ELSE lastKey+1
            IN /\ seen'=seen\cup{k} /\ lastKey'=k
               /\ duplicateFound'=duplicateFound \/ k<=lastKey
         /\ observedCount'=observedCount+1
         /\ queries'=IF Fault="requery" THEN queries+1 ELSE queries
         /\ UNCHANGED <<phase,declaredVersion,rowVersion,startKey,generation,committedKey>>
Commit == /\ phase="open" /\ (observedCount=2 \/ lastKey=4)
          /\ phase'="idle" /\ generation'=generation+1
          /\ committedKey'=IF lastKey=4 THEN 0 ELSE lastKey
          /\ UNCHANGED <<declaredVersion,rowVersion,queries,startKey,lastKey,seen,duplicateFound,observedCount>>
Next == Open \/ Fetch \/ Commit
Spec == Init /\ [][Next]_vars
VersionAgreement == declaredVersion=rowVersion
SingleCursorQuery == queries<=1
UniqueOrderedKeys == ~duplicateFound /\ Cardinality(seen)=observedCount
=============================================================================
