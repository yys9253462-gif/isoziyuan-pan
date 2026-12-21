import { isAdmin, json, requireAdmin } from "../_lib.js";
import {
  buildCallbackUrl,
  ensureGdriveSchema,
  getGdriveAccount,
  getOAuthAppConfig,
  listGdriveAccounts,
  publicGdriveAccount,
  publicOAuthAppConfig,
  readKeepaliveSummary,
  saveGdriveAccount,
  saveOAuthAppConfig,
} from "../gdrive.js";

export async function onRequestGet({ request, env }) {
  const denied = requireAdmin(await isAdmin(request, env));
  if (denied) return denied;
  try {
    await ensureGdriveSchema(env);
    const [app, accounts, keepalive] = await Promise.all([
      getOAuthAppConfig(env),
      listGdriveAccounts(env),
      readKeepaliveSummary(env),
    ]);
    return json({
      app: publicOAuthAppConfig(app),
      callbackUrl: buildCallbackUrl(request),
      accounts: accounts.map(publicGdriveAccount),
      keepalive,
    });
  } catch (error) {
    console.error(JSON.stringify({ scope: "gdrive-accounts:get", error: String(error?.message || error) }));
    return json({ error: "无法读取谷歌云盘账号配置" }, 500);
  }
}

export async function onRequestPost({ request, env }) {
  const denied = requireAdmin(await isAdmin(request, env));
  if (denied) return denied;
  const data = await request.json().catch(() => ({}));
  const action = String(data.action || "").trim();

  if (action === "save_app") {
    try {
      const saved = await saveOAuthAppConfig(env, {
        clientId: data.clientId,
        clientSecret: data.clientSecret,
      });
      return json({ ok: true, app: publicOAuthAppConfig(saved) });
    } catch (error) {
      return json({ error: error.message || "保存谷歌开放平台应用配置失败" }, 400);
    }
  }

  if (action === "update_account") {
    try {
      const account = await getGdriveAccount(env, String(data.id || ""));
      const name = String(data.name || "").trim().slice(0, 60);
      if (!name) return json({ error: "请输入空间名称" }, 400);
      account.name = name;
      const saved = await saveGdriveAccount(env, account);
      return json({ ok: true, account: publicGdriveAccount(saved) });
    } catch (error) {
      return json({ error: error.message || "更新谷歌云盘空间信息失败" }, 400);
    }
  }

  return json({ error: "不支持的操作类型" }, 400);
}

export async function onRequestDelete({ request, env }) {
  const denied = requireAdmin(await isAdmin(request, env));
  if (denied) return denied;
  const data = await request.json().catch(() => ({}));
  try {
    const account = await getGdriveAccount(env, String(data.id || ""));
    const row = await env.DB.prepare("SELECT COUNT(*) AS count FROM files WHERE storage = 'r2' AND storage_id = ?1")
      .bind(`gd:${account.id}`)
      .first();
    if (Number(row?.count || 0) > 0) {
      return json({ error: "该谷歌云盘空间内仍有文件或文件夹，请先清空后再移除连接" }, 409);
    }
    await env.DB
      .prepare("DELETE FROM settings WHERE key IN (?1, ?2)")
      .bind(`gdrive_account:${account.id}`, `gdrive_usage:${account.id}`)
      .run();
    return json({ ok: true });
  } catch (error) {
    console.error(JSON.stringify({ scope: "gdrive-accounts:delete", error: String(error?.message || error) }));
    return json({ error: "移除谷歌云盘连接失败" }, 400);
  }
}
