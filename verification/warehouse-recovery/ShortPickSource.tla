--------------------------- MODULE ShortPickSource ---------------------------
EXTENDS Naturals
CONSTANT Fault
Bins == {"A", "B"}
VARIABLES assigned, requested, originalVariant, mappedVariant, warehouse, eligible,
          currentShort, phase, zeroedBin, queuedBin, unsafeAtResolution
vars == <<assigned, requested, originalVariant, mappedVariant, warehouse, eligible,
          currentShort, phase, zeroedBin, queuedBin, unsafeAtResolution>>
Init == /\ assigned \in Bins \cup {"unassigned"}
        /\ requested \in Bins \cup {"absent"}
        /\ originalVariant=1 /\ mappedVariant=1 /\ warehouse=1 /\ eligible=TRUE
        /\ currentShort=TRUE /\ phase="receipt"
        /\ zeroedBin="none" /\ queuedBin="none" /\ unsafeAtResolution=FALSE
Deactivate == /\ eligible /\ eligible'=FALSE
              /\ UNCHANGED <<assigned,requested,originalVariant,mappedVariant,warehouse,currentShort,phase,zeroedBin,queuedBin,unsafeAtResolution>>
Remap == /\ mappedVariant=1 /\ mappedVariant'=2
         /\ UNCHANGED <<assigned,requested,originalVariant,warehouse,eligible,currentShort,phase,zeroedBin,queuedBin,unsafeAtResolution>>
OtherWarehouse == /\ warehouse=1 /\ warehouse'=2
                  /\ UNCHANGED <<assigned,requested,originalVariant,mappedVariant,eligible,currentShort,phase,zeroedBin,queuedBin,unsafeAtResolution>>
Reopen == /\ currentShort /\ currentShort'=FALSE
          /\ UNCHANGED <<assigned,requested,originalVariant,mappedVariant,warehouse,eligible,phase,zeroedBin,queuedBin,unsafeAtResolution>>
Target == IF requested="absent" THEN assigned ELSE requested
IdentityOK == /\ assigned \in Bins /\ Target=assigned
              /\ originalVariant=mappedVariant /\ warehouse=1 /\ eligible
Current == IdentityOK /\ currentShort
Admit == /\ phase="receipt"
         /\ (Current \/ (Fault="trust-explicit-bin" /\ Target \in Bins /\ currentShort /\ mappedVariant=originalVariant /\ warehouse=1 /\ eligible)
                     \/ (Fault="trust-remapped-sku" /\ assigned \in Bins /\ Target=assigned /\ currentShort /\ warehouse=1 /\ eligible)
                     \/ (Fault="ignore-reopened-line" /\ IdentityOK))
         /\ zeroedBin'=Target /\ queuedBin'=Target
         /\ unsafeAtResolution'=~Current /\ phase'="acted"
         /\ UNCHANGED <<assigned,requested,originalVariant,mappedVariant,warehouse,eligible,currentShort>>
Skip == /\ phase="receipt" /\ ~Current /\ phase'="skipped"
        /\ UNCHANGED <<assigned,requested,originalVariant,mappedVariant,warehouse,eligible,currentShort,zeroedBin,queuedBin,unsafeAtResolution>>
Next == Deactivate \/ Remap \/ OtherWarehouse \/ Reopen \/ Admit \/ Skip
Spec == Init /\ [][Next]_vars
ExactSourceAtResolution == ~unsafeAtResolution
NoWrongBin == zeroedBin="none" \/ zeroedBin=assigned
NoWrongReplen == queuedBin="none" \/ queuedBin=assigned
SkippedNoEffects == phase/="skipped" \/ (zeroedBin="none" /\ queuedBin="none")
=============================================================================
