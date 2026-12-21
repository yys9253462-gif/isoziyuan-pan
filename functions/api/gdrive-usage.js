import { isAdmin, json, requireAdmin } from "../_lib.js";
import { getGdriveAccount, scanGdriveUsage } from "../gdrive.js";
import { USAGE_TTL } from "../storage.js";

export async function onRequestGet({ request, env }) {
  const denied = requireAdmin(await isAdmin(request, env));
  if (denied) return denied;
  const url = new URL(request.url);
  try {
    const account = await getGdriveAccount(env, url.searchParams.get("id"));
    const key = `gdrive_usage:${account.id}`;
    const saved = await env.DB.prepare("SELECT value FROM settings WHERE key = ?1").bind(key).first();
    let previous = null;
    if (saved?.value) {
      try {
        previous = JSON.parse(saved.value);
      } catch {
        previous = null;
      }
    }
    const now = Math.floor(Date.now() / 1000);
    if (previous && url.searchParams.get("refresh") !== "1" && now - Number(previous.at || 0) < USAGE_TTL) {
      return json({ ...previous, cached: true });
    }
    try {
      const stats = await scanGdriveUsage(env, account);
      const payload = { at: now, gdrive: { ok: true, ...stats } };
      await env.DB
        .prepare("INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at")
        .bind(key, JSON.stringify(payload), now)
        .run();
      return json({ ...payload, cached: false });
    } catch (error) {
      console.error(JSON.stringify({ scope: "gdrive-usage", error: String(error?.message || error) }));
      const friendly = String(error?.message || "").includes("重新授权")
        ? error.message
        : "谷歌云盘容量统计失败，请检查授权状态";
      return json({
        ...previous,
        gdrive: { ...previous?.gdrive, ok: false, stale: Boolean(previous), error: friendly },
        cached: false,
      });
    }
  } catch {
    return json({ error: "无法读取谷歌云盘容量" }, 400);
  }
}
