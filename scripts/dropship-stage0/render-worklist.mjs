// Render a portable offline worklist from the versioned release record.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const text = z.string().trim().min(1);
const day = z.string().date();
const key = z.string().regex(/^[A-Z][0-9]{2}$/);
const status = z.enum(["In progress", "Evidence needed", "Verified", "Planned"]);
const item = z.object({
  id: key, stage: z.number().int().nonnegative(), title: text, lead: text, status,
  dependencies: z.array(key), finding: text, work: text, passCondition: text,
  source: z.array(z.string().regex(/^[\w.\/-]+#L\d+(?:-L\d+)?$/)).min(1),
  guides: z.array(text).optional(), updated: day.optional(), progress: text.optional(),
  remaining: text.optional(), evidence: text.optional(), assignee: text.optional(),
  reviewer: text.optional(), revision: text.optional(),
}).strict();
const schema = z.object({
  reviewCommits: z.record(z.string().regex(/^[\w-]+$/), z.string().regex(/^[a-f0-9]{40}$/)),
  guides: z.record(text, z.string().url().startsWith("https://")),
  stages: z.array(z.object({ stage: z.number().int(), name: text, exit: text })).min(1),
  items: z.array(item).min(1), updated: day, releaseDecision: text, summary: text,
}).strict();

function validate(plan) {
  const seen = new Map();
  for (const [index, stage] of plan.stages.entries()) {
    if (stage.stage !== index || !plan.items.some(row => row.stage === index)) {
      throw new Error("Missing or unordered release stage " + index);
    }
  }
  for (const row of plan.items) {
    if (seen.has(row.id) || !plan.stages[row.stage]) throw new Error("Invalid row " + row.id);
    if (row.updated > plan.updated || (row.status !== "Planned" && (!row.updated || !row.progress))) {
      throw new Error("Missing or inconsistent progress for " + row.id);
    }
    if (row.status !== "Verified" && row.status !== "Planned" && !row.remaining) {
      throw new Error("Missing next check for " + row.id);
    }
    for (const id of row.dependencies) {
      if (!seen.has(id) || seen.get(id).stage > row.stage) throw new Error("Invalid prerequisite " + id);
    }
    if (row.status === "Verified") {
      const unmet = plan.items.some(other =>
        (other.stage < row.stage || row.dependencies.includes(other.id)) && other.status !== "Verified");
      if (unmet || !row.evidence || !row.reviewer || !row.revision || row.remaining) {
        throw new Error("Sign-off requires earlier gates, evidence, reviewer and revision for " + row.id);
      }
    }
    seen.set(row.id, row);
  }
}

const escape = value => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
const option = (value, label) => '<option value="' + escape(value) + '">' + escape(label) + "</option>";
function sources(row, plan) {
  const links = row.source.map(source => {
    const repo = Object.keys(plan.reviewCommits).find(name => source.startsWith(name + "/")) ?? "Echelon";
    const file = source.startsWith(repo + "/") ? source.slice(repo.length + 1) : source;
    if (file.includes("..")) throw new Error("Invalid path for " + row.id);
    return [repo + " / " + file, "https://github.com/cardshellz/" + repo + "/blob/" + plan.reviewCommits[repo] + "/" + file];
  });
  for (const label of row.guides ?? []) {
    if (!Object.hasOwn(plan.guides, label)) throw new Error("Missing reference " + label);
    links.push([label, plan.guides[label]]);
  }
  return links;
}

function renderItem(row, plan, csv) {
  const e = escape;
  const links = sources(row, plan);
  const initial = row.stage ? "Complete stage " + (row.stage - 1) : "Start in stage 0";
  const previous = row.dependencies.map(id => '<a class="prev" href="#' + id + '">' + id + "</a>").join(" ");
  const refs = links.map(([label, url]) =>
    '<a target="_blank" rel="noopener noreferrer" href="' + e(url) + '">' + e(label) + "</a>").join("");
  const update = row.progress ? [
    '<div class="update"><b>', e(row.updated), "</b> &nbsp; ", e(row.progress),
    row.remaining ? "<div><b>Still needed</b> &nbsp; " + e(row.remaining) + "</div>" : "",
    row.evidence ? "<div><b>Record</b> &nbsp; " + e(row.evidence) + "</div>" : "",
    row.reviewer ? "<div><b>Reviewer</b> &nbsp; " + e(row.reviewer) + "</div>" : "",
    row.revision ? "<div><b>Revision</b> &nbsp; " + e(row.revision) + "</div>" : "",
    "</div>",
  ].join("") : row.reviewer ? '<div class="update"><b>Reviewer</b> &nbsp; ' + e(row.reviewer) + "</div>" : "";
  csv.push([row.id, row.stage, row.lead, row.status, row.assignee ?? "", row.reviewer ?? "", row.title,
    [initial, ...row.dependencies].join(" · "), row.finding, row.work, row.passCondition, row.evidence ?? "",
    row.revision ?? "", links.map(([, url]) => url).join(" | "), row.progress ?? "", row.remaining ?? "", row.updated ?? ""]);
  return [
    '<details class="item" id="', row.id, '" data-owner="', e(row.lead), '" data-state="', e(row.status), '">',
    "<summary><code>", row.id, '</code><span class="title">', e(row.title), " <small>", e(row.status),
    '</small></span><span class="role">', e(row.lead), '</span><span class="icon" aria-hidden="true"></span></summary>',
    '<div class="body">', update, '<div class="prior">', initial, previous ? " · Direct dependencies " + previous : "",
    '</div><div class="grid"><div><h3>Review finding</h3>', e(row.finding), "</div><div><h3>Proposed work</h3>",
    e(row.work), '</div><div class="prove"><h3>Pass condition</h3>', e(row.passCondition),
    '</div></div><div class="refs"><b>Review evidence and source locations</b>', refs, "</div></div></details>",
  ].join("");
}

export function renderWorklist(input) {
  const plan = schema.parse(input);
  validate(plan);
  const csv = [];
  const counts = new Map(status.options.map(label =>
    [label, plan.items.filter(row => row.status === label).length]));
  const fields = {
    date: plan.updated, summary: escape(plan.summary), decision: escape(plan.releaseDecision),
    stats: [...counts].map(([name, n]) => "<span>" + n + " " + name.toLowerCase() + "</span>").join(""),
    statusopt: [...counts].filter(([, n]) => n).map(([name]) => option(name, name)).join(""),
    owners: [...new Set(plan.items.map(row => row.lead))].sort().map(name => option(name, name)).join(""),
    stageopt: plan.stages.map(s => option(s.stage, s.stage + " · " + s.name)).join(""),
    content: plan.stages.map(s => [
      '<section class="stage" data-num="', s.stage, '"><div class="stitle"><div class="step">',
      String(s.stage).padStart(2, "0"), "</div><div><h2>", escape(s.name),
      '</h2><div class="tip"><b>Exit test</b> ', escape(s.exit), "</div></div></div>",
      ...plan.items.filter(row => row.stage === s.stage).map(row => renderItem(row, plan, csv)), "</section>",
    ].join("")).join("\n"),
    values: JSON.stringify(csv).replaceAll("<", "\\u003c"),
  };
  return readFileSync(new URL("./worklist.template.html", import.meta.url), "utf8")
    .replace(/\$(date|summary|decision|stats|statusopt|owners|stageopt|content|values)\b/g, (_, name) => fields[name]);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const data = new URL("../../docs/dropship/release-worklist.json", import.meta.url);
  const html = renderWorklist(JSON.parse(readFileSync(data, "utf8")));
  writeFileSync(resolve("Dropship-worklist.html"), html, "utf8");
}
