import { test } from "node:test";
import assert from "node:assert/strict";
import { check, diffSpecs, fields, findEndpoint, matchShort, sample, shortCommand, type Spec } from "../src/core/spec.js";
import { columnsOf, csvCell, pagingOf, parseCsv, rowToBody } from "../src/commands/data.js";
import { looseFlags } from "../src/commands/spec.js";
import { keyProblems, unconfirmed } from "../src/commands/keys.js";

const page = (n: string) => ({ name: n, in: "query", schema: { type: "integer" } });
const spec = (): Spec => ({
  info: { version: "1" },
  paths: {
    "/api/v1/crm/contacts": {
      get: { "x-scope": "crm.contacts.view", parameters: [page("Page"), page("PageSize")], responses: { "200": { content: { "application/json": { schema: { type: "object", properties: { items: { type: "array", items: { $ref: "#/components/schemas/Contact" } } } } } } } } },
      post: { "x-scope": "crm.contacts.create", requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/Create" } } } } },
    },
    "/api/v1/crm/contacts/{id}": { get: {}, put: { requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/Create" } } } } }, patch: {} },
    "/api/v1/crm/contacts/search": { get: {} },
    "/api/v1/crm/contacts/{id}/tags": { get: {}, post: {} },
    "/api/v1/crm/orders/{id}/cancel": { post: {} },
  },
  components: { schemas: {
    Contact: { type: "object", properties: { id: { type: "string" }, note: { type: ["string", "null"] } } },
    Create: { type: "object", required: ["name", "type"], properties: {
      name: { type: "string", maxLength: 5 }, type: { type: "string", enum: ["A", "B"] }, age: { type: ["integer", "null"] }, phone: { type: "string" }, tags: { type: "array", items: { type: "string" } }, address: { type: "object", required: ["city"], properties: { city: { type: "string" } } },
    } },
  } },
});
const body = (s: Spec) => s.components!.schemas!.Create!;

test("tìm API: id thật khớp mẫu, đường có chữ cố định được ưu tiên", () => {
  assert.equal(findEndpoint(spec(), "get", "/crm/contacts/123")?.path, "/api/v1/crm/contacts/{id}");
  assert.equal(findEndpoint(spec(), "GET", "crm/contacts/search")?.path, "/api/v1/crm/contacts/search");
  assert.equal(findEndpoint(spec(), "GET", "/crm/nope"), undefined);
});

test("JSON mẫu luôn qua được bước kiểm, kể cả khi in đủ trường", () => {
  const s = spec();
  assert.deepEqual(Object.keys(sample(s, body(s)) as object), ["name", "type"]);
  const roomy = spec(); roomy.components!.schemas!.Create!.properties!.name!.maxLength = 50;
  assert.deepEqual(check(roomy, body(roomy), sample(roomy, body(roomy), true)), []);
});

test("kiểm dữ liệu: thiếu trường, sai kiểu, sai lựa chọn, trường lạ, trường lồng", () => {
  const s = spec();
  const bad = check(s, body(s), { name: "quá dài rồi", type: "C", age: "x", foo: 1, address: {} }).join("\n");
  for (const re of [/name: 11 > 5/, /type: "C"/, /age: integer/, /foo: unknown/, /address\.city: missing/]) assert.match(bad, re);
  assert.deepEqual(check(s, body(s), { Name: "An", TYPE: "a", age: null }), []);
  assert.ok(fields(s, body(s)).some((f) => f.name === "address.city" && f.required));
});

test("lệnh ngắn: đọc đoán được, ghi phải nói rõ, câu hỏi thường không bị nhận nhầm", () => {
  const s = spec();
  assert.equal(matchShort(s, "crm", ["contacts", "list"])?.path, "/api/v1/crm/contacts");
  assert.equal(matchShort(s, "crm", ["contacts", "get", "a/b"])?.path, "/api/v1/crm/contacts/a%2Fb");
  assert.equal(matchShort(s, "crm", ["contacts"])?.endpoint?.method, "GET");
  assert.equal(matchShort(s, "crm", ["contacts", "tags", "1"])?.endpoint?.method, "GET");
  assert.equal(matchShort(s, "crm", ["contacts", "update", "1"])?.endpoint?.method, "PATCH");
  assert.equal(matchShort(s, "crm", ["orders", "cancel", "9"])?.path, "/api/v1/crm/orders/9/cancel");
  assert.ok(matchShort(s, "crm", ["contacts", "get"])?.candidates?.length);
  assert.equal(matchShort(s, "crm", ["có", "bao", "nhiêu", "khách"]), undefined);
  assert.equal(shortCommand(findEndpoint(s, "POST", "crm/contacts/1/tags")!), "crm contacts tags create <id>");
});

test("cờ tự do của lệnh ngắn: gạch nối thành camelCase, -f giữ nguyên chuỗi", () => {
  assert.deepEqual(looseFlags(["contacts", "list", "--page-size", "20", "--mine", "-f", "phone=0900", "--x=1"]), { words: ["contacts", "list"], values: { phone: "0900", pageSize: 20, mine: true, x: 1 }, input: undefined });
});

test("CSV: dấu phẩy, nháy, xuống dòng trong ô, BOM; ghi ra đọc lại như cũ", () => {
  const cells = ["a,b", 'nói "xin chào"', "dòng 1\ndòng 2", "0900000001"];
  assert.deepEqual(parseCsv(`\uFEFFh1,h2,h3,h4\r\n${cells.map(csvCell).join(",")}\r\n\r\n`), [["h1", "h2", "h3", "h4"], cells]);
});

test("nhập CSV: ép kiểu theo tài liệu, số điện thoại giữ số 0, ô trống không gửi, cột lồng", () => {
  const s = spec();
  assert.deepEqual(rowToBody(s, body(s), ["Name", "phone", "age", "tags", "address.city", "type"], ["An", "0900000001", "20", "x; y", "Huế", ""]), { name: "An", phone: "0900000001", age: 20, tags: ["x", "y"], address: { city: "Huế" } });
  assert.match(check(s, body(s), rowToBody(s, body(s), ["age"], ["hai mươi"])).join(), /age: integer/);
});

test("xuất: nhận đúng tên tham số trang và đủ cột dù trang đầu thiếu trường", () => {
  const s = spec(), e = findEndpoint(s, "GET", "crm/contacts")!;
  assert.deepEqual([pagingOf(e).page, pagingOf(e).size], ["Page", "PageSize"]);
  assert.deepEqual(columnsOf(s, e, [{ id: "1" }]), ["id", "note"]);
});

test("so hai bản API: mất API, thêm trường bắt buộc, mất trường trả về", () => {
  const a = spec(), b = spec();
  delete b.paths["/api/v1/crm/contacts/search"];
  b.paths["/api/v1/crm/new"] = { get: {} };
  b.components!.schemas!.Create!.required!.push("phone");
  delete b.components!.schemas!.Contact!.properties!.note;
  const d = diffSpecs(a, b), t = d.breaking.join("\n");
  assert.match(t, /contacts\/search: removed/); assert.match(t, /phone is now required/); assert.match(t, /response lost items\[\]\.note/);
  assert.deepEqual(d.added, ["GET crm/new"]);
  assert.deepEqual(diffSpecs(a, spec()), { breaking: [], added: [] });
});

test("kiểm khoá: chưa khai scope, sắp hết hạn, bị từ chối, scope thừa", () => {
  const now = Date.parse("2026-12-29T00:00:00Z");
  const key = { id: "1", name: "k", keyPrefix: "nxk", isActive: true, createdAt: "", scopes: ["crm.contacts.view", "sales.orders.view"], expiresAt: "2027-01-05T00:00:00Z" };
  const scopeOf = (m: string, p: string) => findEndpoint(spec(), m, p)?.op["x-scope"];
  const r = keyProblems(key, [{ at: "", method: "GET", path: "/api/v1/crm/contacts", status: 200 }, { at: "", method: "GET", path: "/api/v1/hrm/x", status: 403 }], scopeOf, now);
  assert.equal(r.blocking.length, 2); assert.deepEqual(r.unused, ["sales.orders.view"]);
  assert.equal(keyProblems({ ...key, scopes: [], expiresAt: null }, [], scopeOf, now).blocking.length, 1);
});

test("a flag or a trailing verb is a command, anything else stays a question", async () => {
  const { looksLikeCommand } = await import("../src/commands/spec.js");
  assert.ok(looksLikeCommand(["members", "list"]));
  assert.ok(looksLikeCommand(["members", "find", "--page-size", "1"]));
  assert.ok(!looksLikeCommand(["yesterday?"]));
  assert.ok(!looksLikeCommand(["members", "today"]));
});

test("each sensitive permission needs its own confirmation; an older server asks for nothing", () => {
  const catalog = [{ code: "a.items.delete", apiKeySensitive: true }, { code: "a.items.view", apiKeySensitive: false }];
  assert.deepEqual(unconfirmed(["a.items.view", "a.items.delete"], catalog, []), { sensitive: ["a.items.delete"], missing: ["a.items.delete"] });
  assert.deepEqual(unconfirmed(["a.items.delete"], catalog, ["A.items.delete"]).missing, []);
  assert.deepEqual(unconfirmed(["a.items.delete"], [{ code: "a.items.delete" }], []).sensitive, []);
});
