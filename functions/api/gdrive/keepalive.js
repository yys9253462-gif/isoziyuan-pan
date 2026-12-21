import { constantTimeEqual, isAdmin, json } from "../../_lib.js";
import { keepaliveGdriveAccounts } from "../../gdrive.js";

// 支持管理员后台手动一键自检，也支持云端定时任务携带独立保活密钥免登录触发
async function isAuthorizedKeepalive(request, env) {
  if (await isAdmin(request, env)) return { ok: true, trigger: "manual" };
  const secret = typeof env?.KEEPALIVE_SECRET === "string" ? env.KEEPALIVE_SECRET.trim() : "";
  if (!secret || secret.length < 16) return { ok: false, trigger: "" };
  const auth = String(request.headers.get("Authorization") || "").trim();
  if (!auth.startsWith("Bearer ")) return { ok: false, trigger: "" };
  const token = auth.slice(7).trim();
  if (!token) return { ok: false, trigger: "" };
  const matched = await constantTimeEqual(token, secret);
  return { ok: matched, trigger: matched ? "cron" : "" };
}

export async function onRequestPost({ request, env }) {
  const auth = await isAuthorizedKeepalive(request, env);
  if (!auth.ok) {
    return json({ error: "未授权执行谷歌云盘保活巡检" }, 401);
  }
  const data = await request.json().catch(() => ({}));
  const accountId = typeof data?.accountId === "string" ? data.accountId.trim() : "";
  try {
    const summary = await keepaliveGdriveAccounts(env, {
      accountId,
      trigger: auth.trigger,
    });
    return json({ ok: summary.allOk, ...summary }, 200);
  } catch (error) {
    console.error(JSON.stringify({ scope: "gdrive:keepalive", error: String(error?.message || error) }));
    return json({ error: error.message || "执行谷歌云盘保活巡检失败" }, 400);
  }
}
