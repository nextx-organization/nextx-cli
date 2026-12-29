// The public OpenAPI document of the developer portal, and what the CLI derives from it: endpoint lookup, short
// commands, sample bodies and local checks. Everything here except loadSpec() is pure and works on a parsed document.
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { context } from "./context.js";
import { get } from "./http.js";
import { currentLang } from "./i18n.js";
import { stateDir } from "./paths.js";

export interface Schema {
  $ref?: string; type?: string | string[]; format?: string; enum?: unknown[]; nullable?: boolean; description?: string; example?: unknown; default?: unknown;
  properties?: Record<string, Schema>; required?: string[]; items?: Schema; allOf?: Schema[]; oneOf?: Schema[]; anyOf?: Schema[]; additionalProperties?: unknown;
  minLength?: number; maxLength?: number; minimum?: number; maximum?: number; minItems?: number; maxItems?: number; pattern?: string;
  "x-description-en"?: string; "x-conditional"?: unknown; "x-rules"?: unknown;
}
export interface Param { name: string; in: string; required?: boolean; description?: string; "x-description-en"?: string; schema?: Schema }
export interface Operation {
  summary?: string; "x-summary-en"?: string; "x-scope"?: string; "x-notes"?: unknown; operationId?: string; parameters?: Param[];
  requestBody?: { content?: Record<string, { schema?: Schema }> };
  responses?: Record<string, { description?: string; content?: Record<string, { schema?: Schema }> }>;
}
export interface Spec { info: { version?: string }; paths: Record<string, Record<string, Operation>>; components?: { schemas?: Record<string, Schema> } }
export interface Endpoint { method: string; path: string; module: string; op: Operation }

const PREFIX = "/api/v1/";
const CACHE_MS = 3600_000;

/** Downloads the document once an hour; an older copy is used when the portal cannot be reached. */
export async function loadSpec(opts: { fresh?: boolean } = {}): Promise<Spec> {
  const file = join(stateDir(), `openapi-${context().env}.json`);
  const cached = (maxAge: number): Spec | undefined => {
    try { return Date.now() - statSync(file).mtimeMs < maxAge ? (JSON.parse(readFileSync(file, "utf8")) as Spec) : undefined; } catch { return undefined; }
  };
  const recent = opts.fresh ? undefined : cached(CACHE_MS);
  if (recent) return recent;
  try {
    const spec = await get<Spec>(`${context().endpoints.docs}/openapi.json`, { anonymous: true, baseUrl: "", verbatim: true });
    writeFileSync(file, JSON.stringify(spec));
    return spec;
  } catch (e) {
    const old = cached(Infinity);
    if (old) return old;
    throw e;
  }
}

export function endpoints(spec: Spec): Endpoint[] {
  return Object.entries(spec.paths).flatMap(([path, ops]) => Object.entries(ops).map(([m, op]) => ({ method: m.toUpperCase(), path, module: path.slice(PREFIX.length).split("/")[0] ?? "", op })));
}

export const shortPath = (p: string): string => p.replace(/^\/?(api\/v1\/)?/, "");
const same = (a: string, b: string): boolean => {
  const x = shortPath(a).split("?")[0]!.split("/"), y = shortPath(b).split("/");
  // A template segment matches anything: `/crm/contacts/123` finds `/crm/contacts/{id}`.
  return x.length === y.length && x.every((s, i) => s === y[i] || y[i]!.startsWith("{"));
};

export function findEndpoint(spec: Spec, method: string, path: string): Endpoint | undefined {
  const hits = endpoints(spec).filter((e) => e.method === method.toUpperCase() && same(path, e.path));
  // `/contacts/search` is both a literal path and a possible {id}: the literal one wins.
  return hits.sort((a, b) => (a.path.match(/\{/g)?.length ?? 0) - (b.path.match(/\{/g)?.length ?? 0))[0];
}

export const summary = (op: Operation): string => (currentLang() === "en" ? op["x-summary-en"] ?? op.summary : op.summary) ?? "";
export const describe = (x: { description?: string; "x-description-en"?: string }): string => (currentLang() === "en" ? x["x-description-en"] ?? x.description : x.description) ?? "";

export function resolve(spec: Spec, s: Schema | undefined, depth = 0): Schema {
  if (!s || depth > 20) return {};
  if (s.$ref) return resolve(spec, spec.components?.schemas?.[s.$ref.split("/").pop() ?? ""], depth + 1);
  const parts = s.allOf ?? (s.oneOf ?? s.anyOf)?.filter((x) => x.type !== "null").slice(0, 1);
  if (!parts?.length) return s;
  const { allOf: _a, oneOf: _o, anyOf: _n, ...own } = s;
  return parts.map((x) => resolve(spec, x, depth + 1)).reduce<Schema>((acc, x) => ({ ...x, ...acc, properties: { ...x.properties, ...acc.properties }, required: [...(x.required ?? []), ...(acc.required ?? [])] }), own);
}

export function bodySchema(spec: Spec, op: Operation): Schema | undefined {
  const c = op.requestBody?.content;
  const s = c?.["application/json"]?.schema ?? Object.values(c ?? {})[0]?.schema;
  return s ? resolve(spec, s) : undefined;
}

export const typesOf = (s: Schema): string[] => [s.type ?? (s.properties ? "object" : s.items ? "array" : [])].flat().filter((t) => t !== "null");

export interface FieldRow { name: string; type: string; required: boolean; rules: string; desc: string }

export function rulesOf(s: Schema): string {
  return [
    s.enum && s.enum.filter((x) => x !== null).join(" | "),
    s.minLength && `≥ ${s.minLength} chars`, s.maxLength !== undefined && `≤ ${s.maxLength} chars`,
    s.minimum !== undefined && `≥ ${s.minimum}`, s.maximum !== undefined && `≤ ${s.maximum}`,
    s.maxItems !== undefined && `≤ ${s.maxItems} items`,
  ].filter(Boolean).join(" · ");
}

/** Flat list of fields, nested ones as `items[].sku`. */
export function fields(spec: Spec, schema: Schema, prefix = "", depth = 0): FieldRow[] {
  const s = resolve(spec, schema);
  if (depth > 4) return [];
  if (s.items) return fields(spec, s.items, `${prefix}[]`, depth + 1);
  return Object.entries(s.properties ?? {}).flatMap(([k, raw]) => {
    const p = resolve(spec, raw);
    const name = prefix ? `${prefix}.${k}` : k;
    const t = typesOf(p)[0] ?? "any";
    const row = { name, type: p.format ? `${t} (${p.format})` : t, required: (s.required ?? []).includes(k), rules: rulesOf(p), desc: describe(raw) || describe(p) };
    return [row, ...(p.properties || p.items ? fields(spec, p, name, depth + 1) : [])];
  });
}

/** A body with example values: every required field, plus the optional ones when `all`. */
export function sample(spec: Spec, schema: Schema, all = false, name = "", depth = 0): unknown {
  const s = resolve(spec, schema);
  if (s.example !== undefined) return s.example;
  if (s.enum?.length) return s.enum.find((x) => x !== null);
  if (s.default !== undefined && s.default !== null) return s.default;
  const t = typesOf(s)[0];
  if (t === "array") return depth > 5 ? [] : [sample(spec, s.items ?? {}, all, name.replace(/s$/, ""), depth + 1)];
  if (t === "object") {
    if (depth > 5) return {};
    const req = new Set(s.required ?? []);
    return Object.fromEntries(Object.entries(s.properties ?? {}).filter(([k]) => all || req.has(k)).map(([k, v]) => [k, sample(spec, v, all, k, depth + 1)]));
  }
  if (t === "integer" || t === "number") return Math.max(1, s.minimum ?? 1);
  if (t === "boolean") return true;
  if (s.format === "uuid") return "11111111-1111-4111-8111-111111111111";
  if (s.format === "date-time") return new Date().toISOString().slice(0, 19) + "Z";
  if (s.format === "date") return new Date().toISOString().slice(0, 10);
  if (/phone|mobile/i.test(name)) return "0900000001";
  if (/email/i.test(name)) return "khach@example.com";
  if (/url|link/i.test(name)) return "https://example.com";
  return name ? `<${name}>` : "<text>";
}

/** Local check before sending. Returns one line per problem; an empty list does not promise the server accepts it. */
export function check(spec: Spec, schema: Schema, value: unknown, at = "", depth = 0): string[] {
  const s = resolve(spec, schema);
  if (depth > 12) return [];
  const here = at || "body";
  const types = typesOf(s);
  if (value === null) return [s.type].flat().includes("null") || s.nullable || !types.length ? [] : [`${here}: null`];
  const is: Record<string, boolean> = {
    string: typeof value === "string", number: typeof value === "number", integer: Number.isInteger(value), boolean: typeof value === "boolean",
    array: Array.isArray(value), object: typeof value === "object" && !Array.isArray(value),
  };
  if (types.length && !types.some((t) => is[t] ?? true)) return [`${here}: ${types.join("|")} ≠ ${Array.isArray(value) ? "array" : typeof value}`];
  const out: string[] = [];
  if (s.enum && !s.enum.some((x) => String(x).toLowerCase() === String(value).toLowerCase())) out.push(`${here}: ${JSON.stringify(value)} ∉ ${s.enum.join(" | ")}`);
  if (typeof value === "string") {
    if (s.maxLength !== undefined && value.length > s.maxLength) out.push(`${here}: ${value.length} > ${s.maxLength} chars`);
    if (s.minLength !== undefined && value.length < s.minLength) out.push(`${here}: ${value.length} < ${s.minLength} chars`);
    if (s.format === "uuid" && !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) out.push(`${here}: not a uuid`);
    if ((s.format === "date-time" || s.format === "date") && Number.isNaN(Date.parse(value))) out.push(`${here}: not a ${s.format}`);
  }
  if (typeof value === "number") {
    if (s.minimum !== undefined && value < s.minimum) out.push(`${here}: ${value} < ${s.minimum}`);
    if (s.maximum !== undefined && value > s.maximum) out.push(`${here}: ${value} > ${s.maximum}`);
  }
  if (Array.isArray(value)) {
    if (s.maxItems !== undefined && value.length > s.maxItems) out.push(`${here}: ${value.length} > ${s.maxItems} items`);
    value.forEach((x, i) => out.push(...check(spec, s.items ?? {}, x, `${at}[${i}]`, depth + 1)));
  } else if (typeof value === "object" && s.properties) {
    // Field names are matched without case, like the server does.
    const known = new Map(Object.keys(s.properties).map((k) => [k.toLowerCase(), k]));
    const sent = new Set(Object.keys(value as object).map((k) => k.toLowerCase()));
    for (const r of s.required ?? []) if (!sent.has(r.toLowerCase())) out.push(`${at ? `${at}.` : ""}${r}: missing`);
    for (const [k, v] of Object.entries(value as object)) {
      const name = known.get(k.toLowerCase());
      if (name) out.push(...check(spec, s.properties[name]!, v, at ? `${at}.${k}` : k, depth + 1));
      else if (!s.additionalProperties) out.push(`${at ? `${at}.` : ""}${k}: unknown field`);
    }
  }
  return out;
}

const VERB: Record<string, string> = { POST: "create", PUT: "update", PATCH: "update", DELETE: "delete" };
const verbOf = (e: Endpoint): string => VERB[e.method] ?? (e.path.endsWith("}") ? "get" : "list");
/** Words of the short command: `/crm/contacts/{id}/tags` → contacts tags. */
export const wordsOf = (e: Endpoint): string[] => shortPath(e.path).split("/").slice(1).filter((s) => !s.startsWith("{"));
export const shortCommand = (e: Endpoint): string =>
  [e.module, ...wordsOf(e), verbOf(e), ...[...e.path.matchAll(/\{([^}]+)\}/g)].map((m) => `<${m[1]}>`)].join(" ");

/**
 * `contacts get 123` → GET /crm/contacts/123. The longest run of words naming a path wins; what follows is an optional verb and
 * then path values. Returns undefined when nothing matches, or the candidates when the verb is needed to choose.
 */
export function matchShort(spec: Spec, module: string, args: string[]): { endpoint?: Endpoint; path?: string; candidates?: Endpoint[] } | undefined {
  const all = endpoints(spec).filter((e) => e.module === module);
  for (let n = args.length; n > 0; n--) {
    const named = all.filter((e) => { const w = wordsOf(e); return w.length === n && w.every((x, i) => x === args[i]); });
    if (!named.length) continue;
    let rest = args.slice(n);
    const verb = rest[0] && ["list", "get", "create", "update", "delete"].includes(rest[0]) ? rest[0] : undefined;
    if (verb) rest = rest.slice(1);
    const count = (e: Endpoint) => e.path.match(/\{/g)?.length ?? 0;
    let hits = named.filter((e) => (!verb || verbOf(e) === verb) && count(e) === rest.length);
    // PUT and PATCH both mean "update": PATCH changes only what is sent, so it is the safer reading.
    if (hits.length > 1 && verb === "update") hits = hits.filter((e) => e.method === "PATCH");
    // Without a verb only a read may be guessed.
    if (hits.length > 1 && !verb) hits = hits.filter((e) => e.method === "GET");
    if (hits.length !== 1) return { candidates: hits.length ? hits : named };
    let i = 0;
    return { endpoint: hits[0]!, path: hits[0]!.path.replace(/\{[^}]+\}/g, () => encodeURIComponent(rest[i++]!)) };
  }
  return undefined;
}

/** Differences that matter to an integration already in production. */
export function diffSpecs(a: Spec, b: Spec): { breaking: string[]; added: string[] } {
  const key = (e: Endpoint) => `${e.method} ${e.path.replace(/\{[^}]+\}/g, "{}")}`;
  const before = new Map(endpoints(a).map((e) => [key(e), e])), after = new Map(endpoints(b).map((e) => [key(e), e]));
  const breaking: string[] = [], added: string[] = [];
  for (const [k, e] of before) {
    const now = after.get(k);
    const label = `${e.method} ${shortPath(e.path)}`;
    if (!now) { breaking.push(`${label}: removed`); continue; }
    if (e.op["x-scope"] !== now.op["x-scope"]) breaking.push(`${label}: scope ${e.op["x-scope"]} → ${now.op["x-scope"]}`);
    const io = (spec: Spec, op: Operation) => ({ body: bodySchema(spec, op), res: Object.entries(op.responses ?? {}).find(([c]) => c.startsWith("2"))?.[1].content });
    const x = io(a, e.op), y = io(b, now.op);
    const rows = (spec: Spec, s?: Schema) => new Map((s ? fields(spec, s) : []).map((f) => [f.name, f]));
    const bodyA = rows(a, x.body), bodyB = rows(b, y.body);
    for (const [n, f] of bodyB) if (f.required && !bodyA.get(n)?.required) breaking.push(`${label}: ${n} is now required`);
    for (const n of bodyA.keys()) if (!bodyB.has(n)) breaking.push(`${label}: ${n} no longer accepted`);
    const resA = rows(a, Object.values(x.res ?? {})[0]?.schema), resB = rows(b, Object.values(y.res ?? {})[0]?.schema);
    for (const [n, f] of resA) {
      const g = resB.get(n);
      if (!g) breaking.push(`${label}: response lost ${n}`);
      else if (g.type !== f.type) breaking.push(`${label}: response ${n} ${f.type} → ${g.type}`);
    }
  }
  for (const [k, e] of after) if (!before.has(k)) added.push(`${e.method} ${shortPath(e.path)}`);
  return { breaking, added };
}
