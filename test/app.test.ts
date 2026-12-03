import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brand, setBrand } from "../src/core/brand.js";

const onDefaultPlatform = () => { setBrand("nextx"); return brand().platform === "nextx"; };
const skip = { skip: !onDefaultPlatform() };

test("nextx app: command and all subcommands exist", skip, async () => {
  setBrand("nextx");
  const { buildProgram } = await import("../src/program.js");
  const app = buildProgram().commands.find((c) => c.name() === "app");
  assert.ok(app, "missing app command");
  const subs = app!.commands.map((c) => c.name());
  for (const n of ["init", "link", "validate", "deploy", "versions", "show", "logs"]) assert.ok(subs.includes(n), `missing app ${n}`);
});

test("starter manifest has the required app/v1 fields", skip, async () => {
  const { starterManifest } = await import("../src/commands/app.js");
  const m = starterManifest("fitness-test", "Fitness test") as Record<string, any>;
  assert.equal(m.type, "private", "private by default — safe until changed");
  assert.equal(m.pricing.model, "free");
  assert.match(m.app, /^[a-z][a-z0-9-]{2,39}$/);
  assert.match(m.version, /^\d+\.\d+\.\d+$/);
  assert.ok(m.extensions[0].fetch.startsWith("https://"));
});

test("client_id: flag > env var > .nextx-app file", skip, async () => {
  const { resolveClient } = await import("../src/commands/app.js");
  const dir = mkdtempSync(join(tmpdir(), "nx-app-"));
  writeFileSync(join(dir, ".nextx-app"), "nxa_from_link\n");
  const saved = process.env.NEXTX_APP_CLIENT_ID;
  try {
    delete process.env.NEXTX_APP_CLIENT_ID;
    assert.equal(resolveClient(undefined, dir), "nxa_from_link");
    process.env.NEXTX_APP_CLIENT_ID = "nxa_env";
    assert.equal(resolveClient(undefined, dir), "nxa_env");
    assert.equal(resolveClient("nxa_flag", dir), "nxa_flag");
  } finally {
    if (saved === undefined) delete process.env.NEXTX_APP_CLIENT_ID; else process.env.NEXTX_APP_CLIENT_ID = saved;
  }
});

test("missing client_id explains the fix without calling the server", skip, async () => {
  const { resolveClient } = await import("../src/commands/app.js");
  const dir = mkdtempSync(join(tmpdir(), "nx-app-"));
  const saved = process.env.NEXTX_APP_CLIENT_ID;
  delete process.env.NEXTX_APP_CLIENT_ID;
  try {
    assert.throws(() => resolveClient(undefined, dir), (e: any) => e.exitCode === 2 || e.code === 2 || /client_id/.test(String(e.message)));
  } finally {
    if (saved !== undefined) process.env.NEXTX_APP_CLIENT_ID = saved;
  }
});

test("broken manifest JSON is a usage error with position", skip, async () => {
  const { readManifest } = await import("../src/commands/app.js");
  const dir = mkdtempSync(join(tmpdir(), "nx-app-"));
  const f = join(dir, "nextx.app.json");
  writeFileSync(f, "{ \"app\": ");
  assert.throws(() => readManifest(f), /JSON/);
  writeFileSync(f, JSON.stringify({ app: "x-app" }));
  assert.equal((readManifest(f).manifest as any).app, "x-app");
  assert.ok(readFileSync(f, "utf8").length > 0);
});


test("app logs: format — outcome + surface + error detail", async () => {
  const { formatLogs } = await import("../src/commands/app.js");
  const out = formatLogs([
    { id: "1", workspaceId: "w", appVersion: "1.0.0", extensionId: "card:crm.contact.sidebar:1", surface: "crm.contact.sidebar",
      recordId: "c-1", outcome: "timeout", httpStatus: null, durationMs: 3025, responseBytes: 0, errorDetail: "timeout 3s", createdAt: "2026-12-03T00:25:33Z" },
  ]);
  assert.match(out, /timeout/);
  assert.match(out, /3025 ms/);
  assert.match(out, /crm\.contact\.sidebar/);
  assert.match(out, /timeout 3s/);
});

test("app check: marks red and amber items", async () => {
  const { formatChecklist } = await import("../src/commands/app.js");
  const out = formatChecklist({
    clientId: "c1", version: "1.0.0", passed: false,
    items: [
      { code: "manifest_deployed", status: "pass", detail: "1.0.0" },
      { code: "card_p95", status: "fail", detail: "2100 ms" },
      { code: "card_error_rate", status: "warn", detail: "5 calls" },
    ],
  });
  assert.match(out, /2100 ms/);
  assert.match(out, /✗/);
  assert.match(out, /!/);
});
