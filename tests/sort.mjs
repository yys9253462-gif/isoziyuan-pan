import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { sessionCookie } from "../functions/_lib.js";
import * as middleware from "../functions/api/_middleware.js";
import * as files from "../functions/api/files.js";

const db = new DatabaseSync(":memory:");
db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));

function prepare(sql) {
  let args = [];
  return {
    bind(...a) {
      args = a;
      return this;
    },
    async first() {
      return db.prepare(sql).get(Object.fromEntries(args.map((v, i) => ["?" + (i + 1), v]))) || null;
    },
    async all() {
      return { results: db.prepare(sql).all(Object.fromEntries(args.map((v, i) => ["?" + (i + 1), v]))) };
    },
    async run() {
      const r = db.prepare(sql).run(Object.fromEntries(args.map((v, i) => ["?" + (i + 1), v])));
      return { meta: { changes: Number(r.changes || 0) } };
    },
  };
}

const env = {
  ADMIN_PASSWORD: "fixture-admin-password-only",
  SESSION_SECRET: "fixture-session-secret-only-32bytes",
  CF_ACCOUNT_ID: "c21081d20d9d782cf3ce39dddc17645b",
  DB: { prepare },
};

const adminCookie = (await sessionCookie(env, new Request("https://pan.ailxw.com/api/auth/login"))).split(";")[0];

let checks = 0;
function eq(a, b, msg) {
  assert.deepEqual(a, b, msg);
  checks += 1;
}

async function listFiles(query = "") {
  const request = new Request(`https://pan.ailxw.com/api/files${query}`, {
    method: "GET",
    headers: { Cookie: adminCookie },
  });
  const response = await middleware.onRequest({
    request,
    next: () => files.onRequestGet({ request, env }),
  });
  eq(response.status, 200, `列表接口应返回 200: ${query}`);
  return response.json();
}

// 构造故意与字母顺序相反的上传时间，验证绝对不是按名称排序
const insert = db.prepare(
  "INSERT INTO files (id, storage, storage_id, object_key, name, folder, kind, size, content_type, created_at, updated_at) VALUES (?, 'r2', '', ?, ?, '', ?, ?, 'application/octet-stream', ?, ?)"
);

insert.run("d-old", "pan-cloudflare/a-folder/", "a-folder", "folder", 0, 1700000100, 1700000100);
insert.run("d-new", "pan-cloudflare/z-folder/", "z-folder", "folder", 0, 1700000500, 1700000500);
insert.run("f-oldest", "pan-cloudflare/alpha.zip", "alpha.zip", "file", 5000, 1700001000, 1700001000);
insert.run("f-mid", "pan-cloudflare/middle.zip", "middle.zip", "file", 100, 1700002000, 1700002000);
insert.run("f-newest", "pan-cloudflare/zeta.zip", "zeta.zip", "file", 1200, 1700003000, 1700003000);

// 1. 默认排序：文件夹置顶且按最近上传/更新倒序，文件紧随其后且最新上传在首位
const def = await listFiles();
eq(
  def.files.map((x) => x.name),
  ["z-folder", "a-folder", "zeta.zip", "middle.zip", "alpha.zip"],
  "默认应文件夹置顶且按上传时间从新到旧排序"
);
eq(def.files[2].createdAt, 1700003000, "接口应返回首次上传时间戳 createdAt");
eq(def.files[2].updatedAt, 1700003000, "接口应返回最近更新时间戳 updatedAt");

// 2. 模拟同名覆盖更新最老的文件：updated_at 刷新而 created_at 保留，默认排序应立即置顶该文件
db.prepare("UPDATE files SET updated_at = ? WHERE id = ?").run(1700009999, "f-oldest");
const afterOverwrite = await listFiles();
eq(
  afterOverwrite.files.map((x) => x.name),
  ["z-folder", "a-folder", "alpha.zip", "zeta.zip", "middle.zip"],
  "覆盖更新后的文件应立刻排到文件列表最前面"
);
eq(afterOverwrite.files[2].createdAt, 1700001000, "覆盖更新不得丢失首次上传时间");
eq(afterOverwrite.files[2].updatedAt, 1700009999, "覆盖更新应刷新最近更新时间");

// 3. 按最早上传升序
const ascTime = await listFiles("?sort=updated&order=asc");
eq(
  ascTime.files.map((x) => x.name),
  ["a-folder", "z-folder", "middle.zip", "zeta.zip", "alpha.zip"],
  "按上传时间升序时文件夹仍置顶且最旧项目在前"
);

// 4. 按首次创建时间倒序（覆盖更新不改变首次创建顺序）
const byCreated = await listFiles("?sort=created&order=desc");
eq(
  byCreated.files.map((x) => x.name),
  ["z-folder", "a-folder", "zeta.zip", "middle.zip", "alpha.zip"],
  "按首次创建时间倒序应以 created_at 为准"
);

// 5. 按名称升序 / 降序
const byNameAsc = await listFiles("?sort=name&order=asc");
eq(
  byNameAsc.files.map((x) => x.name),
  ["a-folder", "z-folder", "alpha.zip", "middle.zip", "zeta.zip"],
  "按名称升序应文件夹置顶并按字母顺序排列"
);
const byNameDesc = await listFiles("?sort=name&order=desc");
eq(
  byNameDesc.files.map((x) => x.name),
  ["z-folder", "a-folder", "zeta.zip", "middle.zip", "alpha.zip"],
  "按名称降序应文件夹置顶并逆序排列"
);

// 6. 按文件大小降序 / 升序
const bySizeDesc = await listFiles("?sort=size&order=desc");
eq(
  bySizeDesc.files.map((x) => x.name),
  ["z-folder", "a-folder", "alpha.zip", "zeta.zip", "middle.zip"],
  "按大小降序应大文件排前且文件夹置顶"
);
const bySizeAsc = await listFiles("?sort=size&order=asc");
eq(
  bySizeAsc.files.map((x) => x.name),
  ["z-folder", "a-folder", "middle.zip", "zeta.zip", "alpha.zip"],
  "按大小升序应小文件排前且文件夹置顶"
);

// 7. 注入载荷与非法排序参数必须安全回退默认排序，不得破坏数据库
const injected = await listFiles("?sort=" + encodeURIComponent("name; DROP TABLE files; --") + "&order=desc");
eq(
  injected.files.map((x) => x.name),
  ["z-folder", "a-folder", "alpha.zip", "zeta.zip", "middle.zip"],
  "恶意排序参数应安全回退至默认最近上传倒序"
);
eq(db.prepare("SELECT COUNT(*) AS n FROM files").get().n, 5, "注入尝试后数据表必须完好无损");

console.log(`PASS ${checks} sort assertions`);
