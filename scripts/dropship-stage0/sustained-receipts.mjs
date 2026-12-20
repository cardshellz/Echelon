import { stripVTControlCharacters } from "node:util";
import { webMemoryFlags } from "./sustained.mjs";

// Independent of the fixture's loop bounds. Reducing or skipping its work must fail
// the launcher even when the test framework reports a successful case.
const warmups = 2;
const measured = 12;
const webLimitKiB = 512 * 1024;
const retainedBudgetBytes = 128 * 1024 * 1024;
const positive = value => Number.isSafeInteger(value) && value > 0;

export function verifyMeasurements(stdout) {
  const rows = stripVTControlCharacters(stdout).split(/\r?\n/).map(line => line.trim())
    .filter(line => line.startsWith('{"measurement":"w6_sustained_')).map(line => JSON.parse(line));
  const flags = webMemoryFlags();
  const ids = new Set();
  let next = 0;
  let maxRSSKiB = 0;
  function memory(sample) {
    if (!positive(sample?.heapUsed) || !positive(sample.maxRSSKiB)
        || sample.maxRSSKiB < maxRSSKiB || sample.maxRSSKiB > webLimitKiB) {
      throw new Error("Sustained W6 memory reading missing, inconsistent or over budget");
    }
    maxRSSKiB = sample.maxRSSKiB;
    return sample.heapUsed;
  }
  function checkpoint(phase) {
    const point = rows[next++];
    if (point?.measurement !== "w6_sustained_retained" || point.phase !== phase
        || JSON.stringify(point.flags) !== JSON.stringify(flags)) {
      throw new Error("Missing sustained W6 checkpoint or incorrect web flags at " + phase);
    }
    return memory(point.memory);
  }
  function edit(iteration, phase) {
    const row = rows[next++];
    if (row?.measurement !== "w6_sustained_edit" || row.phase !== phase || row.iteration !== iteration
        || !positive(row.requestId) || ids.has(row.requestId) || row.products !== 10_000
        || row.textBytes !== 30_000_000 || row.busyRejected !== (iteration === warmups + 1)
        || !positive(row.statements) || !positive(row.elapsedMs)) {
      throw new Error("Missing or invalid sustained W6 edit " + iteration);
    }
    memory(row.peak);
    ids.add(row.requestId);
  }

  checkpoint("baseline");
  for (let i = 1; i <= warmups; i++) edit(i, "warmup");
  const warm = checkpoint("warmup");
  for (let i = 1; i <= measured; i++) edit(i + warmups, "workload");
  const retainedDeltaBytes = checkpoint("cooldown") - warm;
  if (next !== rows.length || retainedDeltaBytes > retainedBudgetBytes) {
    throw new Error("Extra sustained W6 records or excessive retained memory");
  }
  return { warmups, measured, maxRSSKiB, retainedDeltaBytes };
}
