# Picking and replenishment model

Run from this directory with Java 21 and the [TLC 1.8.0 release jar](https://github.com/tlaplus/tlaplus/releases/tag/v1.8.0):

```sh
java -jar /path/to/tla2tools.jar -metadir /temporary/path/tlc-normal -config WarehouseRecovery.cfg WarehouseRecovery
```

Rerun with each alternative configuration and a distinct temporary metadata directory:

| Configuration | Expected result |
| --- | --- |
| WarehouseRecovery.cfg | Pass; 6,697 generated, 972 distinct, 0 remaining, depth 9 |
| duplicate-replay.cfg | NoDuplicateMoves fails: committed pick, lost response, retry moves stock again |
| discard-short-progress.cfg | NoLostProgress fails: committed pick, short resolution loses progress |
| borrow-reserved.cfg | ReservationsProtected fails: replenish after free stock is exhausted, consume another order's reservation |

Invariant violations exit 12 under TLC 1.8.0. The failing cases are negative controls for the model, not observed application defects.

Two orders each have two stable command keys and two reserved units, with two unreserved units shared by both orders. Each physical pick moves one unit; stock changes and command receipts are atomic. The scanner may lose a committed response and replay the same order/key. A short marker can be set and reopened without moving stock. Replenishment moves one unreserved unit to a separate destination counter. The exhaustive state graph covers all reachable interleavings **within these bounds only**. The receipt count and physical progress are independent variables; the reservation and conservation invariants compare the resulting movements.

The model does not show that the application uses one atomic commit, that it keeps and resends a stable key, that users can always recover or that any path meets a latency target. It omits restarts before a commit, incorrect keys, lock timing, multi-unit actions, rollback failures, bin identity and provider calls. Deadlock checking is intentionally disabled because all modeled work may terminate. Check the real TypeScript/PostgreSQL path separately using disposable fixtures before making implementation or release claims.
