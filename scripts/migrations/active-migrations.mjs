import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { validateMigrationDirectory } from "./migration-policy.mjs";

export const RETIRED_PICKER_ASSIGNMENT = "900000090000022280001_picker_assignment_revision.sql";
export const ONLINE_PICKER_ASSIGNMENT = "900000091000022290001_online_picker_assignment_fence.sql";
export const RETIRED_PICKER_ASSIGNMENT_HASH = "0b6a2e45d5893948b564e71743dfe14435e5c6c1dd9e80571a49bdd9d43737e5";

const RETIRED_PICKER_ASSIGNMENT_CRLF_HASH = "10d12fd1f74631bd90bb717b61e9826c6bba6009fc4182b4988986217918c992";

export function assertKnownRetiredPickerAssignmentHash(hash) {
  if (hash != null && hash !== RETIRED_PICKER_ASSIGNMENT_HASH && hash !== RETIRED_PICKER_ASSIGNMENT_CRLF_HASH) {
    throw new Error("Unexpected recorded hash for the retired picker assignment migration");
  }
}

// CI still validates both immutable files and provenance. Only execution,
// fresh-DB records and drift expectations use this explicit supersession.
export function activeMigrationFiles(directory) {
  const files = validateMigrationDirectory(directory);
  if (!files.includes(ONLINE_PICKER_ASSIGNMENT)) {
    throw new Error("Missing online picker assignment replacement; refusing to run migrations");
  }
  const original = readFileSync(join(directory, RETIRED_PICKER_ASSIGNMENT), "utf8").replaceAll("\r\n", "\n");
  if (createHash("sha256").update(original).digest("hex") !== RETIRED_PICKER_ASSIGNMENT_HASH) {
    throw new Error("Unexpected retired picker migration checksum");
  }
  return files.filter(file => file !== RETIRED_PICKER_ASSIGNMENT);
}
