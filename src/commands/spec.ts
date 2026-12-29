// Commands built on the public API document: look up an endpoint, make a sample body, check a body before sending,
// short commands per module, compare two versions, search the docs.
import type { Command } from "commander";
import { readFileSync } from "node:fs";
import { brand } from "../core/brand.js";
import { context } from "../core/context.js";
import { CliError, Exit } from "../core/errors.js";
import { tr } from "../core/i18n.js";
import { get, request } from "../core/http.js";
import { c, emit, info, json, ok, table, warn } from "../core/output.js";
import { confirm, hasTty } from "../core/prompt.js";
import { bodySchema, check, describe, diffSpecs, endpoints, fields, findEndpoint, loadSpec, matchShort, resolve, rulesOf, sample, shortCommand, shortPath, summary, typesOf, type Endpoint, type Spec } from "../core/spec.js";
import { parseArgs } from "./tools.js";
import { runRoot } from "./ai.js";

export const readJsonFile = (file: string): unknown => {
  try { return JSON.parse(readFileSync(file === "-" ? 0 : file, "utf8")); } catch (e) { throw new CliError(tr(`Không đọc được JSON từ ${file}: ${(e as Error).message}`, `Cannot read JSON from ${file}: ${(e as Error).message}`), Exit.usage); }
};

function need(spec: Spec, method: string, path: string): Endpoint {
  const e = findEndpoint(spec, method, path);
  if (e) return e;
  const near = endpoints(spec).filter((x) => shortPath(x.path).startsWith(shortPath(path).split("/").slice(0, 2).join("/"))).slice(0, 8);
  throw new CliError(tr(`Không có API ${method.toUpperCase()} ${path}`, `No such endpoint: ${method.toUpperCase()} ${path}`), Exit.notFound,
    near.length ? near.map((x) => `${x.method} /${shortPath(x.path)}`).join("\n  ") : `${brand().bin} api ls`);
}

function needBody(spec: Spec, e: Endpoint) {
  const s = bodySchema(spec, e.op);
  if (!s) throw new CliError(tr(`${e.method} /${shortPath(e.path)} không nhận dữ liệu trong body.`, `${e.method} /${shortPath(e.path)} takes no body.`), Exit.usage);
  return s;
}

function printDetail(spec: Spec, e: Endpoint): void {
  info(`${c.bold(e.method)} ${c.cyan(`/${shortPath(e.path)}`)}`);
  info(summary(e.op));
  info(c.dim(`${tr("Quyền", "Scope")}: ${e.op["x-scope"] ?? "?"}   ${tr("Lệnh ngắn", "Short form")}: ${brand().bin} ${shortCommand(e)}`));
  const params = (e.op.parameters ?? []).filter((p) => p.in === "path" || p.in === "query");
  if (params.length) {
    info(`\n${c.bold(tr("Tham số", "Parameters"))}`);
    for (const p of params) {
      const s = resolve(spec, p.schema);
      info(`  ${p.required ? c.red("*") : " "} ${c.cyan(p.name)} ${c.dim(`${p.in} ${typesOf(s)[0] ?? ""}${rulesOf(s) ? ` · ${rulesOf(s)}` : ""}`)}  ${describe(p)}`);
    }
  }
  const body = bodySchema(spec, e.op);
  if (body) {
    info(`\n${c.bold("Body")} ${c.dim(tr("(* = bắt buộc)", "(* = required)"))}`);
    for (const f of fields(spec, body)) info(`  ${f.required ? c.red("*") : " "} ${c.cyan(f.name)} ${c.dim(`${f.type}${f.rules ? ` · ${f.rules}` : ""}`)}  ${f.desc}`);
    info(`\n${c.bold(tr("Ví dụ", "Example"))}\n${JSON.stringify(sample(spec, body), null, 2)}`);
  }
  const codes = Object.entries(e.op.responses ?? {});
  if (codes.length) info(`\n${c.bold(tr("Kết quả", "Responses"))}\n${codes.map(([k, r]) => `  ${k.startsWith("2") ? c.green(k) : c.yellow(k)} ${r.description ?? ""}`).join("\n")}`);
}

export function registerSpec(api: Command, program: Command): void {
  api.command("ls [module]").alias("list")
    .description(tr("liệt kê API đang mở, kèm scope", "list the open endpoints with their scope"))
    .option("--search <text>", tr("lọc theo chữ", "filter by text"))
    .option("--writes", tr("chỉ API ghi", "write endpoints only"))
    .action(async (module: string | undefined, o: { search?: string; writes?: boolean }) => {
      const spec = await loadSpec();
      const all = endpoints(spec);
      if (!module && !o.search && !o.writes) {
        const count = new Map<string, number>();
        for (const e of all) count.set(e.module, (count.get(e.module) ?? 0) + 1);
        const rows = [...count].sort((a, b) => b[1] - a[1]);
        return emit(Object.fromEntries(rows), () => info(`${table([tr("Phân hệ", "Module"), "API"], rows, ["l", "r"])}\n${c.dim(`${all.length} API · ${brand().bin} api ls <module>`)}`));
      }
      const q = o.search?.toLowerCase();
      const list = all.filter((e) => (!module || e.module === module) && (!o.writes || e.method !== "GET") && (!q || `${e.path} ${e.op.summary} ${e.op["x-summary-en"]}`.toLowerCase().includes(q)));
      if (!list.length) throw new CliError(tr("Không có API nào khớp.", "No endpoint matches."), Exit.notFound, `${brand().bin} api ls`);
      emit(list.map((e) => ({ method: e.method, path: e.path, scope: e.op["x-scope"], summary: summary(e.op) })), () => {
        for (const e of list) info(`${e.method.padEnd(6)} ${c.cyan(`/${shortPath(e.path)}`)}  ${c.dim(e.op["x-scope"] ?? "")}\n       ${summary(e.op)}`);
        info(c.dim(`\n${list.length} API`));
      });
    });

  api.command("describe <method> <path>")
    .description(tr("trường bắt buộc, kiểu, ví dụ và scope của một API", "required fields, types, example and scope of one endpoint"))
    .action(async (method: string, path: string) => {
      const spec = await loadSpec();
      const e = need(spec, method, path);
      const body = bodySchema(spec, e.op);
      emit({ method: e.method, path: e.path, scope: e.op["x-scope"], summary: summary(e.op), parameters: e.op.parameters, body: body && fields(spec, body), example: body && sample(spec, body) }, () => printDetail(spec, e));
    });

  api.command("sample <method> <path>")
    .description(tr("in JSON mẫu để sửa rồi gửi", "print a sample JSON body to edit and send"))
    .option("--all", tr("cả trường không bắt buộc", "optional fields too"))
    .action(async (method: string, path: string, o: { all?: boolean }) => {
      const spec = await loadSpec();
      process.stdout.write(`${JSON.stringify(sample(spec, needBody(spec, need(spec, method, path)), o.all), null, 2)}\n`);
    });

  api.command("check <method> <path>")
    .description(tr("kiểm dữ liệu trên máy trước khi gửi (không gọi máy chủ)", "check a body locally before sending (no server call)"))
    .requiredOption("--input <file>", tr("tệp JSON (- = stdin)", "JSON file (- = stdin)"))
    .action(async (method: string, path: string, o: { input: string }) => {
      const spec = await loadSpec();
      const problems = check(spec, needBody(spec, need(spec, method, path)), readJsonFile(o.input));
      emit({ ok: !problems.length, problems }, () => (problems.length ? problems.forEach((p) => info(`${c.red("✗")} ${p}`)) : ok(tr("Đúng cấu trúc trong tài liệu.", "Matches the documented structure."))));
      if (problems.length) process.exitCode = Exit.general;
    });

  api.command("diff <old> [new]")
    .description(tr("so hai bản OpenAPI: chỗ phải sửa mã và API mới (bỏ trống bản mới = bản đang chạy)", "compare two OpenAPI files: what breaks and what is new (no second file = the live one)"))
    .action(async (oldFile: string, newFile?: string) => {
      const d = diffSpecs(readJsonFile(oldFile) as Spec, newFile ? (readJsonFile(newFile) as Spec) : await loadSpec({ fresh: true }));
      emit(d, () => {
        info(c.bold(tr(`Phải xem lại mã: ${d.breaking.length}`, `Needs a code change: ${d.breaking.length}`)));
        d.breaking.forEach((x) => info(`  ${c.red("-")} ${x}`));
        info(c.bold(tr(`API mới: ${d.added.length}`, `New endpoints: ${d.added.length}`)));
        d.added.forEach((x) => info(`  ${c.green("+")} ${x}`));
      });
      if (d.breaking.length) process.exitCode = Exit.general;
    });

  registerShort(program);
}

/** Modules reachable as `<bin> <module> <object> <verb>`; hidden from help because `api ls` lists what is really open. */
const SHORT = ["crm", "sales", "comm", "call", "office", "hrm", "marketing", "contract", "einvoice", "finance", "payment", "dms", "objects", "mrp", "iam", "venue", "learn", "sport", "golf", "gym"];
const shortModules = (): string[] => {
  return SHORT;
};

const camel = (s: string) => s.replace(/-([a-z])/g, (_, x: string) => x.toUpperCase());

/** `--page-size 20 --mine -f a=b` → { pageSize: 20, mine: true, a: "b" }. */
export function looseFlags(args: string[]): { words: string[]; values: Record<string, unknown>; input?: string } {
  const words: string[] = [], typed: string[] = [], raw: string[] = [];
  let input: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const next = () => { const v = args[++i]; if (v === undefined) throw new CliError(tr(`${a} thiếu giá trị`, `${a} needs a value`), Exit.usage); return v; };
    if (a === "-f" || a === "--raw-field") raw.push(next());
    else if (a === "-F" || a === "--field") typed.push(next());
    else if (a === "--input") input = next();
    else if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 0) typed.push(`${camel(a.slice(2, eq))}=${a.slice(eq + 1)}`);
      else if (args[i + 1] === undefined || /^-(-|[fF]$)/.test(args[i + 1]!)) typed.push(`${camel(a.slice(2))}=true`);
      else typed.push(`${camel(a.slice(2))}=${next()}`);
    } else words.push(a);
  }
  return { words, values: parseArgs({ raw, arg: typed }), input };
}

export const looksLikeCommand = (args: string[]): boolean => args.some((a) => /^-[a-zA-Z-]/.test(a)) || /^(list|get|create|update|delete)$/.test(args.at(-1) ?? "");

/** Sends one endpoint with the given values; used by the short commands. */
async function call(spec: Spec, e: Endpoint, path: string, values: Record<string, unknown>, input?: string): Promise<unknown> {
  // Query names are matched without case so `--page-size` works for `PageSize` too.
  const queries = new Map((e.op.parameters ?? []).filter((p) => p.in === "query").map((p) => [p.name.toLowerCase(), p]));
  const query: Record<string, string> = {}, body: Record<string, unknown> = { ...((input ? readJsonFile(input) : {}) as object) };
  const schema = bodySchema(spec, e.op);
  for (const [k, v] of Object.entries(values)) {
    const q = queries.get(k.toLowerCase());
    if (q) query[q.name] = typeof v === "object" ? JSON.stringify(v) : String(v);
    else if (schema) body[k] = v;
    else throw new CliError(tr(`${e.method} /${shortPath(e.path)} không có tham số ${k}`, `${e.method} /${shortPath(e.path)} has no parameter ${k}`), Exit.usage, [...queries.values()].map((p) => p.name).join(", ") || undefined);
  }
  const missing = [...queries.values()].filter((p) => p.required && query[p.name] === undefined).map((p) => p.name);
  if (missing.length) throw new CliError(tr(`Thiếu tham số bắt buộc: ${missing.join(", ")}`, `Missing required parameter: ${missing.join(", ")}`), Exit.usage);
  if (schema) {
    const problems = check(spec, schema, body);
    if (problems.length) throw new CliError(tr("Dữ liệu chưa đúng, chưa gửi gì.", "The body does not match; nothing was sent."), Exit.usage, problems.join("\n  "));
  }
  if (e.method !== "GET" && hasTty()) {
    const env = context().env === "prod" ? c.red("PROD") : c.yellow("SANDBOX");
    if (!(await confirm(`${e.method} ${path} · ${env}?`))) return undefined;
  }
  return (await request(e.method, path, { query, body: schema ? body : undefined, idempotencyKey: e.method === "POST" ? true : undefined, verbatim: true })).data;
}

function registerShort(program: Command): void {
  for (const module of shortModules()) {
    program.command(module, { hidden: true }).argument("[words...]").allowUnknownOption(true)
      .description(tr(`lệnh ngắn cho API ${module}: ${module} <đối tượng> <list|get|create|update|delete>`, `short commands for the ${module} API: ${module} <object> <list|get|create|update|delete>`))
      .action(async (args: string[]) => {
        const { words, values, input } = looseFlags(args);
        const spec = await loadSpec();
        const mine = endpoints(spec).filter((e) => e.module === module);
        if (!words.length) {
          if (!mine.length) throw new CliError(tr(`Phân hệ ${module} chưa mở API.`, `No open endpoints for ${module}.`), Exit.notFound);
          return emit(mine.map(shortCommand), () => mine.forEach((e) => info(`${brand().bin} ${shortCommand(e)}\n    ${c.dim(summary(e.op))}`)));
        }
        const m = matchShort(spec, module, words);
        // A flag or a trailing verb means a command was typed: say it does not exist instead of asking the assistant.
        if (!m && looksLikeCommand(args)) throw new CliError(tr(`Không có lệnh: ${module} ${words.join(" ")}`, `No such command: ${module} ${words.join(" ")}`), Exit.usage, tr(`Xem lệnh có sẵn: ${brand().bin} ${module}`, `List what is available: ${brand().bin} ${module}`));
        // Not a command: "sales yesterday?" is a question for the assistant, as before.
        if (!m) return runRoot(program.opts(), [module, ...args]);
        if (!m.endpoint) throw new CliError(tr("Lệnh chưa đủ hoặc chưa rõ. Chọn một trong:", "Incomplete or ambiguous. Pick one of:"), Exit.usage, (m.candidates ?? []).map((e) => `${brand().bin} ${shortCommand(e)}`).join("\n  "));
        const r = await call(spec, m.endpoint, m.path!, values, input);
        if (r !== undefined) json(r);
      });
  }
}

export function registerDocsSearch(docs: Command): void {
  docs.command("search <words...>")
    .description(tr("tìm API và trang tài liệu ngay trong terminal", "search endpoints and docs pages from the terminal"))
    .action(async (words: string[]) => {
      // Accents are optional: "giam gia" finds "giảm giá".
      const plain = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[đĐ]/g, "d").toLowerCase();
      const terms = plain(words.join(" ")).split(/\s+/).filter(Boolean);
      const base = context().endpoints.docs;
      const spec = await loadSpec();
      const hits: { score: number; title: string; detail: string; url: string }[] = [];
      const score = (strong: string, weak: string) => terms.reduce((n, t) => n + (plain(strong).includes(t) ? 3 : plain(weak).includes(t) ? 1 : -4), 0);
      for (const e of endpoints(spec)) {
        const body = bodySchema(spec, e.op);
        const names = [...(e.op.parameters ?? []).map((p) => `${p.name} ${describe(p)}`), ...(body ? fields(spec, body).map((f) => `${f.name} ${f.desc}`) : [])].join(" ");
        hits.push({ score: score(`${e.path} ${e.op.summary} ${e.op["x-summary-en"]}`, names), title: `${e.method} /${shortPath(e.path)}`, detail: summary(e.op), url: `${base}/docs/${e.module}` });
      }
      const index = await get<string>(`${base}/llms.txt`, { anonymous: true, baseUrl: "", verbatim: true }).catch((err: Error) => { warn(tr(`Không tải được mục lục trang tài liệu: ${err.message}`, `Could not load the docs index: ${err.message}`)); return ""; });
      for (const m of String(index).matchAll(/^- \[([^\]]+)\]\(([^)]+)\):?\s*(.*)$/gm)) hits.push({ score: score(m[1]!, m[3]!) + 1, title: m[1]!, detail: m[3]!, url: m[2]! });
      const top = hits.filter((h) => h.score > 0).sort((a, b) => b.score - a.score).slice(0, 12);
      if (!top.length) throw new CliError(tr("Không tìm thấy.", "Nothing found."), Exit.notFound, `${base}/docs`);
      emit(top, () => top.forEach((h) => info(`${c.bold(h.title)}\n  ${h.detail}\n  ${c.dim(h.url)}`)));
    });

}
