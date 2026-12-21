import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { pickupTicket, sessionCookie } from "../functions/_lib.js";
import { getGdriveAccount, saveGdriveAccount } from "../functions/gdrive.js";
import * as middleware from "../functions/api/_middleware.js";
import * as gdriveAccounts from "../functions/api/gdrive-accounts.js";
import * as gdriveAuthStart from "../functions/api/gdrive/auth-start.js";
import * as gdriveCallback from "../functions/api/gdrive/callback.js";
import * as gdriveKeepalive from "../functions/api/gdrive/keepalive.js";
import * as gdriveUsage from "../functions/api/gdrive-usage.js";
import keepaliveWorker from "../keepalive-worker/index.js";
import * as files from "../functions/api/files.js";
import * as folders from "../functions/api/folder.js";
import * as uploadUrl from "../functions/api/upload-url.js";
import * as rawUpload from "../functions/api/upload.js";
import * as uploadComplete from "../functions/api/upload-complete.js";
import * as download from "../functions/api/download.js";
import * as share from "../functions/api/share.js";
import * as pickupDownload from "../functions/api/pickup-download.js";
import * as deletion from "../functions/api/delete.js";

const db = new DatabaseSync(":memory:");
db.exec("PRAGMA foreign_keys = OFF");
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
  SESSION_SECRET: "fixture-gdrive-session-secret-only-32bytes",
  KEEPALIVE_SECRET: "fixture-keepalive-secret-only-32bytes",
  CF_ACCOUNT_ID: "c21081d20d9d782cf3ce39dddc17645b",
  DB: { prepare },
};

const adminCookie = (await sessionCookie(env, new Request("https://pan.ailxw.com/api/auth/login"))).split(";")[0];

// 模拟谷歌 OAuth 与 Drive v3 接口状态
const driveObjects = new Map();
const uploadSessions = new Map();
let driveSeq = 1;
let refreshCalls = 0;
let forceDownloadStatus = 0;
let forceRefreshFail = false;
let lastAuthTokenUsed = "";

async function readBodyBytes(body) {
  if (!body) return new Uint8Array(0);
  if (body instanceof Uint8Array) return body;
  if (typeof body === "string") return new TextEncoder().encode(body);
  if (typeof body.getReader === "function") {
    const chunks = [];
    const reader = body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    const total = chunks.reduce((n, c) => n + c.byteLength, 0);
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.byteLength;
    }
    return out;
  }
  return new Uint8Array(0);
}

globalThis.fetch = async (input, options = {}) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  const method = (options.method || "GET").toUpperCase();
  const headers = new Headers(options.headers || {});

  if (url.hostname === "oauth2.googleapis.com" && url.pathname === "/token") {
    const params = new URLSearchParams(String(options.body || ""));
    const grant = params.get("grant_type");
    if (grant === "authorization_code") {
      return new Response(
        JSON.stringify({
          access_token: "fixture-access-token-1",
          refresh_token: "fixture-refresh-token-only",
          expires_in: 3600,
          token_type: "Bearer",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (grant === "refresh_token") {
      refreshCalls += 1;
      if (forceRefreshFail) {
        return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400, headers: { "Content-Type": "application/json" } });
      }
      return new Response(
        JSON.stringify({
          access_token: `fixture-access-token-refreshed-${refreshCalls}`,
          expires_in: 3600,
          token_type: "Bearer",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    return new Response(JSON.stringify({ error: "unsupported_grant_type" }), { status: 400 });
  }

  if (url.hostname === "www.googleapis.com" && url.pathname.startsWith("/upload/session/")) {
    const sid = url.pathname.split("/").pop();
    const sess = uploadSessions.get(sid);
    if (!sess) return new Response("missing session", { status: 404 });
    const bytes = await readBodyBytes(options.body);
    const id = sess.existingDriveId || `gd_obj_${driveSeq++}`;
    const existing = driveObjects.get(id);
    driveObjects.set(id, {
      id,
      name: sess.name,
      mimeType: sess.mimeType || "application/octet-stream",
      parents: existing ? existing.parents : [sess.parentDriveId],
      bytes,
      trashed: false,
    });
    return new Response(
      JSON.stringify({ id, name: sess.name, size: String(bytes.byteLength), mimeType: sess.mimeType || "application/octet-stream" }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }

  if (url.hostname === "www.googleapis.com") {
    lastAuthTokenUsed = headers.get("Authorization") || "";
    if (!lastAuthTokenUsed.startsWith("Bearer ")) {
      return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
    }

    if (url.pathname === "/drive/v3/about") {
      return new Response(
        JSON.stringify({
          user: { emailAddress: "owner@example.com", displayName: "测试主人" },
          storageQuota: { limit: "16106127360", usage: "1073741824", usageInDrive: "536870912" },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    if (url.pathname === "/upload/drive/v3/files" && method === "POST") {
      const meta = JSON.parse(String(options.body || "{}"));
      const sid = `sess_${driveSeq++}`;
      uploadSessions.set(sid, {
        name: meta.name,
        parentDriveId: meta.parents?.[0] || "",
        existingDriveId: "",
        mimeType: meta.mimeType || headers.get("X-Upload-Content-Type") || "application/octet-stream",
        origin: headers.get("Origin") || "",
      });
      return new Response(null, {
        status: 200,
        headers: { Location: `https://www.googleapis.com/upload/session/${sid}` },
      });
    }

    if (url.pathname.startsWith("/upload/drive/v3/files/") && method === "PATCH") {
      const existingDriveId = url.pathname.split("/").pop();
      const meta = JSON.parse(String(options.body || "{}"));
      const sid = `sess_${driveSeq++}`;
      uploadSessions.set(sid, {
        name: meta.name,
        parentDriveId: "",
        existingDriveId,
        mimeType: meta.mimeType || headers.get("X-Upload-Content-Type") || "application/octet-stream",
        origin: headers.get("Origin") || "",
      });
      return new Response(null, {
        status: 200,
        headers: { Location: `https://www.googleapis.com/upload/session/${sid}` },
      });
    }

    if (url.pathname === "/drive/v3/files" && method === "GET") {
      return new Response(JSON.stringify({ files: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
    }

    if (url.pathname === "/drive/v3/files" && method === "POST") {
      const meta = JSON.parse(String(options.body || "{}"));
      const id = `gd_dir_${driveSeq++}`;
      driveObjects.set(id, {
        id,
        name: meta.name,
        mimeType: meta.mimeType,
        parents: meta.parents || [],
        bytes: new Uint8Array(0),
        trashed: false,
      });
      return new Response(JSON.stringify({ id, name: meta.name }), { status: 200, headers: { "Content-Type": "application/json" } });
    }

    if (url.pathname.startsWith("/drive/v3/files/")) {
      const targetId = decodeURIComponent(url.pathname.split("/").pop());
      const obj = driveObjects.get(targetId);
      if (method === "DELETE") {
        if (!obj) return new Response(null, { status: 404 });
        driveObjects.delete(targetId);
        // 模拟谷歌云盘删除文件夹自动级联删除直接子项
        for (const [k, v] of [...driveObjects.entries()]) {
          if (v.parents?.includes(targetId)) driveObjects.delete(k);
        }
        return new Response(null, { status: 204 });
      }
      if (method === "GET" && url.searchParams.get("alt") === "media") {
        if (forceDownloadStatus) return new Response("forced", { status: forceDownloadStatus });
        if (!obj) return new Response("not found", { status: 404 });
        return new Response(obj.bytes, {
          status: 200,
          headers: { "Content-Length": String(obj.bytes.byteLength), "Content-Type": obj.mimeType },
        });
      }
      if (method === "GET") {
        if (!obj) return new Response("not found", { status: 404 });
        return new Response(
          JSON.stringify({
            id: obj.id,
            name: obj.name,
            size: String(obj.bytes.byteLength),
            mimeType: obj.mimeType,
            parents: obj.parents,
            trashed: obj.trashed,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
    }
  }
  throw new Error(`unexpected fetch: ${method} ${url}`);
};

let checks = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  checks += 1;
}
function eq(a, b, msg) {
  assert.equal(a, b, msg);
  checks += 1;
}

async function runApi(mod, method, urlPath, { body, headers = {} } = {}) {
  const reqHeaders = new Headers(headers);
  let payload;
  if (body !== undefined && typeof body === "object" && !(body instanceof Uint8Array)) {
    if (!reqHeaders.has("Content-Type")) reqHeaders.set("Content-Type", "application/json");
    payload = JSON.stringify(body);
  } else {
    payload = body;
  }
  const request = new Request(`https://pan.ailxw.com${urlPath}`, { method, headers: reqHeaders, body: payload });
  const handler = mod["onRequest" + method[0] + method.slice(1).toLowerCase()];
  return middleware.onRequest({
    request,
    next: () => handler({ request, env }),
  });
}

// 1. 鉴权与加密保存应用凭据
eq((await runApi(gdriveAccounts, "GET", "/api/gdrive-accounts")).status, 401, "未登录不得访问谷歌账号接口");
eq(
  (await runApi(gdriveAuthStart, "POST", "/api/gdrive/auth-start", { body: {}, headers: { Cookie: adminCookie } })).status,
  400,
  "未配应用凭据前发起授权应返回 400"
);

const saveAppRes = await runApi(gdriveAccounts, "POST", "/api/gdrive-accounts", {
  body: { action: "save_app", clientId: "12345-fixture.apps.googleusercontent.com", clientSecret: "GOCSPX-FAKE-0000-TEST-ONLY" },
  headers: { Cookie: adminCookie },
});
eq(saveAppRes.status, 200, "保存谷歌应用配置应成功");
const saveAppJson = await saveAppRes.json();
eq(saveAppJson.app.configured, true, "应用配置应标记就绪");
eq(saveAppJson.app.clientSecret, undefined, "接口严禁回传应用密钥明文");
const rawAppDb = db.prepare("SELECT value FROM settings WHERE key='gdrive_oauth_app'").get().value;
ok(!rawAppDb.includes("GOCSPX-FAKE-0000-TEST-ONLY"), "数据库中的谷歌应用密钥必须加密存储");

// 2. 一键网页授权发起与双重绑定防跨站校验
const startRes = await runApi(gdriveAuthStart, "POST", "/api/gdrive/auth-start", {
  body: { mode: "new", name: "主力谷歌盘", rootFolderName: "爱搜云盘" },
  headers: { Cookie: adminCookie },
});
eq(startRes.status, 200, "发起一键网页授权应成功");
const startJson = await startRes.json();
const stateCookieFull = startRes.headers.get("Set-Cookie") || "";
ok(stateCookieFull.includes("SameSite=Lax"), "跨站顶层回调校验饼干必须为 SameSite=Lax");
ok(stateCookieFull.includes("HttpOnly"), "回调校验饼干必须含 HttpOnly");
const stateCookie = stateCookieFull.split(";")[0];

const googleAuthUrl = new URL(startJson.authUrl);
eq(googleAuthUrl.origin, "https://accounts.google.com", "授权地址应指向谷歌官方域名");
eq(googleAuthUrl.searchParams.get("scope"), "https://www.googleapis.com/auth/drive.file", "权限范围应最小化限定为本应用自建文件");
eq(googleAuthUrl.searchParams.get("access_type"), "offline", "必须申请离线刷新令牌");
eq(googleAuthUrl.searchParams.get("prompt"), "consent", "必须显式请求同意确保下发刷新令牌");
const validState = googleAuthUrl.searchParams.get("state");

// 攻击模拟：不带绑定饼干伪造回调必须被拦
const csrfCallback = await runApi(gdriveCallback, "GET", `/api/gdrive/callback?code=fake&state=${encodeURIComponent(validState)}`);
eq(csrfCallback.status, 302, "非法回调应安全重定向错误页");
ok((csrfCallback.headers.get("Location") || "").includes("gdrive_status=error"), "缺失绑定饼干必须拒绝绑定");
eq(db.prepare("SELECT COUNT(*) AS n FROM settings WHERE key LIKE 'gdrive_account:%'").get().n, 0, "非法回调不得写入任何账号");

// 正常回调（模拟跨站顶层导航：仅携带 SameSite=Lax 绑定饼干，不带 SameSite=Strict 主会话饼干）
const okCallback = await runApi(gdriveCallback, "GET", `/api/gdrive/callback?code=auth-code-1&state=${encodeURIComponent(validState)}`, {
  headers: { Cookie: stateCookie },
});
eq(okCallback.status, 302, "合法回调应 302 返回后台");
ok((okCallback.headers.get("Set-Cookie") || "").includes("Max-Age=0"), "回调完成后应立即销毁一次性绑定饼干");
const returnUrl = new URL(okCallback.headers.get("Location"));
eq(returnUrl.searchParams.get("gdrive_status"), "ok", "回调应返回绑定成功状态");
const gdSpace = returnUrl.searchParams.get("space");
ok(gdSpace.startsWith("gdrive:"), "回调应回传新空间标识");
const gdAccountId = gdSpace.slice(7);

const rawAccDb = db.prepare("SELECT value FROM settings WHERE key=?").get(`gdrive_account:${gdAccountId}`).value;
ok(!rawAccDb.includes("fixture-refresh-token-only"), "刷新令牌在数据库中必须加密存储");

// 3. 文件夹创建、小文件中转上传、覆盖保留取件码与空间强隔离
const mkDir = await runApi(folders, "POST", "/api/folder", {
  body: { path: "工具集", storage: gdSpace },
  headers: { Cookie: adminCookie },
});
eq(mkDir.status, 200, "谷歌云盘新建文件夹应成功");

const smallUrlRes = await runApi(uploadUrl, "POST", "/api/upload-url", {
  body: { path: "工具集/demo.html", storage: gdSpace, size: 22, contentType: "text/html" },
  headers: { Cookie: adminCookie },
});
eq(smallUrlRes.status, 200, "小文件获取上传入口应成功");
const smallInfo = await smallUrlRes.json();
eq(smallInfo.direct, false, "小于 80MB 应默认走边缘中转免代理通道");

const up1 = await runApi(rawUpload, "PUT", smallInfo.uploadUrl, {
  body: new TextEncoder().encode("<svg onload=alert(1)>1"),
  headers: { Cookie: adminCookie, "Content-Type": "text/html", "X-File-Size": "22" },
});
eq(up1.status, 200, "小文件中转上传到谷歌云盘应成功");
const up1Json = await up1.json();
eq(up1Json.overwritten, false, "首次上传标记应为非覆盖");
eq(up1Json.size, 22, "应记录谷歌返回的真实体积");

// 隔离性检查：默认 R2 根目录绝看不到谷歌空间文件
const defaultList = await (await runApi(files, "GET", "/api/files?storage=r2", { headers: { Cookie: adminCookie } })).json();
eq(defaultList.files.length, 0, "谷歌云盘文件不得泄露进默认对象存储空间");
const gdSubList = await (await runApi(files, "GET", `/api/files?storage=${encodeURIComponent(gdSpace)}&folder=${encodeURIComponent("工具集/")}`, { headers: { Cookie: adminCookie } })).json();
eq(gdSubList.files.length, 1, "谷歌空间子目录应准确列出上传文件");

// 生成五位取件码后执行同名覆盖，验证原编号与取件码完全保活
const shareRes = await (await runApi(share, "POST", "/api/share", {
  body: { fileId: up1Json.id, style: "count", value: 1, code: "77889" },
  headers: { Cookie: adminCookie },
})).json();
eq(shareRes.ok, true, "谷歌云盘文件生成五位取件码应成功");

const upOverwrite = await runApi(rawUpload, "PUT", smallInfo.uploadUrl, {
  body: new TextEncoder().encode("updated-new-payload-bytes"),
  headers: { Cookie: adminCookie, "Content-Type": "text/html", "X-File-Size": "25" },
});
eq(upOverwrite.status, 200, "同名覆盖上传到谷歌云盘应成功");
const upOverJson = await upOverwrite.json();
eq(upOverJson.id, up1Json.id, "覆盖上传必须保持原文件编号不变");
eq(upOverJson.overwritten, true, "覆盖上传应返回覆盖标记");
eq(upOverJson.size, 25, "覆盖后应更新为最新真实字节数");

// 4. 后台下载与五位取件码直连流式下载 + 沙盒安全头 + 故障不扣次
const adminDl = await runApi(download, "GET", `/api/download?id=${encodeURIComponent(up1Json.id)}`, {
  headers: { Cookie: adminCookie },
});
eq(adminDl.status, 200, "后台下载谷歌云盘文件应成功");
eq(adminDl.headers.get("Content-Type"), "application/octet-stream", "网页类附件必须强制转二进制下载防执行");
eq(adminDl.headers.get("Content-Security-Policy"), "default-src 'none'; sandbox", "下载头必须启用严格沙盒策略");
eq(await adminDl.text(), "updated-new-payload-bytes", "下载内容应为覆盖后的最新数据");

const ticket = await pickupTicket(env, "77889");
forceDownloadStatus = 403;
const rateLimitedPickup = await runApi(pickupDownload, "GET", `/api/pickup-download?code=77889&t=${encodeURIComponent(ticket)}`);
eq(rateLimitedPickup.status, 429, "谷歌限流时应返回 429 清晰提示");
eq(db.prepare("SELECT remaining FROM shares WHERE code='77889'").get().remaining, 1, "谷歌限流失败时绝不得误扣取件码次数");
forceDownloadStatus = 0;

const okPickup = await runApi(pickupDownload, "GET", `/api/pickup-download?code=77889&t=${encodeURIComponent(ticket)}`);
eq(okPickup.status, 200, "公开五位取件码流式下载谷歌云盘文件应成功");
eq(await okPickup.text(), "updated-new-payload-bytes", "取件码下载内容必须逐字节一致");
const exhaustedPickup = await runApi(pickupDownload, "GET", `/api/pickup-download?code=77889&t=${encodeURIComponent(ticket)}`);
eq(exhaustedPickup.status, 410, "次数耗尽后再次取件应返回 410");

// 5. 大文件（>80MB）可续传直传通道 + 防伪造父目录安全核验
const bigUrlRes = await runApi(uploadUrl, "POST", "/api/upload-url", {
  body: { path: "big-archive.zip", storage: gdSpace, size: 100 * 1024 * 1024, contentType: "application/zip" },
  headers: { Cookie: adminCookie },
});
eq(bigUrlRes.status, 200, "大文件初始化谷歌续传会话应成功");
const bigInfo = await bigUrlRes.json();
eq(bigInfo.direct, true, "超过 80MB 应自动切换谷歌可续传直传通道");
eq(bigInfo.provider, "gdrive", "大文件直传应标记谷歌提供方");
ok(bigInfo.uploadUrl.startsWith("https://www.googleapis.com/upload/session/"), "应返回谷歌可续传会话地址");

// 伪造不属于本空间隔离目录的对象编号必须被拒绝
driveObjects.set("foreign_drive_file_999", {
  id: "foreign_drive_file_999",
  name: "secret.zip",
  mimeType: "application/zip",
  parents: ["someone_else_folder"],
  bytes: new Uint8Array([1, 2, 3]),
  trashed: false,
});
const spoofComplete = await runApi(uploadComplete, "POST", "/api/upload-complete", {
  body: { path: "big-archive.zip", storage: gdSpace, driveId: "foreign_drive_file_999" },
  headers: { Cookie: adminCookie },
});
eq(spoofComplete.status, 400, "伪造跨目录谷歌对象编号必须被服务端拒绝");

// 模拟前端 PUT 到谷歌续传会话后正常回调落库
const directPut = await fetch(bigInfo.uploadUrl, { method: "PUT", body: new TextEncoder().encode("big-content-sample") });
const directPutJson = await directPut.json();
const realComplete = await runApi(uploadComplete, "POST", "/api/upload-complete", {
  body: { path: "big-archive.zip", storage: gdSpace, driveId: directPutJson.id },
  headers: { Cookie: adminCookie },
});
eq(realComplete.status, 200, "合法大文件直传回调核验应成功");
const realCompleteJson = await realComplete.json();
eq(realCompleteJson.size, 18, "大文件落库体积必须取自谷歌核验结果");

// 6. 令牌过期无感自动刷新 + 用量统计
const savedAcc = await getGdriveAccount(env, gdAccountId);
savedAcc.tokenExpiry = 1;
await saveGdriveAccount(env, savedAcc);
const usageRes = await runApi(gdriveUsage, "GET", `/api/gdrive-usage?id=${encodeURIComponent(gdAccountId)}`, {
  headers: { Cookie: adminCookie },
});
eq(usageRes.status, 200, "谷歌云盘容量统计应成功");
eq(refreshCalls, 1, "访问令牌过期后必须自动调用刷新令牌接口无感续期");
ok(lastAuthTokenUsed.includes("fixture-access-token-refreshed-1"), "续期后应立即使用新访问令牌请求接口");
const usageJson = await usageRes.json();
eq(usageJson.gdrive.ok, true, "容量统计应返回成功标志");
eq(usageJson.gdrive.objects, 2, "应准确统计本网盘隔离空间内的文件数");
eq(usageJson.gdrive.limitBytes, 16106127360, "应返回谷歌云盘真实总配额字节数");

// 6.5 纯云端定时保活接口与定时边缘函数全链路检验
// 未携带有效凭据必须返回 401
eq((await runApi(gdriveKeepalive, "POST", "/api/gdrive/keepalive", { body: {} })).status, 401, "无凭据调用保活接口必须返回 401");
eq(
  (
    await runApi(gdriveKeepalive, "POST", "/api/gdrive/keepalive", {
      body: {},
      headers: { Authorization: "Bearer wrong-keepalive-token-123456" },
    })
  ).status,
  401,
  "错误保活密钥必须返回 401"
);
eq((await keepaliveWorker.fetch()).status, 404, "定时边缘函数公网访问入口必须返回 404 隐藏");

// 正常持保活密钥触发全量保活：强制刷新令牌并探测隔离目录，写入巡检汇总
const beforeCronRefresh = refreshCalls;
const cronKeepRes = await runApi(gdriveKeepalive, "POST", "/api/gdrive/keepalive", {
  body: {},
  headers: { Authorization: `Bearer ${env.KEEPALIVE_SECRET}`, Origin: "https://pan.ailxw.com" },
});
eq(cronKeepRes.status, 200, "持有正确保活密钥触发保活接口应返回 200");
const cronKeepJson = await cronKeepRes.json();
eq(cronKeepJson.allOk, true, "定时保活应报告全部健康");
eq(cronKeepJson.trigger, "cron", "持独立密钥调用应记录为定时触发");
eq(cronKeepJson.okCount, 1, "应成功保活 1 个谷歌账号");
eq(refreshCalls, beforeCronRefresh + 1, "定时保活必须强制执行一次刷新令牌换发");

const accAfterKeep = await (await runApi(gdriveAccounts, "GET", "/api/gdrive-accounts", { headers: { Cookie: adminCookie } })).json();
eq(accAfterKeep.accounts[0].keepaliveStatus, "ok", "账号状态应记录为保活正常");
ok(accAfterKeep.accounts[0].keepaliveAt > 0, "账号应记录最近保活时间戳");
eq(accAfterKeep.keepalive.trigger, "cron", "账号列表接口应回传最近一次全量保活汇总");

// 模拟刷新令牌被撤销场景：保活应记录故障原因而不崩溃
forceRefreshFail = true;
const failKeepRes = await runApi(gdriveKeepalive, "POST", "/api/gdrive/keepalive", {
  body: {},
  headers: { Cookie: adminCookie },
});
eq(failKeepRes.status, 200, "单账号保活异常应完整返回诊断汇总");
const failKeepJson = await failKeepRes.json();
eq(failKeepJson.allOk, false, "令牌失效时保活汇总 allOk 应为 false");
eq(failKeepJson.failCount, 1, "应准确计入 1 个异常账号");
eq(failKeepJson.trigger, "manual", "管理员会话调用应记录为手动触发");
const accAfterFail = await (await runApi(gdriveAccounts, "GET", "/api/gdrive-accounts", { headers: { Cookie: adminCookie } })).json();
eq(accAfterFail.accounts[0].keepaliveStatus, "error", "令牌失效后账号状态应标为异常");
ok(accAfterFail.accounts[0].keepaliveError.includes("重新授权"), "账号异常原因应提示重新授权");
forceRefreshFail = false;

// 7. 空间非空禁删保护 + 级联删除文件与目录 + 安全移除连接
const delAccBlocked = await runApi(gdriveAccounts, "DELETE", "/api/gdrive-accounts", {
  body: { id: gdAccountId },
  headers: { Cookie: adminCookie },
});
eq(delAccBlocked.status, 409, "空间内仍有文件时必须禁止移除谷歌连接");

// 删除根目录文件和子文件夹
const gdRootList = await (await runApi(files, "GET", `/api/files?storage=${encodeURIComponent(gdSpace)}`, { headers: { Cookie: adminCookie } })).json();
for (const item of gdRootList.files) {
  const delItem = await runApi(deletion, "POST", "/api/delete", {
    body: { id: item.id },
    headers: { Cookie: adminCookie },
  });
  eq(delItem.status, 200, `删除谷歌云盘项目应成功: ${item.name}`);
}
eq(db.prepare("SELECT COUNT(*) AS n FROM shares WHERE code='77889'").get().n, 0, "删除目录后关联取件码必须全部清除");
eq(db.prepare("SELECT COUNT(*) AS n FROM gdrive_items WHERE account_id=?").get(gdAccountId).n, 0, "谷歌对象映射记录必须全部清除");

const delAccOk = await runApi(gdriveAccounts, "DELETE", "/api/gdrive-accounts", {
  body: { id: gdAccountId },
  headers: { Cookie: adminCookie },
});
eq(delAccOk.status, 200, "清空后移除谷歌云盘连接应成功");

console.log(`PASS ${checks} gdrive assertions`);
