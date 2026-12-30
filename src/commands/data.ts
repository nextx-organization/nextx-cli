// Bulk data: export a list endpoint to CSV/JSON (resumable) and import a CSV row by row (dry run, error file).
import type { Command } from "commander";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { brand } from "../core/brand.js";
import { context } from "../core/context.js";
import { CliError, Exit, isCliError } from "../core/errors.js";
import { tr } from "../core/i18n.js";
import { request } from "../core/http.js";
import { c, emit, ok, warn } from "../core/output.js";
import { confirm, hasTty } from "../core/prompt.js";
import { bodySchema, check, endpoints, findEndpoint, loadSpec, matchShort, resolve, shortPath, typesOf, type Endpoint, type Schema, type Spec } from "../core/spec.js";
import { parseArgs } from "./tools.js";

/** A list every company of the brand has, used in help. */
const sampleList = (): string => {
  return "crm contacts";
};

/** RFC 4180 reader: quotes, embedded newlines, BOM. */
export function parseCsv(text: string, sep = ","): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false;
  const s = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (quoted) {
      if (ch === '"' && s[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell === "") quoted = true;
    else if (ch === sep) { row.push(cell); cell = ""; } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && s[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += ch;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((x) => x.trim() !== ""));
}

export const csvCell = (v: unknown): string => {
  const s = v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

interface Paging { page?: string; size?: string; cursor?: string; offset?: string }

export function pagingOf(e: Endpoint): Paging {
  const names = (e.op.parameters ?? []).filter((p) => p.in === "query").map((p) => p.name);
  const pick = (...want: string[]) => want.map((w) => names.find((n) => n.toLowerCase() === w)).find(Boolean);
  return { cursor: pick("cursor"), page: pick("pagenumber", "page"), offset: pick("offset"), size: pick("pagesize", "size", "limit") };
}

/** Columns come from the documented item type, so a field that is empty on the first page is not lost. */
export function columnsOf(spec: Spec, e: Endpoint, first: Record<string, unknown>[]): string[] {
  const res = Object.entries(e.op.responses ?? {}).find(([k]) => k.startsWith("2"))?.[1].content;
  const root = resolve(spec, Object.values(res ?? {})[0]?.schema);
  const item = resolve(spec, root.items ?? resolve(spec, root.properties?.items).items);
  return [...new Set([...Object.keys(item.properties ?? {}), ...first.flatMap((r) => Object.keys(r))])];
}

/** Turns CSV text into the documented type; an empty cell means "do not send". */
export function rowToBody(spec: Spec, schema: Schema, header: string[], row: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  header.forEach((h, i) => {
    const raw = (row[i] ?? "").trim();
    const parts = h.trim().split(".");
    if (raw === "" || !parts[0]) return;
    let s = schema, at = out;
    parts.forEach((p, k) => {
      const key = Object.keys(resolve(spec, s).properties ?? {}).find((x) => x.toLowerCase() === p.toLowerCase()) ?? p;
      s = resolve(spec, resolve(spec, s).properties?.[key]);
      if (k < parts.length - 1) { at = (at[key] ??= {}) as Record<string, unknown>; return; }
      const t = typesOf(s)[0];
      // An unreadable value stays as text so the local check names the column.
      if (t === "integer" || t === "number") at[key] = Number.isFinite(Number(raw)) ? Number(raw) : raw;
      else if (t === "boolean") at[key] = /^(true|1|yes|có|x)$/i.test(raw) ? true : /^(false|0|no|không)$/i.test(raw) ? false : raw;
      else if (t === "array" && !raw.startsWith("[")) at[key] = raw.split(";").map((x) => x.trim()).filter(Boolean);
      else if (t === "array" || t === "object") { try { at[key] = JSON.parse(raw); } catch { at[key] = raw; } } else at[key] = raw;
    });
  });
  return out;
}

function pick(spec: Spec, words: string[], verb: "list" | "create"): Endpoint {
  const [module, ...rest] = words;
  // A raw path works too: `export /crm/contacts`.
  const direct = words.length === 1 && module!.includes("/") ? findEndpoint(spec, verb === "list" ? "GET" : "POST", module!) : undefined;
  const e = direct ?? matchShort(spec, module ?? "", [...rest, verb])?.endpoint;
  if (e && !e.path.includes("{")) return e;
  const near = endpoints(spec).filter((x) => x.module === module && !x.path.includes("{") && x.method === (verb === "list" ? "GET" : "POST")).map((x) => shortPath(x.path).replace(/\//g, " "));
  throw new CliError(tr(`Không có danh sách nào tên "${words.join(" ")}".`, `Nothing called "${words.join(" ")}".`), Exit.notFound, near.join("\n  ") || `${brand().bin} api ls`);
}

export function registerData(program: Command): void {
  program.command("export <words...>")
    .description(tr(`lấy hết một danh sách ra CSV hoặc JSON, dừng giữa chừng thì chạy lại để nối tiếp (vd: export ${sampleList()} -o data.csv)`, `save a whole list as CSV or JSON; run it again to continue after a stop (e.g. export ${sampleList()} -o data.csv)`))
    .requiredOption("-o, --out <file>", tr("tệp .csv hoặc .jsonl", "a .csv or .jsonl file"))
    .option("-f, --raw-field <key=value>", tr("bộ lọc của danh sách (lặp được)", "list filter (repeatable)"), (v: string, p: string[] = []) => [...p, v])
    .option("--since <time>", tr("chỉ bản ghi thay đổi từ lúc này (danh sách có updatedSince)", "only records changed since then (lists with updatedSince)"))
    .option("--page-size <n>", "", "100")
    .option("--restart", tr("bỏ phần đã lấy dở, lấy lại từ đầu", "discard a partial file and start over"))
    .action(async (words: string[], o: { out: string; rawField?: string[]; since?: string; pageSize: string; restart?: boolean }) => {
      if (!/\.(csv|jsonl)$/i.test(o.out)) throw new CliError(tr("Tệp ra phải là .csv hoặc .jsonl", "The output must be .csv or .jsonl"), Exit.usage);
      const spec = await loadSpec();
      const e = pick(spec, words, "list");
      const paging = pagingOf(e);
      const query = parseArgs({ raw: o.rawField }) as Record<string, string>;
      if (o.since) {
        const p = (e.op.parameters ?? []).find((x) => /^updatedsince$/i.test(x.name));
        if (!p) throw new CliError(tr("Danh sách này không lọc được theo thời điểm thay đổi.", "This list has no changed-since filter."), Exit.usage, `${brand().bin} api describe GET /${shortPath(e.path)}`);
        query[p.name] = o.since;
      }
      if (paging.size) query[paging.size] = o.pageSize;
      const csv = /\.csv$/i.test(o.out);
      const stateFile = `${o.out}.state.json`;
      const same = JSON.stringify([context().env, context().workspace ?? "", e.path, query]);
      interface State { same: string; next: string | number; count: number; columns: string[]; bytes: number }
      let st: State = { same, next: paging.cursor ? "" : paging.offset && !paging.page ? 0 : 1, count: 0, columns: [], bytes: 0 };
      const partial = existsSync(stateFile);
      if (partial && !o.restart) {
        const old = JSON.parse(readFileSync(stateFile, "utf8")) as State;
        if (old.same !== same) throw new CliError(tr(`${o.out} đang lấy dở với bộ lọc khác. Thêm --restart hoặc đổi tên tệp.`, `${o.out} is a partial export with other filters. Use --restart or another file name.`), Exit.usage);
        st = old;
        // Bytes written after the last saved page belong to a page that will be fetched again.
        writeFileSync(o.out, readFileSync(o.out).subarray(0, st.bytes));
        warn(tr(`Nối tiếp từ dòng ${st.count + 1}`, `Continuing at record ${st.count + 1}`));
      } else {
        if (existsSync(o.out) && !partial && !o.restart) throw new CliError(tr(`${o.out} đã có. Đổi tên tệp hoặc thêm --restart để ghi đè.`, `${o.out} exists. Choose another name or use --restart to overwrite.`), Exit.usage);
      }
      // The file is created (or emptied) only once the first page has arrived, so a refused call leaves nothing behind.
      let started = partial && !o.restart;
      let last = "";
      for (;;) {
        const q: Record<string, string> = { ...query };
        const pageParam = paging.cursor ?? paging.page ?? paging.offset;
        if (pageParam && st.next !== "") q[pageParam] = String(st.next);
        const { data } = await request<Record<string, unknown> | Record<string, unknown>[]>("GET", e.path, { query: q, verbatim: true });
        const body = Array.isArray(data) ? {} : data;
        const items = (Array.isArray(data) ? data : ((body.items ?? body.records ?? body.data) as Record<string, unknown>[] | undefined));
        if (!Array.isArray(items)) throw new CliError(tr("API này không trả về danh sách.", "This endpoint does not return a list."), Exit.usage);
        if (!started) { writeFileSync(o.out, ""); started = true; }
        // A server that ignores the page parameter would repeat the same page forever.
        const mark = JSON.stringify(items);
        if (items.length && mark === last) break;
        last = mark;
        if (csv) {
          if (!st.columns.length && items.length) { st.columns = columnsOf(spec, e, items); appendFileSync(o.out, `\uFEFF${st.columns.map(csvCell).join(",")}\r\n`); }
          appendFileSync(o.out, items.map((r) => `${st.columns.map((k) => csvCell(r[k])).join(",")}\r\n`).join(""));
        } else appendFileSync(o.out, items.map((r) => `${JSON.stringify(r)}\n`).join(""));
        st.count += items.length;
        const more = paging.cursor ? Boolean(body.nextCursor) && body.hasMore !== false
          : (body.hasNextPage as boolean | undefined) ?? (body.totalPages !== undefined ? Number(st.next) < Number(body.totalPages) : items.length >= Number(o.pageSize));
        if (!pageParam || !items.length || !more) break;
        st.next = paging.cursor ? String(body.nextCursor) : paging.page ? Number(st.next) + 1 : Number(st.next) + items.length;
        st.bytes = readFileSync(o.out).length;
        writeFileSync(stateFile, JSON.stringify(st));
        process.stderr.write(`\r${c.dim(`${st.count}…`)}`);
      }
      rmSync(stateFile, { force: true });
      emit({ file: o.out, records: st.count }, () => ok(tr(`Đã lưu ${st.count} dòng vào ${o.out}`, `Saved ${st.count} records to ${o.out}`)));
    });

  program.command("import <args...>")
    .description(tr(`đẩy từng dòng CSV qua API tạo mới (vd: import ${sampleList()} data.csv --dry-run)`, `send each CSV row to a create endpoint (e.g. import ${sampleList()} data.csv --dry-run)`))
    .option("--dry-run", tr("chỉ kiểm dữ liệu, không gửi", "check the rows only, send nothing"))
    .option("--separator <char>", "", ",")
    .option("-y, --yes", tr("không hỏi lại", "do not ask"))
    .action(async (args: string[], o: { dryRun?: boolean; separator: string; yes?: boolean }) => {
      const file = args.pop()!;
      if (!args.length) throw new CliError(tr(`Thiếu tên danh sách. Vd: import ${sampleList()} data.csv`, `Missing the list name, e.g. import ${sampleList()} data.csv`), Exit.usage);
      const spec = await loadSpec();
      const e = pick(spec, args, "create");
      const schema = bodySchema(spec, e.op);
      if (!schema) throw new CliError(tr("API này không nhận dữ liệu.", "This endpoint takes no body."), Exit.usage);
      const [header, ...rows] = parseCsv(readFileSync(file, "utf8"), o.separator);
      if (!header || !rows.length) throw new CliError(tr("Tệp không có dòng dữ liệu nào.", "The file has no data rows."), Exit.usage);
      const failed: { row: number; reason: string }[] = [];
      const good: { row: number; body: Record<string, unknown> }[] = [];
      rows.forEach((r, i) => {
        const body = rowToBody(spec, schema, header, r);
        const bad = check(spec, schema, body);
        if (bad.length) failed.push({ row: i + 2, reason: bad.join("; ") }); else good.push({ row: i + 2, body });
      });
      let sent = 0;
      let stopped: unknown;
      if (!o.dryRun && good.length) {
        if (!o.yes) {
          if (!hasTty()) throw new CliError(tr("Thêm --yes khi chạy không có người bấm xác nhận.", "Add --yes when nobody can confirm."), Exit.usage);
          const env = context().env === "prod" ? c.red("PROD") : c.yellow("SANDBOX");
          if (!(await confirm(tr(`Gửi ${good.length} dòng tới POST /${shortPath(e.path)} · ${env}${failed.length ? ` (bỏ ${failed.length} dòng sai)` : ""}?`, `Send ${good.length} rows to POST /${shortPath(e.path)} · ${env}${failed.length ? ` (skipping ${failed.length} invalid)` : ""}?`)))) return;
        }
        for (const g of good) {
          try {
            // Same row, same key: running the file again after a stop does not create it twice.
            const key = createHash("sha256").update(`${e.path}\n${g.row}\n${JSON.stringify(g.body)}`).digest("hex").slice(0, 40);
            await request("POST", e.path, { body: g.body, idempotencyKey: `import-${key}`, verbatim: true });
            sent++;
          } catch (err) {
            if (!isCliError(err)) throw err;
            // Wrong key, missing scope, no network, quota: every later row would fail the same way.
            if (([Exit.auth, Exit.forbidden, Exit.network, Exit.quota] as number[]).includes(err.exitCode)) { stopped = err; failed.push({ row: g.row, reason: tr(`dừng ở đây: ${err.message}`, `stopped here: ${err.message}`) }); break; }
            failed.push({ row: g.row, reason: err.message });
          }
          process.stderr.write(`\r${c.dim(`${sent}/${good.length}`)}`);
        }
        process.stderr.write("\n");
      }
      const errorFile = `${file.replace(/\.csv$/i, "")}.errors.csv`;
      failed.sort((a, b) => a.row - b.row);
      if (failed.length) writeFileSync(errorFile, `\uFEFF${[...header, "_row", "_error"].map(csvCell).join(",")}\r\n${failed.map((f) => [...header.map((_, i) => rows[f.row - 2]?.[i] ?? ""), f.row, f.reason].map(csvCell).join(",")).join("\r\n")}\r\n`);
      emit({ rows: rows.length, valid: good.length, sent, failed: failed.length, errorFile: failed.length ? errorFile : undefined }, () => {
        ok(o.dryRun ? tr(`${good.length}/${rows.length} dòng đúng, chưa gửi gì`, `${good.length}/${rows.length} rows are valid, nothing sent`) : tr(`Đã tạo ${sent}/${rows.length} dòng`, `Created ${sent}/${rows.length} rows`));
        if (failed.length) warn(tr(`${failed.length} dòng lỗi: ${errorFile}`, `${failed.length} rows failed: ${errorFile}`));
      });
      if (stopped) throw stopped;
      if (failed.length) process.exitCode = Exit.general;
    });
}
