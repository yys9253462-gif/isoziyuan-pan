import { decryptConfig, encryptConfig } from "./aws.js";
import { bytesToBase64Url, constantTimeEqual, getSessionSecret, normalizePath } from "./_lib.js";

const APP_KEY = "gdrive_oauth_app";
const ACCOUNT_PREFIX = "gdrive_account:";
const USAGE_PREFIX = "gdrive_usage:";
const KEEPALIVE_LOG_KEY = "gdrive_keepalive_last";
const STATE_COOKIE = "pan_gd_oauth";
const STATE_TTL = 600;
const FOLDER_MIME = "application/vnd.google-apps.folder";
const DRIVE_API = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD_API = "https://www.googleapis.com/upload/drive/v3";
const OAUTH_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const encoder = new TextEncoder();

// 仅申请应用自建文件与目录权限，天然隔离用户盘内原有私密资料
export const GDRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";
// 80 兆字节以内走边缘函数中转上传（免代理），超过阈值自动切浏览器可续传直传
export const GDRIVE_DIRECT_THRESHOLD = 80 * 1024 * 1024;
export const DEFAULT_ROOT_FOLDER = "爱搜云盘";

const ensuredDbs = new WeakSet();

function isLocalHttp(request) {
  if (!request?.url) return false;
  try {
    const url = new URL(request.url);
    return url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  } catch {
    return false;
  }
}

function base64UrlToString(value) {
  const normalized = String(value || "").replaceAll("-", "+").replaceAll("_", "/");
  const pad = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  const binary = atob(normalized + pad);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

async function hmacSign(value, secret) {
  if (typeof secret !== "string" || !secret.trim()) throw new Error("会话密钥未配置");
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return bytesToBase64Url(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(value))));
}

function timeoutSignal(ms = 20000) {
  return typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(ms) : undefined;
}

function escapeQueryValue(value) {
  return String(value || "").replaceAll("\\", "\\\\").replaceAll("'", "\\'");
}

export function cleanFolderLabel(value, fallback = DEFAULT_ROOT_FOLDER) {
  const cleaned = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f\\/]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
  if (!cleaned || cleaned === "." || cleaned === "..") return fallback;
  return cleaned;
}

export function gdriveDatabaseKey(accountId, path) {
  return `@gd/${accountId}/${normalizePath(path)}`;
}

export async function ensureGdriveSchema(env) {
  if (!env?.DB || ensuredDbs.has(env.DB)) return;
  try {
    await env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS gdrive_items (file_id TEXT PRIMARY KEY REFERENCES files(id) ON DELETE CASCADE, account_id TEXT NOT NULL, drive_id TEXT NOT NULL, parent_drive_id TEXT NOT NULL DEFAULT '')"
    ).run();
    await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_gdrive_items_account ON gdrive_items(account_id, drive_id)").run();
    ensuredDbs.add(env.DB);
  } catch {
    // 若数据库已提前通过迁移脚本建表则忽略
  }
}

export async function getOAuthAppConfig(env) {
  const secret = getSessionSecret(env);
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?1").bind(APP_KEY).first();
  const saved = row && secret ? await decryptConfig(row.value, secret) : null;
  if (saved?.clientId && saved?.clientSecret) {
    return {
      clientId: String(saved.clientId).trim(),
      clientSecret: String(saved.clientSecret).trim(),
      source: "db",
      configured: true,
    };
  }
  const envId = String(env?.GOOGLE_CLIENT_ID || "").trim();
  const envSecret = String(env?.GOOGLE_CLIENT_SECRET || "").trim();
  if (envId && envSecret) {
    return {
      clientId: envId,
      clientSecret: envSecret,
      source: "env",
      configured: true,
    };
  }
  return {
    clientId: String(saved?.clientId || envId || "").trim(),
    clientSecret: "",
    source: "none",
    configured: false,
  };
}

export function publicOAuthAppConfig(config) {
  return {
    configured: Boolean(config?.configured),
    source: config?.source || "none",
    clientId: config?.clientId || "",
    hasSecret: Boolean(config?.clientSecret),
  };
}

export async function saveOAuthAppConfig(env, { clientId, clientSecret }) {
  const secret = getSessionSecret(env);
  if (!secret) throw new Error("会话密钥未配置");
  const existing = await getOAuthAppConfig(env);
  const id = String(clientId || "").trim();
  const sec = String(clientSecret || "").trim() || (existing.source === "db" ? existing.clientSecret : "");
  if (!id || id.length > 200 || !/^[\w.-]+$/.test(id)) {
    throw new Error("谷歌开放平台应用编号格式无效");
  }
  if (!sec || sec.length > 200) {
    throw new Error("请填写有效的谷歌开放平台应用密钥");
  }
  const value = await encryptConfig({ clientId: id, clientSecret: sec }, secret);
  await env.DB
    .prepare("INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at")
    .bind(APP_KEY, value, Math.floor(Date.now() / 1000))
    .run();
  return { clientId: id, clientSecret: sec, source: "db", configured: true };
}

export function publicGdriveAccount(account) {
  return {
    id: account.id,
    name: account.name,
    email: account.email || "",
    displayName: account.displayName || "",
    rootFolderId: account.rootFolderId || "",
    rootFolderName: account.rootFolderName || DEFAULT_ROOT_FOLDER,
    connectedAt: Number(account.createdAt || 0),
    updatedAt: Number(account.updatedAt || 0),
    hasToken: Boolean(account.refreshToken),
    keepaliveStatus: account.keepaliveStatus || "unknown",
    keepaliveAt: Number(account.keepaliveAt || 0),
    keepaliveError: account.keepaliveError || "",
  };
}

export async function listGdriveAccounts(env) {
  const secret = getSessionSecret(env);
  const result = await env.DB.prepare("SELECT key, value FROM settings WHERE key LIKE 'gdrive_account:%' ORDER BY key").all();
  return Promise.all(
    (result.results || []).map(async (row) => {
      const account = await decryptConfig(row.value, secret);
      if (!account) throw new Error("谷歌云盘账号配置解密失败，请检查会话密钥");
      return account;
    })
  );
}

export async function getGdriveAccount(env, id) {
  if (!/^[0-9a-f-]{36}$/.test(String(id || ""))) throw new Error("谷歌云盘账号编号无效");
  const secret = getSessionSecret(env);
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?1").bind(ACCOUNT_PREFIX + id).first();
  if (!row) throw new Error("谷歌云盘空间不存在");
  const account = await decryptConfig(row.value, secret);
  if (!account) throw new Error("谷歌云盘配置解密失败");
  return account;
}

export async function saveGdriveAccount(env, account, { clearUsageCache = false } = {}) {
  const secret = getSessionSecret(env);
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    ...account,
    createdAt: Number(account.createdAt || now),
    updatedAt: now,
  };
  const value = await encryptConfig(payload, secret);
  await env.DB
    .prepare("INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at")
    .bind(ACCOUNT_PREFIX + payload.id, value, now)
    .run();
  if (clearUsageCache) {
    await env.DB.prepare("DELETE FROM settings WHERE key = ?1").bind(USAGE_PREFIX + payload.id).run();
  }
  return payload;
}

export function buildCallbackUrl(request) {
  return `${new URL(request.url).origin}/api/gdrive/callback`;
}

// 签发防跨站伪造的授权状态令牌与同站宽松一次性校验饼干（不降低管理员主会话安全等级）
export async function createOAuthState(env, request, { mode = "new", accountId = "", name = "", rootFolderName = DEFAULT_ROOT_FOLDER }) {
  const secret = getSessionSecret(env);
  const nonce = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(18)));
  const exp = Math.floor(Date.now() / 1000) + STATE_TTL;
  const body = {
    n: nonce,
    exp,
    mode: mode === "reauth" ? "reauth" : "new",
    aid: accountId || "",
    name: String(name || "").trim().slice(0, 60),
    root: cleanFolderLabel(rootFolderName, DEFAULT_ROOT_FOLDER),
  };
  const encoded = bytesToBase64Url(encoder.encode(JSON.stringify(body)));
  const sig = await hmacSign(`gdrive:state:${encoded}`, secret);
  const state = `${encoded}.${sig}`;

  const cookieSig = await hmacSign(`gdrive:cookie:${nonce}:${exp}`, secret);
  const secureFlag = isLocalHttp(request) ? "" : "; Secure";
  const cookie = `${STATE_COOKIE}=${nonce}.${exp}.${cookieSig}; Path=/api/gdrive/callback; Max-Age=${STATE_TTL}; HttpOnly${secureFlag}; SameSite=Lax`;
  return { state, cookie };
}

export function clearOAuthStateCookie(request) {
  const secureFlag = isLocalHttp(request) ? "" : "; Secure";
  return `${STATE_COOKIE}=; Path=/api/gdrive/callback; Max-Age=0; HttpOnly${secureFlag}; SameSite=Lax`;
}

export async function verifyOAuthState(env, request, stateParam) {
  const secret = getSessionSecret(env);
  if (!secret || !stateParam || typeof stateParam !== "string" || stateParam.length > 2048) return null;
  const parts = stateParam.split(".");
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const expectedSig = await hmacSign(`gdrive:state:${encoded}`, secret);
  if (!(await constantTimeEqual(sig, expectedSig))) return null;

  let body;
  try {
    body = JSON.parse(base64UrlToString(encoded));
  } catch {
    return null;
  }
  const now = Math.floor(Date.now() / 1000);
  if (!body || typeof body.n !== "string" || !Number.isSafeInteger(body.exp) || body.exp < now || body.exp > now + STATE_TTL + 60) {
    return null;
  }

  // 双重绑定校验：必须与当前浏览器发起授权时落下的校验饼干严格匹配
  const rawCookie = (request.headers.get("Cookie") || "")
    .split(";")
    .map((p) => p.trim())
    .find((p) => p.startsWith(`${STATE_COOKIE}=`))
    ?.slice(STATE_COOKIE.length + 1);
  if (!rawCookie || rawCookie.length > 256) return null;
  const cParts = rawCookie.split(".");
  if (cParts.length !== 3) return null;
  const [cNonce, cExpStr, cSig] = cParts;
  if (!/^\d{1,15}$/.test(cExpStr)) return null;
  const cExp = Number(cExpStr);
  if (cExp < now) return null;
  const expectedCookieSig = await hmacSign(`gdrive:cookie:${cNonce}:${cExpStr}`, secret);
  if (!(await constantTimeEqual(cSig, expectedCookieSig))) return null;
  if (!(await constantTimeEqual(cNonce, body.n))) return null;

  return {
    mode: body.mode === "reauth" ? "reauth" : "new",
    accountId: typeof body.aid === "string" ? body.aid : "",
    name: typeof body.name === "string" ? body.name : "",
    rootFolderName: cleanFolderLabel(body.root, DEFAULT_ROOT_FOLDER),
  };
}

export function buildGoogleAuthUrl(app, { redirectUri, state, loginHint = "" }) {
  const url = new URL(OAUTH_AUTH_URL);
  url.searchParams.set("client_id", app.clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", GDRIVE_SCOPE);
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("include_granted_scopes", "true");
  url.searchParams.set("state", state);
  if (loginHint) url.searchParams.set("login_hint", loginHint);
  return url.toString();
}

export async function exchangeAuthCode(app, { code, redirectUri }) {
  const body = new URLSearchParams({
    code: String(code || ""),
    client_id: app.clientId,
    client_secret: app.clientSecret,
    redirect_uri: redirectUri,
    grant_type: "authorization_code",
  });
  const response = await fetch(OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
    signal: timeoutSignal(15000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) {
    const desc = data.error_description || data.error || `状态码 ${response.status}`;
    throw new Error(`换取谷歌授权令牌失败（${desc}）`);
  }
  const now = Math.floor(Date.now() / 1000);
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || "",
    tokenExpiry: now + Math.max(60, Number(data.expires_in || 3500)),
  };
}

export async function getValidAccessToken(env, account, { forceRefresh = false } = {}) {
  const now = Math.floor(Date.now() / 1000);
  if (!forceRefresh && account.accessToken && Number(account.tokenExpiry || 0) - now > 120) {
    return account.accessToken;
  }
  if (!account.refreshToken) {
    throw new Error("谷歌云盘授权已失效，请在后台点击「重新授权」");
  }
  const app = await getOAuthAppConfig(env);
  if (!app.configured) {
    throw new Error("尚未配置谷歌开放平台应用编号与密钥");
  }
  const body = new URLSearchParams({
    client_id: app.clientId,
    client_secret: app.clientSecret,
    refresh_token: account.refreshToken,
    grant_type: "refresh_token",
  });
  const response = await fetch(OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
    signal: timeoutSignal(15000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) {
    if (data.error === "invalid_grant") {
      throw new Error("谷歌云盘授权已过期或被撤销，请在后台「谷歌云盘管理」点击重新授权");
    }
    throw new Error(`刷新谷歌云盘令牌失败（状态码 ${response.status}）`);
  }
  account.accessToken = data.access_token;
  if (data.refresh_token) account.refreshToken = data.refresh_token;
  account.tokenExpiry = now + Math.max(60, Number(data.expires_in || 3500));
  await saveGdriveAccount(env, account).catch(() => undefined);
  return account.accessToken;
}

export async function gdriveFetch(env, account, url, options = {}) {
  const { timeoutMs = 25000, ...rest } = options;
  const run = async (token) => {
    const headers = new Headers(rest.headers || {});
    headers.set("Authorization", `Bearer ${token}`);
    return fetch(url, {
      ...rest,
      headers,
      signal: timeoutSignal(timeoutMs),
    });
  };
  let token = await getValidAccessToken(env, account);
  let response = await run(token);
  // 若令牌提前失效且请求体可重放，自动强刷一次令牌重试
  if (response.status === 401 && (!rest.body || typeof rest.body === "string" || rest.body instanceof Uint8Array)) {
    token = await getValidAccessToken(env, account, { forceRefresh: true });
    response = await run(token);
  }
  return response;
}

export async function fetchDriveAbout(env, account) {
  const url = `${DRIVE_API}/about?fields=${encodeURIComponent("user(emailAddress,displayName),storageQuota")}`;
  const response = await gdriveFetch(env, account, url, { method: "GET" });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`读取谷歌账号信息失败（状态码 ${response.status}）`);
  }
  return {
    email: String(data?.user?.emailAddress || ""),
    displayName: String(data?.user?.displayName || ""),
    limitBytes: Number(data?.storageQuota?.limit || 0),
    totalUsageBytes: Number(data?.storageQuota?.usage || 0),
    driveUsageBytes: Number(data?.storageQuota?.usageInDrive || 0),
  };
}

export async function createDriveFolder(env, account, name, parentDriveId = "") {
  const metadata = {
    name,
    mimeType: FOLDER_MIME,
    ...(parentDriveId ? { parents: [parentDriveId] } : {}),
  };
  const response = await gdriveFetch(env, account, `${DRIVE_API}/files?fields=id,name`, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify(metadata),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.id) {
    throw new Error(`在谷歌云盘创建文件夹失败（状态码 ${response.status}）`);
  }
  return data.id;
}

// 查找或创建该空间专属的谷歌云盘隔离根目录，打上专属应用属性防串空间
export async function ensureRootFolder(env, account, folderName = DEFAULT_ROOT_FOLDER) {
  const label = cleanFolderLabel(folderName, DEFAULT_ROOT_FOLDER);
  if (account.rootFolderId) {
    const check = await gdriveFetch(
      env,
      account,
      `${DRIVE_API}/files/${encodeURIComponent(account.rootFolderId)}?fields=id,name,trashed,mimeType`,
      { method: "GET" }
    );
    if (check.ok) {
      const info = await check.json().catch(() => ({}));
      if (info.id && !info.trashed && info.mimeType === FOLDER_MIME) {
        return { id: info.id, name: info.name || label };
      }
    }
  }
  const q = `mimeType='${FOLDER_MIME}' and trashed=false and appProperties has { key='isoziyuanPan' and value='root' } and appProperties has { key='spaceId' and value='${escapeQueryValue(account.id)}' }`;
  const listRes = await gdriveFetch(env, account, `${DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=1`, {
    method: "GET",
  });
  if (listRes.ok) {
    const listData = await listRes.json().catch(() => ({}));
    if (listData?.files?.length && listData.files[0].id) {
      return { id: listData.files[0].id, name: listData.files[0].name || label };
    }
  }
  const createRes = await gdriveFetch(env, account, `${DRIVE_API}/files?fields=id,name`, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({
      name: label,
      mimeType: FOLDER_MIME,
      appProperties: {
        isoziyuanPan: "root",
        spaceId: account.id,
      },
    }),
  });
  const created = await createRes.json().catch(() => ({}));
  if (!createRes.ok || !created.id) {
    throw new Error(`创建谷歌云盘专属隔离目录失败（状态码 ${createRes.status}）`);
  }
  return { id: created.id, name: created.name || label };
}

export async function getGdriveItem(env, fileId) {
  await ensureGdriveSchema(env);
  return env.DB.prepare("SELECT * FROM gdrive_items WHERE file_id = ?1").bind(fileId).first();
}

export async function saveGdriveItem(env, { fileId, accountId, driveId, parentDriveId = "" }) {
  await ensureGdriveSchema(env);
  await env.DB
    .prepare(
      "INSERT INTO gdrive_items (file_id, account_id, drive_id, parent_drive_id) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(file_id) DO UPDATE SET drive_id=excluded.drive_id, parent_drive_id=excluded.parent_drive_id"
    )
    .bind(fileId, accountId, driveId, parentDriveId)
    .run();
}

export async function deleteGdriveItemMapping(env, fileIds) {
  await ensureGdriveSchema(env);
  for (const id of fileIds) {
    await env.DB.prepare("DELETE FROM gdrive_items WHERE file_id = ?1").bind(id).run();
  }
}

// 逐级解析目标子目录对应的谷歌文件夹编号，缺项自动补齐并写入索引
export async function resolveParentDriveId(env, account, folder) {
  await ensureGdriveSchema(env);
  const clean = normalizePath(folder || "", true);
  if (!clean) return account.rootFolderId;

  const segments = clean.split("/").filter(Boolean);
  let parentDriveId = account.rootFolderId;
  let currentPath = "";
  const storageId = `gd:${account.id}`;

  for (const seg of segments) {
    const parentFolder = currentPath;
    currentPath = `${currentPath}${seg}/`;
    const key = gdriveDatabaseKey(account.id, currentPath);
    const row = await env.DB.prepare("SELECT id, kind FROM files WHERE object_key = ?1").bind(key).first();
    if (row?.kind === "file") {
      throw new Error("上级路径为同名文件，无法继续操作");
    }
    if (row) {
      const mapping = await getGdriveItem(env, row.id);
      if (mapping?.drive_id) {
        parentDriveId = mapping.drive_id;
        continue;
      }
      const createdId = await createDriveFolder(env, account, seg, parentDriveId);
      await saveGdriveItem(env, { fileId: row.id, accountId: account.id, driveId: createdId, parentDriveId });
      parentDriveId = createdId;
    } else {
      const createdId = await createDriveFolder(env, account, seg, parentDriveId);
      const id = crypto.randomUUID();
      const now = Math.floor(Date.now() / 1000);
      await env.DB
        .prepare(
          "INSERT INTO files (id, storage, object_key, name, folder, kind, size, content_type, created_at, updated_at, storage_id) VALUES (?1, 'r2', ?2, ?3, ?4, 'folder', 0, 'application/x-directory', ?5, ?5, ?6)"
        )
        .bind(id, key, seg, parentFolder, now, storageId)
        .run();
      await saveGdriveItem(env, { fileId: id, accountId: account.id, driveId: createdId, parentDriveId });
      parentDriveId = createdId;
    }
  }
  return parentDriveId;
}

export async function initResumableUpload(env, account, { name, parentDriveId, existingDriveId = "", contentType = "application/octet-stream", origin = "" }) {
  const isOverwrite = Boolean(existingDriveId);
  const url = isOverwrite
    ? `${DRIVE_UPLOAD_API}/files/${encodeURIComponent(existingDriveId)}?uploadType=resumable&fields=id,name,size,mimeType,parents`
    : `${DRIVE_UPLOAD_API}/files?uploadType=resumable&fields=id,name,size,mimeType,parents`;
  const metadata = isOverwrite ? { name, mimeType: contentType } : { name, parents: [parentDriveId], mimeType: contentType };
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "X-Upload-Content-Type": contentType,
  };
  if (origin) headers.Origin = origin;

  const response = await gdriveFetch(env, account, url, {
    method: isOverwrite ? "PATCH" : "POST",
    headers,
    body: JSON.stringify(metadata),
    timeoutMs: 20000,
  });
  const location = response.headers.get("Location") || response.headers.get("location");
  if (!response.ok || !location) {
    throw new Error(`初始化谷歌云盘上传会话失败（状态码 ${response.status}）`);
  }
  return location;
}

export async function streamUploadToDrive(env, account, { name, parentDriveId, existingDriveId = "", contentType = "application/octet-stream", body, contentLength = null }) {
  const sessionUrl = await initResumableUpload(env, account, {
    name,
    parentDriveId,
    existingDriveId,
    contentType,
  });
  const headers = { "Content-Type": contentType };
  if (Number.isSafeInteger(contentLength) && contentLength >= 0) {
    headers["Content-Length"] = String(contentLength);
  }
  const putRes = await fetch(sessionUrl, {
    method: "PUT",
    headers,
    body,
    ...(body && typeof body.getReader === "function" ? { duplex: "half" } : {}),
    signal: timeoutSignal(120000),
  });
  const data = await putRes.json().catch(() => ({}));
  if (!putRes.ok || !data.id) {
    throw new Error(`文件写入谷歌云盘失败（状态码 ${putRes.status}）`);
  }
  const realSize = Number(data.size);
  return {
    driveId: data.id,
    size: Number.isSafeInteger(realSize) && realSize >= 0 ? realSize : Number(contentLength || 0),
    mimeType: data.mimeType || contentType,
  };
}

// 浏览器大文件直传完成后的服务端权威核验：防止伪造对象编号或跨目录挂载
export async function verifyDriveFile(env, account, driveId, expectedParentDriveId) {
  const id = String(driveId || "").trim();
  if (!id || id.length > 160 || !/^[A-Za-z0-9_-]+$/.test(id)) {
    throw new Error("谷歌云盘对象编号无效");
  }
  const url = `${DRIVE_API}/files/${encodeURIComponent(id)}?fields=${encodeURIComponent("id,name,size,mimeType,parents,trashed")}`;
  const response = await gdriveFetch(env, account, url, { method: "GET" });
  if (!response.ok) {
    throw new Error("谷歌云盘未找到已上传的文件");
  }
  const info = await response.json().catch(() => ({}));
  if (!info.id || info.trashed) {
    throw new Error("谷歌云盘文件不存在或已进入回收站");
  }
  const parents = Array.isArray(info.parents) ? info.parents : [];
  if (expectedParentDriveId && !parents.includes(expectedParentDriveId)) {
    throw new Error("上传对象与目标隔离目录不匹配");
  }
  const size = Number(info.size);
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new Error("无法确认谷歌云盘文件体积");
  }
  return {
    driveId: info.id,
    size,
    mimeType: info.mimeType || "application/octet-stream",
  };
}

export async function downloadDriveFile(env, account, driveId, rangeHeader = "") {
  const url = `${DRIVE_API}/files/${encodeURIComponent(driveId)}?alt=media`;
  const headers = {};
  if (rangeHeader) headers.Range = rangeHeader;
  const response = await gdriveFetch(env, account, url, {
    method: "GET",
    headers,
    timeoutMs: 60000,
  });
  return response;
}

export async function deleteDriveItem(env, account, driveId) {
  if (!driveId) return;
  const url = `${DRIVE_API}/files/${encodeURIComponent(driveId)}`;
  const response = await gdriveFetch(env, account, url, { method: "DELETE" });
  if (response.status === 404) return;
  if (!response.ok) {
    throw new Error(`删除谷歌云盘对象失败（状态码 ${response.status}）`);
  }
}

export async function scanGdriveUsage(env, account) {
  const [about, local] = await Promise.all([
    fetchDriveAbout(env, account),
    env.DB.prepare("SELECT COUNT(*) AS objects, COALESCE(SUM(size), 0) AS bytes FROM files WHERE storage = 'r2' AND storage_id = ?1 AND kind = 'file'")
      .bind(`gd:${account.id}`)
      .first(),
  ]);
  return {
    email: about.email || account.email || "",
    rootFolderName: account.rootFolderName || DEFAULT_ROOT_FOLDER,
    limitBytes: about.limitBytes,
    bytes: about.totalUsageBytes,
    driveBytes: about.driveUsageBytes,
    panBytes: Number(local?.bytes || 0),
    objects: Number(local?.objects || 0),
  };
}

// 读取最近一次全量保活巡检汇总（不含任何密钥或令牌）
export async function readKeepaliveSummary(env) {
  try {
    const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?1").bind(KEEPALIVE_LOG_KEY).first();
    if (!row?.value) return null;
    return JSON.parse(row.value);
  } catch {
    return null;
  }
}

// 对全部或指定谷歌云盘账号强制用刷新令牌换发新令牌并探测隔离目录健康，持续重置谷歌闲置回收计时器
export async function keepaliveGdriveAccounts(env, { accountId = "", trigger = "cron" } = {}) {
  await ensureGdriveSchema(env);
  const now = Math.floor(Date.now() / 1000);
  const accounts = accountId ? [await getGdriveAccount(env, accountId)] : await listGdriveAccounts(env);
  const results = [];
  let okCount = 0;
  let failCount = 0;

  for (const account of accounts) {
    const item = {
      id: account.id,
      name: account.name,
      email: account.email || "",
      ok: false,
      checkedAt: now,
      error: "",
    };
    try {
      await getValidAccessToken(env, account, { forceRefresh: true });
      const about = await fetchDriveAbout(env, account);
      if (about.email) account.email = about.email;
      if (about.displayName) account.displayName = about.displayName;
      if (account.rootFolderId) {
        const rootCheck = await gdriveFetch(
          env,
          account,
          `${DRIVE_API}/files/${encodeURIComponent(account.rootFolderId)}?fields=id,name,trashed,mimeType`,
          { method: "GET" }
        );
        if (!rootCheck.ok) {
          throw new Error(`专属隔离目录不可访问（状态码 ${rootCheck.status}）`);
        }
        const rootInfo = await rootCheck.json().catch(() => ({}));
        if (!rootInfo.id || rootInfo.trashed || rootInfo.mimeType !== FOLDER_MIME) {
          throw new Error("专属隔离目录已被移入回收站或删除，请检查谷歌云盘");
        }
      }
      account.keepaliveStatus = "ok";
      account.keepaliveAt = now;
      account.keepaliveError = "";
      await saveGdriveAccount(env, account);
      item.ok = true;
      item.email = account.email || item.email;
      okCount += 1;
    } catch (error) {
      const msg = String(error?.message || "谷歌云盘保活续期失败").slice(0, 160);
      account.keepaliveStatus = "error";
      account.keepaliveAt = now;
      account.keepaliveError = msg;
      await saveGdriveAccount(env, account).catch(() => undefined);
      item.error = msg;
      failCount += 1;
    }
    results.push(item);
  }

  const summary = {
    at: now,
    trigger: String(trigger || "cron").slice(0, 32),
    total: accounts.length,
    okCount,
    failCount,
    allOk: failCount === 0,
    results,
  };
  if (!accountId) {
    await env.DB
      .prepare("INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at")
      .bind(KEEPALIVE_LOG_KEY, JSON.stringify(summary), now)
      .run()
      .catch(() => undefined);
  }
  return summary;
}
