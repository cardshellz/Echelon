import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { settings } from "./worker/config.mjs";

test("the checked-in Worker has no default routes, triggers or credentials", () => {
  const manifest = JSON.parse(readFileSync(new URL("./worker/wrangler.jsonc", import.meta.url), "utf8"));
  assert.equal(manifest.main, "index.mjs");
  assert.equal(manifest.workers_dev, false);
  assert.equal(manifest.preview_urls, false);
  assert.equal(manifest.route, undefined);
  assert.deepEqual(manifest.routes ?? [], []);
  assert.deepEqual(manifest.triggers, { crons: [] });
  assert.deepEqual(manifest.vars, { G06_ENABLED: "false" });
  assert.deepEqual(manifest.durable_objects.bindings, [{ name: "STATE", class_name: "Watchdog" }]);
  assert.deepEqual(manifest.migrations[0], { tag: "v1", new_sqlite_classes: ["Watchdog"] });
  assert.throws(() => settings(manifest.vars), /DISABLED/);
  assert.throws(() => settings({}), /DISABLED/);
  assert.throws(() => settings({ G06_ENABLED: true }), /DISABLED/);
  assert.throws(() => settings({ G06_ENABLED: "true" }), /INVALID_HEALTH_URL/);
});
