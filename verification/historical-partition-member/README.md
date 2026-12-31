# Complete split-line historical picked custody

A bounded three-member partition (1 + 2 + 2 units) models a single reviewed source settlement. The unposted physical portions must exactly exhaust remaining picked custody, not merely contain the selected quantity. A concurrent different member can commit through the same owner; that invalidates the previously reviewed snapshot. Replaying a committed member does not create a second receipt. The four mutations demonstrate coverage, freshness, receipt uniqueness/conservation, and exposure failures.

The model abstracts exact carrier, commercial, package allocation, and current WMS identities as complete evidence; the PostgreSQL tests exercise real owner transactions, exact mappings, item-level commercial activations, review hashes, publication equality, and receipt lineage. This is not production data authorization or a proof of all possible warehouse flows.
