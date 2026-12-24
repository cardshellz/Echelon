# Notification dedupe window

A duplicate logical event may arrive concurrently from independent workers.
For a notification type and explicit dedupe key, the existing scoped window
must admit at most one durable row per eligible recipient; expired events and
other keys remain independent. WebSocket is a post-commit hint, never the
durable notification record.

`NotificationDedupe` models two overlapping callers, one recipient, one key
in an unexpired window, possible insert rollback and WebSocket hint. TLC
explored 15 generated / 11 distinct states. Removing the read/write
serialization violates OneRowPerKeyWindow; broadcasting before commit
violates NoHintBeforeCommit (both negative controls exit 12).

The disposable PostgreSQL test uses the real notification service; a
synthetic insert barrier lets two callers read an empty dedupe window and
then attempt insert together. Before correction, both rows and hints were
created. The owner now serializes recheck and insert via a transaction
advisory lock on type/key, explicitly using read committed isolation so
the waiting caller observes a preceding committed row. Unrelated keys
need no global notification lock. An insert failure rolls back before
broadcast and permits retry; an expired occurrence remains admissible.
Hash collisions can conservatively serialize unrelated keys, but the
query still compares exact type, recipient, dedupe key and window. No
live notification, permission, account or provider was accessed.
