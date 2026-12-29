import type { Command } from "commander";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { brand } from "../core/brand.js";
import { CliError, Exit } from "../core/errors.js";
import { tr } from "../core/i18n.js";
import { c, emit, info, json, ok, table, warn } from "../core/output.js";
import { get, request } from "../core/http.js";

// `<bin> app` — build apps that plug into the product: manifest `<platform>.app.json`, immutable versions.
// The app's code runs on the developer's own server; the platform only stores the manifest and calls the app.

/** What differs per platform backend: file names, ticket verification and the starter sample. */
interface AppPlatform {
  manifest: string;
  link: string;
  issuer: string;
  jwksUrl: string;
  scopes: string[];
  surface: string;
  fetchPath: string;
  recordExpr: string;
  claimsNote: string;
}

export function appPlatform(): AppPlatform {
  return {
    manifest: "nextx.app.json",
    link: ".nextx-app",
    issuer: brand().env.prod.api,
    jwksUrl: `${brand().env.prod.api}/.well-known/nextx-app-jwks.json`,
    scopes: ["crm.contacts.view", "app_data.write"],
    surface: "crm.contact.sidebar",
    fetchPath: "/nextx/cards/contact",
    recordExpr: "payload.record?.id",
    claimsNote: "payload.ws = company, payload.record = { type, id } being viewed, payload.scopes = what the company granted.",
  };
}

/** Manifest file name of the current platform. */
export const manifestFile = (): string => appPlatform().manifest;
/** Schema is served by each brand's own developer portal (never another brand's portal). */
const schemaUrl = () => `${brand().env.prod.docs}/schema/app/v1.json`;

interface ManifestError { code: string; path: string; message: string }
interface FunctionTest { ok: boolean; output?: unknown; error?: string | null; errorDetail?: string | null; durationMs: number }
interface CheckResult { valid: boolean; errors: ManifestError[]; appKey?: string | null; version?: string | null }
interface WebhookSync { subscriptionId: string; url: string; events: string[]; created: boolean; needsVerification: boolean; signingSecret?: string | null }
interface DeployResult { appKey: string; version: string; versionId: string; scopesChanged: boolean; createdAt: string; webhook?: WebhookSync | null }
interface VersionSummary { id: string; version: string; scopes: string[]; scopesChanged: boolean; manifestSha256: string; notes?: string | null; createdAt: string; isLatest: boolean }
interface CallLog {
  id: string; workspaceId: string; appVersion: string; extensionId: string; surface: string; recordId?: string | null;
  outcome: string; httpStatus?: number | null; durationMs: number; responseBytes: number; errorDetail?: string | null; createdAt: string;
}
const OUTCOMES = ["ok", "cached", "timeout", "http_error", "invalid_response", "too_large", "circuit_open", "ticket_failed", "network_error",
  "invalid_output", "script_error", "statements_exceeded", "memory_exceeded", "recursion_exceeded"];
interface VersionList { clientId: string; appKey?: string | null; latestVersion?: string | null; versions: VersionSummary[] }

/** Reads the platform manifest file (or the given file). Invalid JSON is a usage error, not a server round-trip. */
export function readManifest(file?: string): { path: string; manifest: Record<string, unknown> } {
  const path = resolve(file ?? manifestFile());
  if (!existsSync(path)) throw new CliError(tr(`Không thấy ${path}.`, `${path} not found.`), Exit.usage, `${brand().bin} app init`);
  let manifest: Record<string, unknown>;
  try {
    manifest = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch (e) {
    throw new CliError(tr(`${path} không phải JSON hợp lệ: ${(e as Error).message}`, `${path} is not valid JSON: ${(e as Error).message}`), Exit.usage);
  }
  return { path, manifest: embedFunctionSources(manifest, dirname(path)) };
}

/**
 * App functions (sandboxed JS run inside the core): each `functions[].file` is read relative to the manifest and sent as `source`,
 * so the code travels with the immutable version. An inline `source` is kept as is.
 */
export function embedFunctionSources(manifest: Record<string, unknown>, baseDir: string): Record<string, unknown> {
  const fns = manifest["functions"];
  if (!Array.isArray(fns)) return manifest;
  const out = fns.map((f, i) => {
    if (!f || typeof f !== "object") return f;
    const fn = f as Record<string, unknown>;
    if (typeof fn["source"] === "string" || typeof fn["file"] !== "string") return fn;
    const file = resolve(baseDir, fn["file"] as string);
    if (!existsSync(file))
      throw new CliError(tr(`functions[${i}].file: không thấy ${file}.`, `functions[${i}].file: ${file} not found.`), Exit.usage);
    return { ...fn, source: readFileSync(file, "utf8") };
  });
  return { ...manifest, functions: out };
}

/** client_id: --client, then $<PREFIX>_APP_CLIENT_ID, then the link file written by `app link`. */
export function resolveClient(explicit?: string, dir = process.cwd()): string {
  const fromEnv = process.env[`${brand().envPrefix}_APP_CLIENT_ID`];
  const linkFile = join(dir, appPlatform().link);
  const fromLink = existsSync(linkFile) ? readFileSync(linkFile, "utf8").trim() : undefined;
  const id = explicit ?? fromEnv ?? fromLink;
  if (!id) throw new CliError(tr("Chưa biết app nào (client_id).", "Which app? (client_id) is not set."), Exit.usage,
    `${brand().bin} app link <client_id>   ${tr("hoặc", "or")} --client <client_id>`);
  return id;
}

export function printErrors(errors: ManifestError[]): void {
  for (const e of errors) info(`  ${c.red("✕")} ${c.bold(e.path || "/")}  ${e.message} ${c.dim(`[${e.code}]`)}`);
}

/** Starter manifest: one sidebar card, private to the developer's own company until they change `type`. */
export function starterManifest(appKey: string, name: string): Record<string, unknown> {
  return {
    $schema: schemaUrl(),
    app: appKey,
    version: "0.1.0",
    type: "private",
    pricing: { model: "free" },
    name: { vi: name, en: name },
    auth: { scopes: appPlatform().scopes },
    extensions: [
      {
        type: "card",
        surface: appPlatform().surface,
        title: { vi: name, en: name },
        fetch: `https://your-server.example.com${appPlatform().fetchPath}`,
        mobile: true,
      },
    ],
    support: { email: "dev@your-company.example.com" },
  };
}

const starterServer = () => `// Minimal ${brand().name} app server (Node 20+, no framework). Run: node server.mjs
// ${brand().name} calls "fetch" of each card with a short-lived context ticket (ES256 JWT, aud = your client_id).
// Verify it with the public JWKS before trusting workspace/record ids: npm i jose
import { createServer } from "node:http";
import { createRemoteJWKSet, jwtVerify } from "jose";

const CLIENT_ID = process.env.${brand().envPrefix}_APP_CLIENT_ID;           // your OAuth client_id
const ISSUER = process.env.${brand().envPrefix}_ISSUER ?? "${appPlatform().issuer}";
const JWKS = createRemoteJWKSet(new URL(process.env.${brand().envPrefix}_JWKS_URL ?? "${appPlatform().jwksUrl}"));

createServer(async (req, res) => {
  try {
    const ticket = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    const { payload } = await jwtVerify(ticket, JWKS, { issuer: ISSUER, audience: CLIENT_ID, algorithms: ["ES256"] });
    // ${appPlatform().claimsNote}
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      version: 1, ttl: 60,
      blocks: [
        { type: "keyValue", items: [{ label: "Record", value: ${appPlatform().recordExpr} ?? "-" }] },
        { type: "text", text: "Hello from your app 👋" },
      ],
    }));
  } catch {
    res.writeHead(401).end();
  }
}).listen(process.env.PORT ?? 8787);
`;

/** Starter templates for `app init --template`; a platform without App Bridge pages keeps the card starter only. */
export const ALL_TEMPLATES = [
  "card", "page", "composer",
] as const;
export type Template = (typeof ALL_TEMPLATES)[number];
/** Vertical templates ship only in that vertical's CLI (template → brand). */
const VERTICAL: Record<string, string> = {
};
export const templatesFor = (brandId: string): Template[] =>
  ALL_TEMPLATES.filter((t) => !VERTICAL[t] || VERTICAL[t] === brandId);

const HOST = "https://your-server.example.com";

/** Manifest for a template — every template validates against the schema as is (only URLs/support to change). */
export function templateManifest(t: Template, appKey: string, name: string): Record<string, unknown> {
  const base = starterManifest(appKey, name);
  const title = { vi: name, en: name };
  switch (t) {
    case "card":
      return base;
    case "page":
      // A full page in the app menu + an action in the ⋯ menu of a contact, both opened with App Bridge 2.
      return {
        ...base,
        auth: { scopes: ["crm.contacts.view"] },
        extensions: [
          { type: "page", surface: "nav.crm", title, url: `${HOST}/page`, mobile: true },
          { type: "action", surface: "crm.contact.more", label: title, opens: { kind: "modal", url: `${HOST}/page`, size: "md" }, mobile: true },
        ],
        embed: { origins: [HOST], bridge: 2 },
      };
    case "composer":
      // A button in the chat composer: the dialog inserts text into the message being written.
      return {
        ...base,
        auth: { scopes: ["comm.conversations.view"] },
        extensions: [
          { type: "action", surface: "chat.composer", label: title, opens: { kind: "modal", url: `${HOST}/composer`, size: "md" }, mobile: true },
        ],
        embed: { origins: [HOST], bridge: 2 },
      };
  }
}

const verifyHeader = () => `import { createServer } from "node:http";
import { createRemoteJWKSet, jwtVerify } from "jose";

const CLIENT_ID = process.env.${brand().envPrefix}_APP_CLIENT_ID;           // your OAuth client_id
const JWKS = createRemoteJWKSet(new URL(process.env.${brand().envPrefix}_JWKS_URL ?? "${appPlatform().jwksUrl}"));
// Context ticket: ES256, 60 s, aud = your client_id. ${appPlatform().claimsNote}
const verify = async (raw) => (await jwtVerify(String(raw ?? "").replace(/^Bearer /, ""), JWKS, { audience: CLIENT_ID, algorithms: ["ES256"] })).payload;
const json = (res, code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
`;

/** Page served inside the product: loads App Bridge, asks for the session ticket, then calls your API with it. */
const bridgePage = (body: string, script: string) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<script src="https://cdn.jsdelivr.net/npm/@nextxai/app-bridge@2/dist/app-bridge.min.js"></script>
<script src="https://cdn.jsdelivr.net/npm/@nextxai/app-bridge@2/dist/app-ui.min.js"></script></head>
<body class="nx-ui">${body}<script>
NextX.createApp().then(async (app) => {
  NextXUI.mountUi({ app });
  const ctx = await app.context();
${script}
}).catch(() => { document.body.textContent = "Open this page from inside the product."; });
</script></body></html>`;

/** Server for a template (Node 20+, no framework; npm i jose). */
export function templateServer(t: Template): string {
  if (t === "card") return starterServer();
  const head = `// ${brand().name} app — template "${t}". Run: node server.mjs\n` + verifyHeader();
  const page = t === "page"
    ? bridgePage(`<nx-card><h3 id="t">Loading…</h3><nx-stat id="s" label="Record" value="-"></nx-stat></nx-card>`,
        `  document.getElementById("t").textContent = "Hello " + (ctx.user?.name ?? "");
  document.getElementById("s").setAttribute("value", ctx.record?.id ?? "-");
  // Your API: Authorization: Bearer <session ticket>, refreshed by the bridge.
  const r = await app.fetch("/api/hello");
  app.toast.show((await r.json()).message, { tone: "success" });`)
    : bridgePage(`<nx-card><label>Message</label><input id="m" value="Payment link: https://pay.example.com/123"><button id="ins">Insert into composer</button></nx-card>`,
        `  document.getElementById("ins").onclick = () => app.insertText(document.getElementById("m").value);`);
  return head + `
const PAGE = ${JSON.stringify(page)};

createServer(async (req, res) => {
  if (req.method === "GET" && (req.url ?? "").startsWith("/${t === "page" ? "page" : "composer"}")) {
    // nx_bridge=2: the URL carries no token — the page gets one through App Bridge (getSessionToken).
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    return res.end(PAGE);
  }
  if (req.url === "/api/hello") {
    try { const p = await verify(req.headers.authorization); return json(res, 200, { message: "Ticket OK for workspace " + p.ws }); }
    catch { return json(res, 401, { error: "invalid_ticket" }); }
  }
  json(res, 404, { error: "not_found" });
}).listen(process.env.PORT ?? 8787);
`;
}

export function registerApp(program: Command): void {
  const app = program.command("app").alias("apps")
    .description(tr(`viết app cắm vào ${brand().name}: manifest, kiểm, deploy phiên bản`, `build apps that plug into ${brand().name}: manifest, validate, deploy versions`));

  app.command("init [dir]")
    .description(tr(`tạo ${manifestFile()} + server mẫu`, `create ${manifestFile()} + a starter server`))
    .option("--key <app_key>", tr("mã app (chữ thường, gạch nối)", "app key (lowercase, dashes)"))
    .option("--name <name>", tr("tên hiển thị", "display name"))
    .option("--force", tr("ghi đè nếu đã có", "overwrite existing files"))
    .option("--template <name>", tr(`mẫu: ${templatesFor(brand().id).join(" · ")} (mặc định card)`, `template: ${templatesFor(brand().id).join(" · ")} (default card)`), "card")
    .action((dir: string | undefined, o: { key?: string; name?: string; force?: boolean; template?: string }) => {
      const t = (o.template ?? "card") as Template;
      const allowed = templatesFor(brand().id);
      if (!allowed.includes(t))
        throw new CliError(tr(`Mẫu "${o.template}" không có. Chọn: ${allowed.join(", ")}.`, `Unknown template "${o.template}". Pick: ${allowed.join(", ")}.`), Exit.usage, "--template page");
      if (t !== "card" && appPlatform().manifest !== "nextx.app.json")
        throw new CliError(tr("Mẫu này chưa dùng được ở đây, hãy dùng mẫu card.", "This template is not available here; use the card template."), Exit.usage, "--template card");
      const root = resolve(dir ?? ".");
      const key = (o.key ?? root.split(/[\\/]/).pop() ?? "my-app").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
      if (!/^[a-z][a-z0-9-]{2,39}$/.test(key))
        throw new CliError(tr(`Mã app "${key}" không hợp lệ (3–40 ký tự, bắt đầu bằng chữ).`, `App key "${key}" is invalid (3–40 chars, starts with a letter).`), Exit.usage, "--key my-app");
      const manifestPath = join(root, manifestFile());
      if (existsSync(manifestPath) && !o.force)
        throw new CliError(tr(`${manifestPath} đã có.`, `${manifestPath} already exists.`), Exit.usage, "--force");
      mkdirSync(dirname(manifestPath), { recursive: true });
      writeFileSync(manifestPath, JSON.stringify(templateManifest(t, key, o.name ?? key), null, 2) + "\n");
      const server = join(root, "server.mjs");
      if (!existsSync(server) || o.force) writeFileSync(server, templateServer(t));
      ok(tr(`Đã tạo ${manifestFile()} và server.mjs trong ${root}`, `Created ${manifestFile()} and server.mjs in ${root}`));
      info(c.dim(tr("Tiếp theo:", "Next:")));
      info(`  1. ${brand().bin} app link <client_id>   ${c.dim(tr("(app tạo ở developers portal)", "(app created on the developers portal)"))}`);
      info(`  2. ${tr("sửa", "edit")} fetch URL → ${brand().bin} app validate`);
      info(`  3. ${brand().bin} app deploy`);
    });

  app.command("link <client_id>")
    .description(tr(`gắn thư mục này với một app (ghi ${appPlatform().link})`, `link this folder to an app (writes ${appPlatform().link})`))
    .action((clientId: string) => {
      writeFileSync(join(process.cwd(), appPlatform().link), clientId.trim() + "\n");
      ok(tr(`Đã gắn với ${clientId}.`, `Linked to ${clientId}.`));
    });

  app.command("validate [file]")
    .description(tr("kiểm manifest (không lưu)", "check the manifest (nothing is saved)"))
    .option("--client <client_id>")
    .action(async (file: string | undefined, o: { client?: string }) => {
      const { manifest } = readManifest(file);
      let clientId: string | undefined;
      try { clientId = resolveClient(o.client); } catch { clientId = undefined; }
      const r = await request<CheckResult>("POST", "/apps/developer/manifests/validate", { body: { manifest, clientId }, verbatim: true }).then((x) => x.data);
      emit(r, () => {
        if (r.valid) ok(tr(`Bản khai hợp lệ${r.appKey ? ` — ${r.appKey}@${r.version}` : ""}.`, `Manifest is valid${r.appKey ? ` — ${r.appKey}@${r.version}` : ""}.`));
        else { warn(tr(`Bản khai có ${r.errors.length} lỗi:`, `Manifest has ${r.errors.length} error(s):`)); printErrors(r.errors); }
        if (!clientId) info(c.dim(tr("(chưa gắn app — bỏ qua phần kiểm cần app: scopes, loại app)", "(no app linked — skipped app-specific checks: scopes, app type)")));
      });
      if (!r.valid) process.exitCode = Exit.usage;
    });

  app.command("deploy [file]")
    .description(tr("deploy một phiên bản BẤT BIẾN của manifest", "deploy an IMMUTABLE version of the manifest"))
    .option("--client <client_id>")
    .option("--notes <text>", tr("ghi chú phiên bản", "version notes"))
    .option("--dry-run", tr("chỉ kiểm, không lưu", "validate only, save nothing"))
    .action(async (file: string | undefined, o: { client?: string; notes?: string; dryRun?: boolean }) => {
      const { manifest } = readManifest(file);
      const clientId = resolveClient(o.client);
      if (o.dryRun) {
        const r = await request<CheckResult>("POST", "/apps/developer/manifests/validate", { body: { manifest, clientId }, verbatim: true }).then((x) => x.data);
        emit(r, () => r.valid ? ok(tr("Chạy thử: hợp lệ, chưa lưu gì.", "Dry run: valid, nothing saved.")) : (warn(tr("Chạy thử: có lỗi.", "Dry run: errors.")), printErrors(r.errors)));
        if (!r.valid) process.exitCode = Exit.usage;
        return;
      }
      const res = await request<DeployResult & { manifestErrors?: ManifestError[] }>("POST",
        `/apps/developer/apps/${encodeURIComponent(clientId)}/versions`,
        { body: { manifest, notes: o.notes }, verbatim: true, allow: [422] });
      if (res.status === 422) {
        const errors = res.data.manifestErrors ?? [];
        emit({ valid: false, errors }, () => { warn(tr(`Không deploy được — ${errors.length} lỗi:`, `Not deployed — ${errors.length} error(s):`)); printErrors(errors); });
        process.exitCode = Exit.usage;
        return;
      }
      const r = res.data;
      emit(r, () => {
        ok(tr(`Đã deploy ${r.appKey}@${r.version}.`, `Deployed ${r.appKey}@${r.version}.`));
        if (r.scopesChanged) warn(tr("Bản này xin THÊM quyền — công ty đã cài phải duyệt lại; chưa duyệt thì vẫn chạy bản cũ.",
          "This version requests MORE scopes — installed companies must re-approve; until then they keep the previous version."));
        if (r.webhook) {
          info(`  Webhook: ${r.webhook.url} ${c.dim(`(${r.webhook.events.length} ${tr("sự kiện", "events")})`)}`);
          if (r.webhook.signingSecret) info(`  ${tr("Khoá ký", "Signing secret")}: ${c.bold(r.webhook.signingSecret)} ${c.dim(tr("(chỉ hiện một lần)", "(shown once)"))}`);
          if (r.webhook.needsVerification) info(c.dim(tr("  URL webhook cần xác minh trên developers portal.", "  Verify the webhook URL on the developers portal.")));
        }
      });
    });

  app.command("dev")
    .description(tr("chạy app ở máy: mở Cloudflare Tunnel + dev session trong công ty thử", "run the app locally: tunnel + dev session in your test company"))
    .option("--client <client_id>")
    .option("--port <n>", tr("cổng app đang chạy ở máy", "local port your app listens on"), "3000")
    .option("--url <https_url>", tr("URL công khai có sẵn (bỏ qua Cloudflare Tunnel)", "existing public https URL (skips the tunnel)"))
    .action(async (o: { client?: string; port: string; url?: string }) => {
      const clientId = resolveClient(o.client);
      const port = Number.parseInt(o.port, 10);
      if (!o.url && !(port > 0 && port < 65536)) throw new CliError(tr("--port không hợp lệ.", "Invalid --port."), Exit.usage);
      let tunnel: ChildProcess | undefined;
      const url = o.url ? o.url.replace(/\/+$/, "") : await openTunnel(port, (p) => { tunnel = p; });
      const path = `/apps/developer/apps/${encodeURIComponent(clientId)}/dev-session`;
      const open = () => request<{ expiresAt: string }>("PUT", path, { body: { baseUrl: url }, verbatim: true }).then((x) => x.data);
      try {
        await open();
      } catch (e) {
        tunnel?.kill();
        throw e;
      }
      ok(tr(`Dev session đang mở: ${url}`, `Dev session is live: ${url}`));
      info(tr(`  Thẻ, nút và hành động của app trong CÔNG TY THỬ đang đăng nhập gọi tới URL này (giữ nguyên đường dẫn trong ${manifestFile()}).`,
        `  Cards, buttons and actions of the app in the TEST company you are signed in to now call this URL (paths from ${manifestFile()} are kept).`));
      info(c.dim(tr("  Ctrl+C để đóng session. Công ty thật không bị ảnh hưởng.", "  Ctrl+C to close the session. Real companies are never affected.")));
      // The server expires a session after 15 minutes without a heartbeat.
      const beat = setInterval(() => { open().catch((e) => warn((e as Error).message)); }, 5 * 60 * 1000);
      const stop = async () => {
        clearInterval(beat);
        await request("DELETE", path).catch(() => undefined);
        tunnel?.kill();
        info(tr("Đã đóng dev session.", "Dev session closed."));
        process.exit(0);
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      await new Promise(() => undefined);
    });

  app.command("versions")
    .description(tr("các phiên bản đã deploy", "deployed versions"))
    .option("--client <client_id>")
    .option("--limit <n>", "", "20")
    .action(async (o: { client?: string; limit: string }) => {
      const clientId = resolveClient(o.client);
      const r = await get<VersionList>(`/apps/developer/apps/${encodeURIComponent(clientId)}/versions`, { query: { take: Number(o.limit) || 20 }, verbatim: true });
      emit(r, () => {
        if (!r.versions.length) { info(tr("Chưa có phiên bản nào.", "No versions yet.")); return; }
        info(table([tr("Bản", "Version"), tr("Ngày", "Date"), tr("Quyền", "Scopes"), tr("Ghi chú", "Notes")],
          r.versions.map((v) => [v.isLatest ? c.green(`${v.version} ●`) : v.version, v.createdAt.slice(0, 16).replace("T", " "),
            `${v.scopes.length}${v.scopesChanged ? c.yellow(" +") : ""}`, v.notes ?? ""])));
      });
    });

  app.command("show [version]")
    .description(tr("xem manifest của một phiên bản (mặc định: mới nhất)", "show the manifest of a version (default: latest)"))
    .option("--client <client_id>")
    .action(async (version: string | undefined, o: { client?: string }) => {
      const clientId = resolveClient(o.client);
      const r = await get<{ summary: VersionSummary; manifest: unknown }>(
        `/apps/developer/apps/${encodeURIComponent(clientId)}/versions/${encodeURIComponent(version ?? "latest")}`, { verbatim: true });
      emit(r, () => json(r.manifest));
    });

  app.command("logs")
    .description(tr("nhật ký lượt gọi app (thẻ, nút) — mọi công ty đã cài", "calls made to your app (cards, buttons) across installs"))
    .option("--client <client_id>")
    .option("--outcome <outcome>", OUTCOMES.join("|"))
    .option("--errors", tr("chỉ lượt lỗi", "failed calls only"))
    .option("--limit <n>", "", "50")
    .option("-f, --follow", tr("theo dõi liên tục (3 giây/lần)", "keep polling every 3 seconds"))
    .action(async (o: { client?: string; outcome?: string; errors?: boolean; limit: string; follow?: boolean }) => {
      const clientId = resolveClient(o.client);
      if (o.outcome && !OUTCOMES.includes(o.outcome))
        throw new CliError(tr(`outcome phải là: ${OUTCOMES.join(", ")}`, `outcome must be one of: ${OUTCOMES.join(", ")}`), Exit.usage);
      const path = `/apps/developer/apps/${encodeURIComponent(clientId)}/logs`;
      const fetchLogs = () => get<CallLog[]>(path, { query: { outcome: o.outcome, take: Math.min(Number(o.limit) || 50, 200) }, verbatim: true });
      const keep = (l: CallLog) => !o.errors || !["ok", "cached"].includes(l.outcome);

      const first = (await fetchLogs()).filter(keep);
      if (!o.follow) {
        emit(first, () => {
          if (!first.length) { info(tr("Chưa có lượt gọi nào.", "No calls yet.")); return; }
          info(formatLogs(first));
        });
        return;
      }
      const seen = new Set(first.map((l) => l.id));
      if (first.length) info(formatLogs(first));
      info(c.dim(tr("Đang theo dõi… Ctrl+C để dừng.", "Following… Ctrl+C to stop.")));
      for (;;) {
        await new Promise((r) => setTimeout(r, 3000));
        const fresh = (await fetchLogs()).filter((l) => !seen.has(l.id) && keep(l));
        fresh.forEach((l) => seen.add(l.id));
        if (fresh.length) info(formatLogs(fresh, false));
      }
    });
  registerAppCheckCommands(app);
}


interface ChecklistItem { code: string; status: "pass" | "fail" | "warn"; detail: string | null }
interface Checklist { clientId: string; version: string | null; passed: boolean; items: ChecklistItem[] }
interface CardPreview { extensionId: string; surface: string; status: string; outcome: string; durationMs: number; responseBytes: number; blocks: unknown; error: string | null }

const CHECK_LABELS: Record<string, [string, string]> = {
  manifest_deployed: ["Bản khai đã deploy", "Manifest deployed"],
  support_email: ["Email hỗ trợ", "Support email"],
  privacy_policy: ["Chính sách riêng tư (HTTPS)", "Privacy policy (HTTPS)"],
  embed_origins_https: ["iframe chỉ từ HTTPS công khai", "iframe origins are public HTTPS"],
  data_erasure_handler: ["Nhận yêu cầu xoá dữ liệu (webhook)", "Handles data erasure (webhook)"],
  card_p95: ["Thẻ P95 < 1,5 giây (7 ngày)", "Card P95 < 1.5s (7 days)"],
  card_error_rate: ["Lỗi thẻ < 2% (7 ngày)", "Card error rate < 2% (7 days)"],
};

/** Automated publish checklist — run before asking to publish to the marketplace; exits 1 while any item is red. */
export function registerAppCheckCommands(app: Command): void {
  app.command("check")
    .description(tr("bảng kiểm tự động trước khi công bố lên chợ", "automated checklist before publishing to the marketplace"))
    .option("--client <client_id>")
    .action(async (o: { client?: string }) => {
      const clientId = resolveClient(o.client);
      const r = await get<Checklist>(`/apps/developer/apps/${encodeURIComponent(clientId)}/checklist`, { verbatim: true });
      emit(r, () => info(formatChecklist(r)));
      if (!r.passed) process.exitCode = 1;
    });

  const fn = app.command("function").alias("functions")
    .description(tr("hàm của app chạy trong hộp cát của lõi (chia lead, điều chỉnh giá, chấm điểm)",
      "app functions run in the core's sandbox (lead assignment, price adjustment, lead scoring)"));

  fn.command("test <key>")
    .description(tr("chạy một hàm trong manifest bằng đúng bộ chạy + giới hạn của máy chủ (không lưu gì)",
      "run one function of the manifest with the server's exact runtime and limits (nothing is saved)"))
    .option("--input <file>", tr("tệp JSON đầu vào", "input JSON file"))
    .option("-d, --data <json>", tr("đầu vào JSON trực tiếp", "inline input JSON"))
    .option("--manifest <file>", tr(`manifest (mặc định ${manifestFile()})`, `manifest (default ${manifestFile()})`))
    .action(async (key: string, o: { input?: string; data?: string; manifest?: string }) => {
      const { manifest } = readManifest(o.manifest);
      const raw = o.data ?? (o.input ? readFileSync(resolve(o.input), "utf8") : undefined);
      if (raw === undefined)
        throw new CliError(tr("Thiếu đầu vào.", "No input."), Exit.usage, `${brand().bin} app function test ${key} --input samples/input.json`);
      let input: unknown;
      try { input = JSON.parse(raw); } catch (e) {
        throw new CliError(tr(`Đầu vào không phải JSON: ${(e as Error).message}`, `Input is not JSON: ${(e as Error).message}`), Exit.usage);
      }
      const r = await request<FunctionTest>("POST", "/apps/developer/functions/test",
        { body: { manifest, function: key, input }, verbatim: true }).then((x) => x.data);
      emit(r, () => {
        const head = `${key} · ${r.durationMs.toFixed(2)} ms`;
        if (r.ok) { ok(head); json(r.output); }
        else { warn(`${head} · ${r.error}`); if (r.errorDetail) info(c.dim(r.errorDetail)); if (r.output !== undefined && r.output !== null) json(r.output); }
      });
      if (!r.ok) process.exitCode = 1;
    });

  app.command("preview <extension_id>")
    .description(tr("xem thử một thẻ của bản mới nhất (không đệm) — app phải cài ở công ty của bạn",
      "preview one card of the latest version (no cache) — the app must be installed in your workspace"))
    .option("--client <client_id>")
    .option("--record <id>", tr("mã hồ sơ cho thẻ gắn hồ sơ", "record id for record cards"))
    .action(async (extensionId: string, o: { client?: string; record?: string }) => {
      const clientId = resolveClient(o.client);
      const r = await request<CardPreview>("POST", `/apps/developer/apps/${encodeURIComponent(clientId)}/preview`,
        { body: { extensionId, recordId: o.record ?? null }, verbatim: true }).then((x) => x.data);
      emit(r, () => {
        const head = `${r.extensionId} · ${r.surface} · ${r.durationMs} ms · ${r.responseBytes} B`;
        if (r.status === "ok") { ok(head); json(r.blocks); }
        else { warn(`${head} · ${r.outcome}`); if (r.error) info(c.dim(r.error)); }
      });
      if (r.status !== "ok") process.exitCode = 1;
    });
}

export function formatChecklist(r: Checklist): string {
  const mark = (s: string) => (s === "pass" ? c.green("✓") : s === "warn" ? c.yellow("!") : c.red("✗"));
  const rows = r.items.map((i) => [mark(i.status), tr(...(CHECK_LABELS[i.code] ?? [i.code, i.code])), i.detail ? c.dim(i.detail) : ""]);
  const tail = r.passed ? c.green(tr("Đạt — sẵn sàng xin công bố.", "Passed — ready to publish.")) : c.red(tr("Chưa đạt — sửa các mục ✗.", "Not passed — fix the ✗ items."));
  return `${table(["", tr("Mục", "Check"), tr("Chi tiết", "Detail")], rows)}\n${tail}`;
}

/** Listing shows newest first; follow mode prints in chronological order. */
export function formatLogs(logs: CallLog[], header = true): string {
  const rows = [...logs].reverse().map((l) => [
    l.createdAt.slice(0, 19).replace("T", " "),
    ["ok", "cached"].includes(l.outcome) ? c.green(l.outcome) : l.outcome === "timeout" ? c.yellow(l.outcome) : c.red(l.outcome),
    `${l.durationMs} ms`,
    l.surface + (l.recordId ? c.dim(` #${l.recordId}`) : ""),
    l.appVersion,
    l.errorDetail ? c.dim(l.errorDetail.slice(0, 80)) : "",
  ]);
  return header
    ? table([tr("Lúc", "At"), tr("Kết quả", "Outcome"), tr("Thời gian", "Time"), tr("Chỗ cắm", "Surface"), tr("Bản", "Version"), tr("Chi tiết", "Detail")], rows)
    : rows.map((r) => r.join("  ")).join("\n");
}

/** Starts a Cloudflare quick tunnel (no account needed) and resolves its public https URL. */
function openTunnel(port: number, onChild: (p: ChildProcess) => void): Promise<string> {
  return new Promise((resolveUrl, reject) => {
    const child = spawn("cloudflared", ["tunnel", "--no-autoupdate", "--url", `http://localhost:${port}`], { stdio: ["ignore", "pipe", "pipe"] });
    onChild(child);
    const timer = setTimeout(() => { child.kill(); reject(new CliError(tr("Cloudflare Tunnel không lên sau 30 giây.", "The tunnel did not come up within 30 seconds."), Exit.network)); }, 30_000);
    const scan = (buf: Buffer) => {
      const m = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(buf.toString());
      if (m) { clearTimeout(timer); resolveUrl(m[0]); }
    };
    child.stdout?.on("data", scan);
    child.stderr?.on("data", scan);
    child.on("error", (e: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(e.code === "ENOENT"
        ? new CliError(tr("Chưa cài cloudflared (dùng để mở Cloudflare Tunnel).", "cloudflared is not installed (used for the tunnel)."), Exit.usage,
          "macOS: brew install cloudflared · Windows: winget install Cloudflare.cloudflared · " + tr("hoặc dùng --url <https_url>", "or pass --url <https_url>"))
        : e);
    });
  });
}

