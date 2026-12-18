# P08 catalog drill, 18 December 2026

**Arrivals passed after a test-only correction. Keep the heap check open.** Windows PostgreSQL 17.11 reproduced the original failures on both `C` and `en_US.UTF-8`. Nine unmodified catalog-read runs passed the 64 MiB check. A separate overlap experiment showed a sharp increase in process heap during simultaneous reads. The prior intermittent single-read failure remains unexplained.

These are synthetic observations from Echelon `ae6f55dc84ab55be48a650450de82e6f0d9fab88`, Windows x64, Node 24.19.0, Vitest 4.1.0. The baseline used the original catalog application and tests. Only the arrivals test changed for the verification run. The worktree also contained separate monitor work. No production database, customer records or remote providers participated.

## Baseline arrivals and case mapping

The [fixture](https://github.com/cardshellz/Echelon/blob/ae6f55dc84ab55be48a650450de82e6f0d9fab88/server/modules/dropship/__tests__/integration/dropship-catalog-arrivals.integration.test.ts#L75) compares four product names against three rules. Node lowercased the rules to `καρτες` (final sigma), `i\u0307stanbul` (i plus combining dot) and `école`. Its matching size IDs were 3101 and 3401. All three clusters were initialized with `-E UTF8` and reported provider `c` with matching locale names for collation and character classification.

| Cluster locale | PostgreSQL lower() of the three rules | SQL matching IDs | Unmodified arrivals | First failed assertion |
| --- | --- | --- | --- | --- |
| `C` | ΚΑΡΤΕΣ · İstanbul · École | none | 1 passed, 12 failed | [346](https://github.com/cardshellz/Echelon/blob/ae6f55dc84ab55be48a650450de82e6f0d9fab88/server/modules/dropship/__tests__/integration/dropship-catalog-arrivals.integration.test.ts#L346) expected 3201 in an empty deletion list |
| `en_US.UTF-8` | καρτεσ · İstanbul · école | 3201, 3401 | 1 passed, 12 failed | [342](https://github.com/cardshellz/Echelon/blob/ae6f55dc84ab55be48a650450de82e6f0d9fab88/server/modules/dropship/__tests__/integration/dropship-catalog-arrivals.integration.test.ts#L342) expected deletions 3201 and 3301, observed 3201 only |
| `English_United States.1252` | καρτεσ · İstanbul · école | 3201, 3401 | 13 passed | None |

[The first case](https://github.com/cardshellz/Echelon/blob/ae6f55dc84ab55be48a650450de82e6f0d9fab88/server/modules/dropship/__tests__/integration/dropship-catalog-arrivals.integration.test.ts#L326) verified migrated picks against the database's actual lowercase results, then predicted specific disagreements from the locale name. Both failures occurred before [followUp.runStage](https://github.com/cardshellz/Echelon/blob/ae6f55dc84ab55be48a650450de82e6f0d9fab88/server/modules/dropship/__tests__/integration/dropship-catalog-arrivals.integration.test.ts#L358). The two US locales produced identical lowercase strings. Only the UTF-8 name selected the branch expecting a plain ASCII i. Cases [share ordered state](https://github.com/cardshellz/Echelon/blob/ae6f55dc84ab55be48a650450de82e6f0d9fab88/server/modules/dropship/__tests__/integration/dropship-catalog-arrivals.integration.test.ts#L44), so the failure counts cannot establish twelve separate defects.

**Diagnostic controls.** A temporary Vite pre-transform changed only the test in memory. These results do not count as release passes.

- On `en_US.UTF-8`, asserting inserts [3101] and deletes [3201] at lines 338–347 yielded 10 passes and 3 failures. [The second locale check](https://github.com/cardshellz/Echelon/blob/ae6f55dc84ab55be48a650450de82e6f0d9fab88/server/modules/dropship/__tests__/integration/dropship-catalog-arrivals.integration.test.ts#L833) then expected `istanbul` and received `İstanbul`. Changing just that additional expectation to `İstanbul` yielded 13 passes.
- On `C`, asserting inserts [3101, 3401] and no deletes yielded 9 passes and 4 failures. [Size 3401](https://github.com/cardshellz/Echelon/blob/ae6f55dc84ab55be48a650450de82e6f0d9fab88/server/modules/dropship/__tests__/integration/dropship-catalog-arrivals.integration.test.ts#L371) came from conversion repair, while the test required a legacy pick. The [later edit-window case](https://github.com/cardshellz/Echelon/blob/ae6f55dc84ab55be48a650450de82e6f0d9fab88/server/modules/dropship/__tests__/integration/dropship-catalog-arrivals.integration.test.ts#L836) also needs an existing pick. As a fixture control, changing the rule to `éCOLE` to preserve a legacy pick and asserting inserts [3101] with no deletes yielded 13 passes. This changed the test input and removed one accented-uppercase disagreement.

## Verification with the revised arrivals test

The same 13 named cases ran against three fresh guarded Windows PostgreSQL 17.11 clusters, without any Vite diagnostic transforms. No cases were skipped. The application, migrations and vendor catalog reads were unchanged.

| Cluster locale | Arrivals | Main case repair inserts | Main case repair deletes |
| --- | --- | --- | --- |
| `C` | 13 passed | 3101, 3401 | none |
| `en_US.UTF-8` | 13 passed | 3101 | 3201 |
| `English_United States.1252` | 13 passed | 3101 | 3201 |

[conversionExpectations](../../server/modules/dropship/__tests__/integration/dropship-catalog-arrivals.integration.test.ts#L89) asks PostgreSQL to lowercase the fixed fixture strings in isolation. It derives the expected migration picks before inspecting any actual picks, repair decisions or audit events. The JavaScript rules and final IDs are pinned independently. On libc, 3101 must still be repaired. When SQL lowers the Greek rule to `καρτεσ` and the dotted I to ASCII i, both 3201 and 3301 must still be removed. The [main story](../../server/modules/dropship/__tests__/integration/dropship-catalog-arrivals.integration.test.ts#L369) retains the original uppercase accent and checks exact IDs, provenance, repair logs and audit changes.

The [edit-window fixture](../../server/modules/dropship/__tests__/integration/dropship-catalog-arrivals.integration.test.ts#L725) gives product 3400 the same accented spelling as its rule before migration. [FUP-1](../../server/modules/dropship/__tests__/integration/dropship-catalog-arrivals.integration.test.ts#L850) verifies it really was a legacy pick, moves it after release and requires the complete original target with exact pick sources and exact audited insertions and deletions. This catches losing the moved pick, adding a new size or reclassifying an unrelated product. Concurrency, vendor blocks, idempotency and stock assertions remain in place.

**Still unverified.** Linux CI and deployment-specific case mappings were outside this Windows rehearsal. Recheck the unmodified revised test on those engines.

## Catalog reads

The [30,000-size fixture](../../server/modules/dropship/__tests__/integration/dropship-vendor-catalog-read.integration.test.ts#L232) requires under 5,000 ms and under 64 MiB for each read. [measure](../../server/modules/dropship/__tests__/integration/dropship-vendor-catalog-read.integration.test.ts#L245) subtracts two process-wide heap samples and floors negative changes to zero. A zero can include garbage collection. Each cell below gives heap deltas in MiB for three independent invocations, in run order. Each invocation passed 7 of 7 tests.

| Locale | Page, 200 rows | Categories | IDs, add | Summary | Slowest read |
| --- | --- | --- | --- | --- | --- |
| C | 37.0 / 15.8 / 44.7 | 26.7 / 57.9 / 26.7 | 28.4 / 22.6 / 28.2 | 6.6 / 0.0 / 13.4 | 3,359 ms |
| en_US.UTF-8 | 44.7 / 16.0 / 15.8 | 26.6 / 60.5 / 60.5 | 28.2 / 28.0 / 20.2 | 10.5 / 11.4 / 18.1 | 3,275 ms |
| English_United States.1252 | 15.6 / 44.8 / 44.6 | 60.1 / 0.0 / 26.8 | 20.6 / 27.7 / 28.3 | 0.0 / 48.4 / 6.6 | 2,538 ms |

### Diagnostic overlap experiment

On a separate `en_US.UTF-8` cluster, an in-memory test transform replaced only the body of `measure`. With `--expose-gc` on the fork, run each read once alone, then twice in pairs using `Promise.all`. Before and after each batch, alternate `setImmediate` and `global.gc()` twice. Sample `process.memoryUsage().heapUsed` every 5 ms and on completion. Drop the results before the final collections. Return a fresh read for the ordinary functional assertions. The normal timing and heap gates were absent in this diagnostic.

| Read | Single sampled rise, MiB | Two simultaneous reads, combined rise in two trials, MiB | Post-GC change across batches, MiB |
| --- | --- | --- | --- |
| Page | 62.1 | 60.6 / 90.6 | 0.0 to +0.1 |
| Categories | 63.3 | 129.7 / 91.8 | 0.0 |
| IDs | 63.9 | 76.3 / 90.8 | 0.0 |
| Summary | 51.6 | 57.0 / 57.5 | −1.2 to +0.1 |

The largest observed process heap was 186.0 MiB, up from 56.3 MiB for the first category pair. Sampling can miss synchronous peaks. A combined delta cannot be attributed to either request individually. Forced collection changes execution, and three batches cannot establish long-run retention or production capacity.

[decideCatalogRows](../../server/modules/dropship/application/dropship-selection-atp-service.ts#L445) materializes candidates, override IDs and decisions before [pagination](../../server/modules/dropship/application/dropship-selection-atp-service.ts#L269), [ID filtering](../../server/modules/dropship/application/dropship-selection-atp-service.ts#L335) or [category aggregation](../../server/modules/dropship/application/dropship-selection-atp-service.ts#L367). [Summary counts](../../server/modules/dropship/infrastructure/dropship-selection-atp.repository.ts#L159) use a separate snapshot and reader. **Hypothesis.** Overlapping full-catalog evaluations create short-lived allocation pressure. Check allocation stacks, GC timing and repeated concurrent requests under the actual runtime memory limit before changing the query or the gate.

## Reproduction

1. Use a clean checkout without environment files, locked dependencies and the versions above. Copy [the cluster helper](../../scripts/dropship-stage0/postgres.mjs#L27) to a fresh temporary directory. In the temporary copy only, set [the initdb locale](../../scripts/dropship-stage0/postgres.mjs#L44) to each table value in turn and change [the synthetic role](../../scripts/dropship-stage0/postgres.mjs#L64) from `NOCREATEDB` to `CREATEDB`. Preserve `NOSUPERUSER`, local-only binding, generated credentials and shutdown. [createInventoryCutoverTestDatabase](../../server/modules/inventory/__tests__/fixtures/inventory-cutover-database.ts#L55) creates and drops a new database per suite. Never grant this capability on a shared cluster.
2. Use [the launcher's minimal child environment](../../scripts/dropship-stage0/run.mjs#L60) and the generated credentials only inside the cluster callback. Set `STAGE0_FILES` to a JSON array containing one repository-relative path at a time under `server/modules/dropship/__tests__/integration/`, first `dropship-catalog-arrivals.integration.test.ts`, then `dropship-vendor-catalog-read.integration.test.ts` three times in fresh processes. Give each run a fresh audit and report. Use the command below and inspect its exit code, JSON counts, first failed assertion and every `[pg-record]` line. The ordinary Stage 0 runner has a different file list and role.
3. Verify the [guard](../../scripts/dropship-stage0/guard.cjs#L20) installed in each fork and only local PostgreSQL connections were recorded. This held for the reported runs. Some separate test processes overlapped on the host, so wall times include possible contention. Stop each temporary cluster and verify shutdown before removing its directory.

```sh
node node_modules/vitest/vitest.mjs run --configLoader native --config scripts/dropship-stage0/vitest.config.mjs
```

```sql
SELECT version(), datlocprovider, datcollate, datctype, pg_encoding_to_char(encoding),
       lower('ΚΑΡΤΕΣ'), lower('İSTANBUL'), lower('ÉCOLE')
FROM pg_database WHERE datname = current_database();
```

## Follow-up on 18 December · reducing per-size work

[The candidate projection](../../server/modules/dropship/infrastructure/dropship-selection-atp.repository.ts#L276) leaves missing product line arrays null. PostgreSQL's Node driver skips the two array parsers for nulls. The existing [mapper](../../server/modules/dropship/infrastructure/dropship-selection-atp.repository.ts#L402) supplies the empty arrays. [Assertions](../../server/modules/dropship/__tests__/integration/dropship-vendor-catalog-read.integration.test.ts#L146) check both populated and ungrouped sizes.

In separate guarded PostgreSQL runs the 30,000-size page showed 48.8, 44.1 and 44.1 MiB of heap growth before the change and 19.9 and 20.0 MiB afterwards. Both candidate runs passed all seven cases including the unchanged 64 MiB and five-second limits. The slowest candidate read took 4,055 ms. ID reads varied from 14.7 to 56.9 MiB and summary reads from 16.8 to 19.7 MiB on the candidate. These are process deltas in synthetic fixtures. They do not prove the original intermittent cause, a safe concurrency limit or a production memory bound.
