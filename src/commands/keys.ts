import type { Command } from "commander";
import { brand } from "../core/brand.js";
import { CliError, Exit } from "../core/errors.js";
import { tr } from "../core/i18n.js";
import { c, emit, info, isJson, json, ok, table, warn } from "../core/output.js";
import { get, patch, post, del } from "../core/http.js";
import { confirm, hasTty } from "../core/prompt.js";
import { findEndpoint, loadSpec } from "../core/spec.js";
import { requirePerson } from "../auth/session.js";

interface ApiKey {
  id: string;
  name: string;
  keyPrefix: string;
  isActive: boolean;
  expiresAt?: string | null;
  revokedAt?: string | null;
  description?: string | null;
  createdAt: string;
  scopes: string[];
  source?: string;
  allowedBranchIds?: string[] | null;
  allowedCallAgentUserIds?: string[] | null;
  maskPersonalData?: boolean;
}

interface KeyCall { at: string; method: string; path: string; status: number | string; ms?: number; flag?: string | null }

/** What will break or is too wide on one key, judged from its settings and its latest calls. */
export function keyProblems(k: ApiKey, calls: KeyCall[], scopeOf: (method: string, path: string) => string | undefined, now = Date.now()): { blocking: string[]; unused: string[] } {
  const blocking: string[] = [];
  if (k.revokedAt || !k.isActive) blocking.push(tr("khoá đã tắt", "the key is off"));
  if (!k.scopes.length) blocking.push(tr("chưa khai scope: bị từ chối từ 31/12/2026", "no scopes set: refused from 2026-12-31"));
  const days = k.expiresAt ? Math.floor((Date.parse(k.expiresAt) - now) / 86400e3) : undefined;
  if (days !== undefined && days < 30) blocking.push(days < 0 ? tr("đã hết hạn", "expired") : tr(`còn ${days} ngày là hết hạn`, `expires in ${days} days`));
  const used = new Set<string>();
  for (const x of calls) for (const s of scopeOf(x.method, x.path)?.split("|") ?? []) used.add(s);
  const denied = [...new Set(calls.filter((x) => String(x.status) === "403").map((x) => `${x.method} ${x.path.replace(/\/[0-9a-f-]{20,}|\/\d{6,}/gi, "/…")}`))];
  for (const d of denied) blocking.push(tr(`bị từ chối: ${d}`, `refused: ${d}`));
  return { blocking, unused: calls.length ? k.scopes.filter((s) => !used.has(s)) : [] };
}

/** 90d, 12h, 2w → ISO date from now. */
export function parseDuration(s: string): string {
  const m = /^(\d+)([hdwmy])$/.exec(s.trim());
  if (!m) throw new CliError(tr(`Thời hạn không hợp lệ: ${s} (vd 30d, 12h, 6m, 1y)`, `Invalid duration: ${s} (e.g. 30d, 12h, 6m, 1y)`), Exit.usage);
  const n = Number(m[1]);
  const ms = { h: 3600e3, d: 86400e3, w: 7 * 86400e3, m: 30 * 86400e3, y: 365 * 86400e3 }[m[2] as "h" | "d" | "w" | "m" | "y"];
  return new Date(Date.now() + n * ms).toISOString();
}

async function findKey(id: string): Promise<ApiKey> {
  const k = (await get<ApiKey[]>("/iam/api-keys")).find((x) => x.id === id || x.id.startsWith(id) || x.keyPrefix === id || x.name === id);
  if (!k) throw new CliError(tr("Không thấy khoá này.", "Key not found."), Exit.notFound);
  return k;
}

/** Which of the wanted scopes still need their own confirmation; an older server sends no mark, so nothing is asked. */
export function unconfirmed(wanted: string[], permissions: { code: string; apiKeySensitive?: boolean | null }[], given: string[]): { sensitive: string[]; missing: string[] } {
  const marked = new Set(permissions.filter((p) => p.apiKeySensitive).map((p) => p.code.toLowerCase()));
  const said = new Set(given.map((x) => x.toLowerCase()));
  const sensitive = wanted.filter((x) => marked.has(x.toLowerCase()));
  return { sensitive, missing: sensitive.filter((x) => !said.has(x.toLowerCase())) };
}

const codes = (s?: string): string[] => (s ?? "").split(",").map((x) => x.trim()).filter(Boolean);

/** Asks about each sensitive permission on its own; without a terminal every code must be named in --confirm-sensitive. */
async function confirmSensitive(wanted: string[], expiresAt: string, given?: string): Promise<string[] | undefined> {
  // Someone without the right to read the catalogue still gets the server's own answer.
  const catalog = await get<{ code: string; apiKeySensitive?: boolean | null }[]>("/iam/permissions").catch(() => []);
  const { sensitive, missing } = unconfirmed(wanted, Array.isArray(catalog) ? catalog : [], codes(given));
  if (!sensitive.length) return codes(given).length ? codes(given) : undefined;
  if (Date.parse(expiresAt) > Date.now() + 180.5 * 86400e3) throw new CliError(tr("Khoá có quyền nhạy cảm chỉ được đặt hạn tối đa 180 ngày.", "A key with sensitive permissions can last at most 180 days."), Exit.usage, "--expires 180d");
  if (missing.length && !hasTty()) throw new CliError(tr(`Quyền nhạy cảm cần xác nhận riêng: ${missing.join(", ")}`, `Sensitive permissions need their own confirmation: ${missing.join(", ")}`), Exit.usage, `--confirm-sensitive ${sensitive.join(",")}`);
  for (const code of missing)
    if (!(await confirm(tr(`Quyền nhạy cảm ${code}: cho khoá này dùng?`, `Sensitive permission ${code}: allow it for this key?`)))) throw new CliError(tr("Đã huỷ, chưa tạo khoá.", "Cancelled; no key was created."), Exit.interrupted);
  return sensitive;
}

const scopeExample = () => brand().examples.scopes;

export function registerKeys(program: Command): void {
  const keys = program.command("keys").description(tr("API key của workspace", "workspace API keys"));
  keys.hook("preAction", async () => void (await requirePerson()));

  keys.command("list", { isDefault: true }).description(tr("danh sách khoá", "list keys")).action(async () => {
    const list = await get<ApiKey[]>("/iam/api-keys");
    emit(list, () =>
      info(table(["ID", tr("Tên", "Name"), tr("Đầu khoá", "Prefix"), tr("Quyền", "Scopes"), tr("Hết hạn", "Expires"), ""], list.map((k) => [
        k.id.slice(0, 8), k.name, k.keyPrefix, k.scopes.length ? `${k.scopes.slice(0, 3).join(", ")}${k.scopes.length > 3 ? ` +${k.scopes.length - 3}` : ""}` : c.yellow(tr("không giới hạn", "unlimited")),
        k.expiresAt?.slice(0, 10) ?? "", k.revokedAt ? c.red(tr("đã thu hồi", "revoked")) : k.isActive ? c.green("●") : c.dim(tr("tắt", "off")),
      ]))),
    );
  });

  keys.command("create")
    .description(tr("tạo khoá mới (in khoá đúng một lần)", "create a key (printed once)"))
    .requiredOption("--name <name>")
    .requiredOption("--scopes <codes>", tr(`mã quyền, phẩy ngăn cách, vd ${scopeExample()}`, `permission codes, comma separated, e.g. ${scopeExample()}`))
    .option("--expires <dur>", tr("thời hạn: 30d, 6m, 1y", "lifetime: 30d, 6m, 1y"), "90d")
    .option("--description <text>")
    .option("--confirm-sensitive <codes>", tr("xác nhận từng quyền nhạy cảm (xoá, duyệt, lương, hoàn tiền…), phẩy ngăn cách", "confirm each sensitive permission (delete, approve, payroll, refund…), comma separated"))
    .action(async (o: { name: string; scopes: string; expires: string; description?: string; confirmSensitive?: string }) => {
      const scopes = codes(o.scopes), expiresAt = parseDuration(o.expires);
      const r = await post<Record<string, unknown>>("/iam/api-keys", {
        name: o.name,
        scopes,
        expiresAt,
        confirmedSensitiveScopes: await confirmSensitive(scopes, expiresAt, o.confirmSensitive),
        description: o.description,
        source: "integration",
      });
      const raw = String(r.rawKey ?? r.key ?? r.apiKey ?? "");
      emit(r, () => {
        ok(tr(`Đã tạo khoá "${o.name}"`, `Created key "${o.name}"`));
        info(`\n  ${c.bold(raw)}\n`);
        warn(tr("Chỉ hiện một lần. Lưu ngay vào nơi an toàn (biến secret của CI, trình quản lý mật khẩu).", "Shown only once. Store it now (CI secret, password manager)."));
        info(c.dim(`  ${brand().envPrefix}_API_KEY=${raw.slice(0, 8)}… ${brand().bin} tools list`));
      });
    });

  keys.command("revoke <id>").description(tr("thu hồi khoá (dừng ngay)", "revoke a key (stops immediately)")).action(async (id: string) => {
    const k = await findKey(id);
    if (hasTty() && !(await confirm(tr(`Thu hồi khoá "${k.name}" (${k.keyPrefix})? Mọi hệ thống đang dùng sẽ ngừng chạy.`, `Revoke "${k.name}" (${k.keyPrefix})? Anything using it stops working.`)))) return;
    await post(`/iam/api-keys/${k.id}/revoke`, {});
    ok(tr("Đã thu hồi.", "Revoked."));
  });

  keys.command("delete <id>").description(tr("xoá khoá", "delete a key")).action(async (id: string) => {
    const k = await findKey(id);
    if (hasTty() && !(await confirm(tr(`Xoá khoá "${k.name}"?`, `Delete "${k.name}"?`)))) return;
    await del(`/iam/api-keys/${k.id}`);
    ok(tr("Đã xoá.", "Deleted."));
  });

  keys.command("usage [id]").description(tr("số lượt gọi 7 ngày", "calls over 7 days")).action(async (id?: string) => {
    const u = await get<{ limitPerMinute?: number; keys?: { id: string; name?: string; days?: { date: string; count: number }[] }[] } & Record<string, unknown>>("/iam/api-keys/usage");
    const rows = (u.keys ?? []).filter((k) => !id || k.id.startsWith(id));
    emit(u, () => {
      if (!rows.length) return void info(JSON.stringify(u, null, 2));
      info(table([tr("Khoá", "Key"), ...(rows[0]?.days ?? []).map((d) => d.date.slice(5))], rows.map((k) => [k.name ?? k.id.slice(0, 8), ...(k.days ?? []).map((d) => d.count)])));
      if (u.limitPerMinute) info(c.dim(`  ${tr("Hạn mức", "Limit")}: ${u.limitPerMinute}/${tr("phút", "min")}`));
    });
  });

  keys.command("calls <id>").description(tr("50 lượt gọi gần nhất của một khoá", "last 50 calls of a key")).action(async (id: string) => {
    const k = await findKey(id);
    const calls = await get<{ at?: string; method?: string; path?: string; status?: string | number; durationMs?: number }[]>(`/iam/api-keys/${k.id}/calls`);
    emit(calls, () => info(table([tr("Lúc", "At"), "", tr("Đường", "Path"), tr("Kết quả", "Status"), "ms"], calls.map((x) => [(x.at ?? "").slice(0, 19).replace("T", " "), x.method ?? "", x.path ?? "", String(x.status ?? ""), x.durationMs ?? ""]))));
  });

  keys.command("check [id]").description(tr("khoá sắp hết hạn, sắp bị chặn, thiếu scope hoặc thừa scope", "keys about to expire or be refused, missing or unused scopes")).action(async (id?: string) => {
    const list = id ? [await findKey(id)] : (await get<ApiKey[]>("/iam/api-keys")).filter((k) => !k.revokedAt);
    const spec = await loadSpec();
    const scopeOf = (m: string, p: string) => findEndpoint(spec, m, p)?.op["x-scope"];
    const report: ({ id: string; name: string } & ReturnType<typeof keyProblems>)[] = [];
    for (const k of list) report.push({ id: k.id, name: k.name, ...keyProblems(k, await get<KeyCall[]>(`/iam/api-keys/${k.id}/calls`), scopeOf) });
    emit(report, () => {
      for (const r of report) {
        info(`${r.blocking.length ? c.red("✗") : c.green("✓")} ${c.bold(r.name)} ${c.dim(r.id.slice(0, 8))}`);
        r.blocking.forEach((x) => info(`    ${x}`));
        if (r.unused.length) info(c.dim(`    ${tr("scope không thấy dùng trong các lượt gọi gần nhất", "scopes not used by the latest calls")}: ${r.unused.join(", ")}`));
      }
    });
    if (report.some((r) => r.blocking.length)) process.exitCode = Exit.general;
  });

  keys.command("rotate <id>").description(tr("đổi khoá: tạo khoá mới cùng quyền, khoá cũ còn chạy thêm một thời gian", "replace a key: a new one with the same access, the old one keeps working for a while"))
    .option("--grace <dur>", tr("khoá cũ còn chạy bao lâu: 12h, 7d", "how long the old key keeps working: 12h, 7d"), "24h")
    .option("--expires <dur>", tr("thời hạn khoá mới", "lifetime of the new key"), "90d")
    .option("--confirm-sensitive <codes>", tr("xác nhận từng quyền nhạy cảm, phẩy ngăn cách", "confirm each sensitive permission, comma separated"))
    .action(async (id: string, o: { grace: string; expires: string; confirmSensitive?: string }) => {
      const k = await findKey(id);
      if (!k.scopes.length) throw new CliError(tr("Khoá này chưa khai scope nên không chép quyền được. Tạo khoá mới bằng keys create --scopes.", "This key has no scopes to copy. Create a new one with keys create --scopes."), Exit.usage);
      if (k.revokedAt || !k.isActive) throw new CliError(tr("Khoá này đã tắt.", "This key is off."), Exit.usage);
      const oldEnds = parseDuration(o.grace);
      if (hasTty() && !(await confirm(tr(`Tạo khoá thay "${k.name}"? Khoá cũ dừng sau ${o.grace}.`, `Replace "${k.name}"? The old key stops after ${o.grace}.`)))) return;
      const expiresAt = parseDuration(o.expires);
      const confirmedSensitiveScopes = await confirmSensitive(k.scopes, expiresAt, o.confirmSensitive);
      // Every limit of the old key is copied: a rotated key must never reach more than the one it replaces.
      const r = await post<Record<string, unknown>>("/iam/api-keys", {
        name: k.name, scopes: k.scopes, expiresAt, confirmedSensitiveScopes, description: k.description, source: k.source,
        allowedBranchIds: k.allowedBranchIds, allowedCallAgentUserIds: k.allowedCallAgentUserIds, maskPersonalData: k.maskPersonalData ?? false,
      });
      const raw = String(r.rawKey ?? r.key ?? r.apiKey ?? "");
      const show = () => emit(r, () => { info(`\n  ${c.bold(raw)}\n`); warn(tr("Chỉ hiện một lần. Lưu ngay.", "Shown only once. Store it now.")); });
      try {
        // Never extend a key that would have ended sooner.
        if (!k.expiresAt || Date.parse(k.expiresAt) > Date.parse(oldEnds)) await patch(`/iam/api-keys/${k.id}`, { expiresAt: oldEnds });
      } catch (e) {
        show();
        throw new CliError(tr(`Đã tạo khoá mới nhưng chưa đặt được hạn cho khoá cũ: ${(e as Error).message}`, `The new key exists but the old one could not be limited: ${(e as Error).message}`), Exit.general, `keys revoke ${k.id.slice(0, 8)}`);
      }
      show();
      ok(tr(`Khoá cũ ${k.keyPrefix} dừng lúc ${oldEnds.slice(0, 16).replace("T", " ")} UTC`, `Old key ${k.keyPrefix} stops at ${oldEnds.slice(0, 16).replace("T", " ")} UTC`));
    });

  const logs = program.command("logs").description(tr("nhật ký lượt gọi API", "API call logs"));
  logs.hook("preAction", async () => void (await requirePerson()));
  logs.command("tail <key>").description(tr("xem trực tiếp lượt gọi của một khoá, Ctrl+C để dừng", "follow the calls of one key, Ctrl+C to stop"))
    .option("--status <s>", tr("lọc: 200, 4xx, 5xx", "filter: 200, 4xx, 5xx"))
    .option("--once", tr("in các lượt đang có rồi thoát", "print what is there and exit"))
    .action(async (id: string, o: { status?: string; once?: boolean }) => {
      const k = await findKey(id);
      const seen = new Set<string>();
      const want = new RegExp(`^${(o.status ?? "...").toLowerCase().replace(/x/g, ".")}$`);
      for (;;) {
        const calls = (await get<(KeyCall & { traceId?: string })[]>(`/iam/api-keys/${k.id}/calls`)).filter((x) => want.test(String(x.status)));
        for (const x of [...calls].reverse()) {
          const key = x.traceId ?? `${x.at}${x.path}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const s = String(x.status);
          if (isJson()) json(x);
          else info(`${c.dim(x.at.slice(11, 19))} ${s.startsWith("2") ? c.green(s) : c.red(s)} ${x.method.padEnd(6)} ${x.path} ${c.dim(`${x.ms ?? ""}ms ${x.traceId ?? ""}`)}`);
        }
        if (o.once) return;
        await new Promise((r) => setTimeout(r, 3000));
      }
    });
}
