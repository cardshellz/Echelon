import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { isGuardedPath, newViolations } from "./policy.mjs";

const PAGE = "client/src/pages/orders/lines/Order.tsx";
const DIR = dirname(fileURLToPath(import.meta.url));
const rules = (after, before = null, path = PAGE) => newViolations(path, before, after).map(item => item.rule);

test("only the two owners and tests are out of scope", () => {
  for (const path of [
    "components/ui/charts/area.tsx", "design-system/theme.css", "features/__tests__/sample.ts",
    "lib/colors.test.ts", "components/link.spec.jsx",
  ]) assert.equal(isGuardedPath("client/src/" + path), false, path);
  for (const path of [
    "features/design-system/new.scss", "components/ui-copy/Input.tsx", "components/layout/AppShell.tsx",
    "lib/status.mts", "customer-account/embed.mjs", "hooks/data.cjs", "main.tsx", "App.tsx",
  ]) assert.equal(isGuardedPath("client/src/" + path), true, path);
});

test("ordinary HTML, accessible links, hidden form values and shared components", () => {
  const page = `
    // <button className="text-red-500" />
    const formatter = new Intl.NumberFormat("en", {style:"currency", currency:"USD"});
    const View = () => <main><h1>Order #123</h1>
      <a href="#abc" onClick={go}>Jump</a>
      <form><fieldset><legend>Items</legend><input name="csrf" type={"hidden"} />
      <Label>SKU</Label><Input type="file"/><Button type="submit">Save</Button></fieldset></form>
      <Table/><Progress/><svg><path stroke="currentColor" fill="url(#gradient)" /></svg>
    </main>`;
  assert.deepEqual(rules(page), []);
});

test("raw controls and alternate creation paths are flagged even across lines", () => {
  for (const code of [
    "<button\n disabled />", "<textarea/>", "<input type={kind}/>", '<input type="hidden" {...props}/>',
    "<label/>", "<select/>", "<table/>", "<dialog/>", "<a onClick={go}/>", '<span role="button"/>', '<div tabIndex={0} onClick={action}/> ',
    'React.createElement("button", {})', 'createElement("input")', 'document.createElement("select")',
    'import * as Check from "@radix-ui/react-checkbox"', '<Box as="button"/>',
  ]) assert.deepEqual(rules(code), ["raw-control"], code);
});

test("semantic styling and dynamic layout remain available", () => {
  const source = `<div
    className={cn("w-[48px] rounded-md text-primary bg-card text-[color:var(--ec-ink)]",
      selected && "hover:bg-sidebar-accent/70 dark:text-muted-foreground")}
    style={{ width: percent, height: 16, transform: position, color: "var(--ec-ink)" }}
  />`;
  assert.deepEqual(rules(source), []);
});

test("palette and arbitrary visual values, also in helpers and templates", () => {
  for (const word of [
    "dark:hover:!bg-red-500/40", "text-white!", "border-r-slate-200", "ring-offset-black",
    "from-green-400", "fill-indigo-300", "data-[active=true]:stroke-zinc-700",
    "bg-[#123456]", "text-[11px]", "rounded-[18px]", "shadow-[0_0_5px_rgb(0_0_0)]",
    "[background-color:blue]", "[--custom:#456]", "hover:ring-[oklch(50%_0.2_90)]",
  ]) {
    assert.deepEqual(rules(`const tone = cn("flex", active && "${word}")`, null, "client/src/lib/style.ts"), ["palette"], word);
  }
  assert.deepEqual(rules('const tone = `bg-${color}-500 text-blue-${level}`'), ["palette", "palette"]);
  assert.deepEqual(rules('<path fill="#ff0" />'), ["palette"]);
  assert.deepEqual(rules('<path stroke={ok ? "currentColor" : "#fcc"} />'), ["palette"]);
  assert.deepEqual(rules('const statusColor = "#123456"'), ["palette"]);
  assert.deepEqual(rules('const statusColor = "hsl(var(--primary))"'), []);
  assert.deepEqual(rules('const tone = "bg-" + "red-500"'), ["palette"]);
  assert.deepEqual(rules('const orderReference = "#123456"'), []);
  assert.deepEqual(rules('const palette = { error: "#ff0000", ok: "rgb(0 255 0)" } as const'), ["palette", "palette"]);
  assert.deepEqual(rules('const chart = [{ stroke: "#08F" }]'), ["palette"]);
  assert.deepEqual(rules('const rows = [{ href: "#abc", number: "#123456" }]'), []);
});

test("inline styles, spread props, imports and imperative styling cannot introduce local visuals", () => {
  for (const source of [
    '<div style={{ borderRadius: 9 }}/>', '<div style={local}/>', '<div style={{...props}}/>',
    '<div {...{style:{ color:"tomato" }}}/>', '<Icon css={{color:"red"}}/>', '<span sx={visuals}/>',
    'el.style.backgroundColor = "red"', 'el.setAttribute("style", custom)', 'el.style.setProperty("--any", color)',
    '<style>{rules}</style>', '<link rel="stylesheet" href={theme}/>', 'import "./x.css"',
    'import("../../../shared/theme.SCSS?inline")', 'require("./icons.styl")', 'import styled from "styled-components"', 'const theme = css`color: plum;`',
  ]) assert.ok(rules(source).length > 0, source);
});

test("HTML injection requires a reviewed shared renderer", () => {
  for (const code of [
    '<div dangerouslySetInnerHTML={{__html: markup}} />',
    'document.body.innerHTML = "<button>Try</button>"',
    'node.insertAdjacentHTML("beforeend", html)',
  ]) assert.deepEqual(rules(code), ["raw-html"]);
});

test("prior findings stay local, counted once and independent of line number", () => {
  const old = 'const Legacy = () => <button onClick={save} className="bg-blue-500">Save</button>';
  assert.deepEqual(rules("// Moved down\n" + old + "; const added=1", old), []);
  assert.deepEqual(rules(old.replace("save", "erase"), old), ["raw-control", "palette"]);
  assert.deepEqual(rules(old.replace("Legacy", "Elsewhere"), old), ["raw-control", "palette"]);
  assert.deepEqual(rules(old.replace("blue", "red"), old), ["palette"]);
  assert.deepEqual(rules(old.replace("bg-blue-500", "bg-blue-500 bg-blue-500"), old), ["palette"]);
  assert.deepEqual(rules("<Button/>", old), []);
  assert.deepEqual(rules("<button>New</button>", "<button>Old</button>"), ["raw-control"]);
  assert.deepEqual(rules('<input type="text"/>', "<input type='text'/>"), []);
  const current = newViolations(PAGE, old, old + ';\nconst More = () => <button/>');
  assert.equal(current.length, 1);
  assert.equal(current[0].line, 2);
  assert.ok(current[0].column > 1);
  assert.equal(newViolations(PAGE, old, old, "client/src/components/ui/Button.tsx").length, 2);
  assert.throws(() => rules("<Button"), /cannot parse/);
});

test("CSS additions require a shared owner, including changes to existing feature files", () => {
  const path = "client/src/index.css";
  const old = '@import "tailwindcss";\n.legacy { color: red }';
  assert.deepEqual(rules('@import "./design-system/theme.css";\n' + old, old, path), []);
  assert.deepEqual(rules(old.replace("red", "blue"), old, path), ["feature-css"]);
  assert.deepEqual(rules(old.replace("red", "red; background: red"), old, path), ["feature-css"]);
  assert.deepEqual(rules(old + '\n@import "./design-system/../new.css";', old, path), ["feature-css"]);
  assert.deepEqual(rules(old + "\n/* no style change */", old, path), []);
  assert.deepEqual(rules("", null, "client/src/components/extra.module.scss"), ["feature-css"]);
  assert.deepEqual(rules("", null, "client/src/features/new.css"), ["feature-css"]);
  assert.deepEqual(rules(".a{color:red}", null, "client/src/design-system/theme.css"), []);
});

// This repository is disposable and has no project index, refs, remotes or hooks.
function fixture(t) {
  const cwd = mkdtempSync(join(DIR, ".guard-test-"));
  t.after(() => {
    assert.equal(dirname(cwd), DIR);
    rmSync(cwd, { recursive: true, force: true });
  });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const options = { cwd, env, encoding: "utf8" };
  const git = (...args) => execFileSync("git", args, options).trim();
  const write = (name, text) => {
    mkdirSync(dirname(join(cwd, name)), { recursive: true });
    writeFileSync(join(cwd, name), text);
  };
  function snapshot() {
    git("add", "-A");
    const tree = git("write-tree");
    const identity = "Fixture <fixture@example.invalid> 1718000000 +0000";
    const input = `tree ${tree}\nauthor ${identity}\ncommitter ${identity}\n\nUI fixture\n`;
    const sha = execFileSync("git", ["hash-object", "-t", "commit", "-w", "--stdin"], { ...options, input }).trim();
    git("update-ref", "HEAD", sha);
    return sha;
  }
  git("init", "-q", "--template=");
  git("config", "core.autocrlf", "false");
  const run = (...args) => spawnSync(process.execPath, [join(DIR, "check.mjs"), ...args], options);
  return { git, run, snapshot, write };
}

test("CLI compares committed work with the supplied base and local work with HEAD", t => {
  const { git, run, snapshot, write } = fixture(t);
  const old = 'export const Card = () => <button className="text-red-600">Save</button>';
  write(PAGE, old);
  const base = snapshot();
  git("mv", PAGE, "client/src/pages/Moved.tsx");
  write("client/src/features/extra.tsx", "export const Bad = () => <select/>");
  snapshot();
  const againstBase = run("--base", base);
  assert.equal(againstBase.status, 1, againstBase.stderr);
  assert.match(againstBase.stderr, /extra\.tsx:1:\d+ \[raw-control\]/);
  assert.doesNotMatch(againstBase.stderr, /Moved/);
  const clean = run();
  assert.equal(clean.status, 0, clean.stderr);

  write("client/src/features/extra.tsx", "export const Bad = () => <><select/><input/></>");
  git("add", "client/src/features/extra.tsx");
  write("client/src/pages/Moved.tsx", old + ';\nconst status = "bg-teal-500"');
  write("client/src/pages/new space/Panel.tsx", old);
  write("client/src/pages/new space/Panel.css", "");
  const dirty = run();
  assert.equal(dirty.status, 1, dirty.stderr);
  assert.match(dirty.stderr, /extra\.tsx:1:/);
  assert.match(dirty.stderr, /Moved\.tsx:2:/);
  assert.doesNotMatch(dirty.stderr, /Moved\.tsx:1:/);
  assert.match(dirty.stderr, /new space\/Panel\.tsx:1:/);
  assert.match(dirty.stderr, /new space\/Panel\.css:1:/);
  assert.match(dirty.stdout, /5 new violations/);
});

test("CLI fails closed on absent or malformed Git evidence", t => {
  const { run, snapshot } = fixture(t);
  snapshot();
  assert.equal(run("--base", "0".repeat(40)).status, 2);
  assert.equal(run("--base", "--help").status, 2);
  assert.equal(run("--base").status, 2);
});
