import {
  DEFAULT_ROOT_FOLDER,
  buildCallbackUrl,
  clearOAuthStateCookie,
  ensureGdriveSchema,
  ensureRootFolder,
  exchangeAuthCode,
  fetchDriveAbout,
  getGdriveAccount,
  getOAuthAppConfig,
  listGdriveAccounts,
  saveGdriveAccount,
  verifyOAuthState,
} from "../../gdrive.js";

function redirectAdmin(request, params, clearCookie) {
  const url = new URL("/admin.html", new URL(request.url).origin);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  }
  return new Response(null, {
    status: 302,
    headers: {
      Location: url.toString(),
      "Set-Cookie": clearCookie,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
}

export async function onRequestGet({ request, env }) {
  const clearCookie = clearOAuthStateCookie(request);
  const url = new URL(request.url);
  const oauthError = url.searchParams.get("error");
  const code = url.searchParams.get("code") || "";
  const stateParam = url.searchParams.get("state") || "";

  if (oauthError) {
    const msg = oauthError === "access_denied" ? "已取消谷歌云盘授权" : "谷歌授权未完成，请重试";
    return redirectAdmin(request, { gdrive_status: "error", gdrive_msg: msg }, clearCookie);
  }

  const verified = await verifyOAuthState(env, request, stateParam);
  if (!verified || !code) {
    return redirectAdmin(
      request,
      { gdrive_status: "error", gdrive_msg: "授权校验已失效或来源不匹配，请从后台重新点击授权按钮" },
      clearCookie
    );
  }

  try {
    await ensureGdriveSchema(env);
    const app = await getOAuthAppConfig(env);
    if (!app.configured) {
      return redirectAdmin(request, { gdrive_status: "error", gdrive_msg: "谷歌开放平台应用配置已缺失" }, clearCookie);
    }

    const tokens = await exchangeAuthCode(app, { code, redirectUri: buildCallbackUrl(request) });
    const tempAccount = {
      id: verified.accountId || crypto.randomUUID(),
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      tokenExpiry: tokens.tokenExpiry,
      keepaliveStatus: "ok",
      keepaliveAt: Math.floor(Date.now() / 1000),
      keepaliveError: "",
    };
    const about = await fetchDriveAbout(env, tempAccount);
    const email = (about.email || "").trim().toLowerCase();

    if (verified.mode === "reauth" && verified.accountId) {
      const existing = await getGdriveAccount(env, verified.accountId);
      if (existing.email && email && existing.email.toLowerCase() !== email) {
        return redirectAdmin(
          request,
          { gdrive_status: "error", gdrive_msg: `重新授权所选谷歌账号与原绑定账号（${existing.email}）不一致，请选用原账号` },
          clearCookie
        );
      }
      const nextRefresh = tokens.refreshToken || existing.refreshToken;
      if (!nextRefresh) {
        return redirectAdmin(request, { gdrive_status: "error", gdrive_msg: "谷歌未返回长期刷新令牌，请重试授权" }, clearCookie);
      }
      existing.accessToken = tokens.accessToken;
      existing.refreshToken = nextRefresh;
      existing.tokenExpiry = tokens.tokenExpiry;
      existing.email = about.email || existing.email;
      existing.displayName = about.displayName || existing.displayName;
      existing.keepaliveStatus = "ok";
      existing.keepaliveAt = Math.floor(Date.now() / 1000);
      existing.keepaliveError = "";
      const root = await ensureRootFolder(env, existing, existing.rootFolderName || DEFAULT_ROOT_FOLDER);
      existing.rootFolderId = root.id;
      existing.rootFolderName = root.name;
      await saveGdriveAccount(env, existing, { clearUsageCache: true });
      return redirectAdmin(
        request,
        {
          gdrive_status: "ok",
          space: `gdrive:${existing.id}`,
          gdrive_msg: `已重新授权谷歌云盘「${existing.name}」`,
        },
        clearCookie
      );
    }

    if (!tokens.refreshToken) {
      return redirectAdmin(
        request,
        { gdrive_status: "error", gdrive_msg: "谷歌未下发长期刷新令牌，请在谷歌账号第三方权限中移除旧授权后重试" },
        clearCookie
      );
    }

    // 若同邮箱与同隔离目录已连接过，则原地续签刷新令牌避免重复挂出同一空间
    const all = await listGdriveAccounts(env);
    const same = email
      ? all.find(
          (a) =>
            String(a.email || "").toLowerCase() === email &&
            String(a.rootFolderName || DEFAULT_ROOT_FOLDER) === verified.rootFolderName
        )
      : null;

    if (same) {
      same.accessToken = tokens.accessToken;
      same.refreshToken = tokens.refreshToken;
      same.tokenExpiry = tokens.tokenExpiry;
      same.keepaliveStatus = "ok";
      same.keepaliveAt = Math.floor(Date.now() / 1000);
      same.keepaliveError = "";
      if (verified.name) same.name = verified.name;
      same.displayName = about.displayName || same.displayName;
      const root = await ensureRootFolder(env, same, same.rootFolderName || verified.rootFolderName);
      same.rootFolderId = root.id;
      same.rootFolderName = root.name;
      await saveGdriveAccount(env, same, { clearUsageCache: true });
      return redirectAdmin(
        request,
        {
          gdrive_status: "ok",
          space: `gdrive:${same.id}`,
          gdrive_msg: `谷歌云盘「${same.name}」已刷新授权并保持原有文件与取件码不变`,
        },
        clearCookie
      );
    }

    const account = {
      id: crypto.randomUUID(),
      name: verified.name || (about.email ? `谷歌云盘 (${about.email.split("@")[0]})` : "谷歌云盘"),
      email: about.email || "",
      displayName: about.displayName || "",
      rootFolderId: "",
      rootFolderName: verified.rootFolderName || DEFAULT_ROOT_FOLDER,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      tokenExpiry: tokens.tokenExpiry,
      keepaliveStatus: "ok",
      keepaliveAt: Math.floor(Date.now() / 1000),
      keepaliveError: "",
    };
    const root = await ensureRootFolder(env, account, account.rootFolderName);
    account.rootFolderId = root.id;
    account.rootFolderName = root.name;
    await saveGdriveAccount(env, account, { clearUsageCache: true });
    return redirectAdmin(
      request,
      {
        gdrive_status: "ok",
        space: `gdrive:${account.id}`,
        gdrive_msg: `已绑定谷歌云盘「${account.name}」，专属隔离目录：${account.rootFolderName}`,
      },
      clearCookie
    );
  } catch (error) {
    console.error(JSON.stringify({ scope: "gdrive:callback", error: String(error?.message || error) }));
    return redirectAdmin(
      request,
      { gdrive_status: "error", gdrive_msg: "绑定谷歌云盘失败，请核对应用编号、密钥与回调地址后重试" },
      clearCookie
    );
  }
}
