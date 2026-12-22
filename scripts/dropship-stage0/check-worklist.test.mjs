import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import test from "node:test";
import { renderWorklist } from "./render-worklist.mjs";

const data = new URL("../../docs/dropship/release-worklist.json", import.meta.url);
const read = () => JSON.parse(readFileSync(data, "utf8"));

test("Stage 0 retains the six launch gates and their prerequisites", () => {
  const gates = read().items.filter(item => item.stage === 0);
  assert.deepEqual(gates.map(item => item.id).sort(), ["G01", "G02", "G03", "G04", "G05", "G06"]);
  const prerequisites = Object.fromEntries(gates.map(item => [item.id, item.dependencies]));
  assert.deepEqual(prerequisites, {
    G01: [],
    G02: ["G01"],
    G03: ["G01"],
    G04: ["G02"],
    G05: ["G04"],
    G06: ["G01"],
  });
});

test("renders the entire ledger once with matching anchors, review sources and export rows", () => {
  const plan = read();
  const html = renderWorklist(plan);
  const rows = JSON.parse(html.match(/^const values=(.+);$/m)[1]);
  const ids = plan.items.map(row => row.id);
  assert.deepEqual(rows.map(row => row[0]), ids);
  assert.deepEqual([...html.matchAll(/<details class="item" id="(\w+)"/g)].map(match => match[1]), ids);
  for (const [index, row] of plan.items.entries()) {
    assert.equal(rows[index][3], row.status);
    assert.equal(rows[index][13].split(" | ").length, row.source.length + (row.guides?.length ?? 0));
  }
});

test("unknown dependencies, incomplete evidence and premature stage sign-off fail", () => {
  const valid = read();
  const first = valid.items[0];
  const signed = { ...first, status: "Verified", progress: "Checked", updated: valid.updated,
    reviewer: "Reviewer", evidence: "Run", revision: "revision", remaining: undefined };
  const next = valid.items.find(row => row.stage === 1);
  const minimal = { ...valid, stages: valid.stages.slice(0, 2), items: [signed, { ...next, dependencies: [] }] };
  assert.doesNotThrow(() => renderWorklist(minimal));
  for (const changes of [{ reviewer: undefined }, { revision: undefined }, { evidence: undefined },
    { remaining: "Needs review" }, { dependencies: ["X99"] }]) {
    assert.throws(() => renderWorklist({ ...minimal, items: [{ ...signed, ...changes }, minimal.items[1]] }));
  }
  const pending = { ...signed, status: "In progress", remaining: "Recheck" };
  assert.throws(() => renderWorklist({ ...minimal, items: [pending, { ...signed, id: next.id, stage: 1 }] }));
});

test("planned work shows the post-testing store decision before progress is recorded", () => {
  const plan = read();
  const item = plan.items.find(row => row.id === "B04");
  assert.match(item.remaining, /one store per plan and offer a second for a monthly fee/);
  const html = renderWorklist(plan);
  const details = html.split('id="B04"')[1].split("</details>")[0];
  assert.ok(details.includes(item.remaining));
  const rows = JSON.parse(html.match(/^const values=(.+);$/m)[1]);
  assert.equal(rows.find(row => row[0] === item.id)[15], item.remaining);
});

test("notes remain plain text in the page and embedded export", () => {
  const plan = read();
  plan.items[0].title = "</script><script>alert(1)</script>";
  const html = renderWorklist(plan);
  assert.ok(!html.includes(plan.items[0].title));
  assert.ok(html.includes("&lt;/script&gt;"));
  assert.equal(JSON.parse(html.match(/^const values=(.+);$/m)[1])[0][6], plan.items[0].title);
});
