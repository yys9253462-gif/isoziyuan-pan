import { isAdmin, json, requireAdmin } from "../../_lib.js";
import {
  DEFAULT_ROOT_FOLDER,
  buildCallbackUrl,
  buildGoogleAuthUrl,
  cleanFolderLabel,
  createOAuthState,
  getGdriveAccount,
  getOAuthAppConfig,
} from "../../gdrive.js";

export async function onRequestPost({ request, env }) {
  const denied = requireAdmin(await isAdmin(request, env));
  if (denied) return denied;
  const data = await request.json().catch(() => ({}));

  try {
    const app = await getOAuthAppConfig(env);
    if (!app.configured) {
      return json({ error: "请先填写并保存谷歌开放平台的应用编号与应用密钥" }, 400);
    }

    const mode = data.mode === "reauth" ? "reauth" : "new";
    let accountId = "";
    let name = String(data.name || "").trim().slice(0, 60);
    let rootFolderName = cleanFolderLabel(data.rootFolderName, DEFAULT_ROOT_FOLDER);
    let loginHint = "";

    if (mode === "reauth") {
      const existing = await getGdriveAccount(env, String(data.accountId || ""));
      accountId = existing.id;
      name = name || existing.name;
      rootFolderName = existing.rootFolderName || DEFAULT_ROOT_FOLDER;
      loginHint = existing.email || "";
    }

    const redirectUri = buildCallbackUrl(request);
    const { state, cookie } = await createOAuthState(env, request, {
      mode,
      accountId,
      name,
      rootFolderName,
    });
    const authUrl = buildGoogleAuthUrl(app, { redirectUri, state, loginHint });
    return json(
      { ok: true, authUrl },
      200,
      { "Set-Cookie": cookie }
    );
  } catch (error) {
    console.error(JSON.stringify({ scope: "gdrive:auth-start", error: String(error?.message || error) }));
    return json({ error: error.message || "无法发起谷歌云盘授权" }, 400);
  }
}
