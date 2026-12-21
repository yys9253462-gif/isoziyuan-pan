import { errorResponse, json, safeContentDisposition, safeDownloadHeaders, verifyPickupTicket } from "../_lib.js";
import { presignedUrl } from "../aws.js";
import { getAwsConfig, reserveAwsTransfer } from "../storage.js";
import { gdriveAccountIdFromStorageId, isGdriveStorageId, remoteDownload } from "../r2-accounts.js";
import { downloadDriveFile, getGdriveAccount, getGdriveItem } from "../gdrive.js";

function redirectDownload(location) {
  return new Response(null, {
    status: 302,
    headers: {
      Location: location,
      "Cache-Control": "private, no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export async function onRequestGet({ request, env }) {
  const params = new URL(request.url).searchParams;
  const code = params.get("code")?.trim() || "";
  if (!/^\d{5}$/.test(code)) return json({ error: "取件码无效" }, 400);
  if (!(await verifyPickupTicket(env, code, params.get("t")))) {
    return json({ error: "下载链接已失效，请重新打开取件页" }, 403);
  }
  try {
    const row = await env.DB
      .prepare(
        "SELECT shares.*, files.name, files.size, files.storage, files.storage_id, files.content_type, files.object_key FROM shares JOIN files ON files.id = shares.file_id WHERE shares.code = ?1 AND files.kind = 'file'"
      )
      .bind(code)
      .first();
    const now = Math.floor(Date.now() / 1000);
    if (!row || (row.expires_at && Number(row.expires_at) < now)) return json({ error: "取件码无效或已过期" }, 404);
    if (row.remaining !== null && Number(row.remaining) <= 0) return json({ error: "下载次数已用完" }, 410);

    let remoteUrl = null;
    let awsUrl = null;
    let nativeObject = null;
    let gdriveStream = null;

    if (isGdriveStorageId(row.storage_id)) {
      const account = await getGdriveAccount(env, gdriveAccountIdFromStorageId(row.storage_id));
      const item = await getGdriveItem(env, row.file_id);
      if (!item?.drive_id) return json({ error: "分享的文件已被删除" }, 404);
      const upstream = await downloadDriveFile(env, account, item.drive_id, request.headers.get("Range") || "");
      if (upstream.status === 404) return json({ error: "分享的文件已被删除" }, 404);
      if (upstream.status === 403 || upstream.status === 429) {
        return json({ error: "谷歌云盘当前下载频次受限，请稍后重试" }, 429);
      }
      if (upstream.status !== 200 && upstream.status !== 206) {
        throw new Error(`谷歌云盘下载失败（状态码 ${upstream.status}）`);
      }
      gdriveStream = upstream;
    } else if (row.storage_id) {
      remoteUrl = await remoteDownload(env, row);
    } else if (row.storage === "aws") {
      const config = await getAwsConfig(env);
      if (!config.enabled || !(await reserveAwsTransfer(env, config, row.size))) {
        return json({ error: "外部对象储存本月下载流量已用完或未启用" }, 429);
      }
      awsUrl = await presignedUrl(config, "GET", row.object_key, {
        expires: 900,
        query: { "response-content-disposition": safeContentDisposition(row.name) },
      });
    } else {
      nativeObject = await env.R2.get(row.object_key);
      if (!nativeObject) return json({ error: "分享的文件已被删除" }, 404);
    }

    // 原子扣减次数并复核有效期，杜绝过期或超限竞态
    const update = await env.DB
      .prepare(
        "UPDATE shares SET remaining = CASE WHEN remaining IS NULL THEN NULL ELSE remaining - 1 END, downloads = downloads + 1 WHERE code = ?1 AND (remaining IS NULL OR remaining > 0) AND (expires_at = 0 OR expires_at >= ?2)"
      )
      .bind(code, Math.floor(Date.now() / 1000))
      .run();
    if (!update.meta?.changes) {
      await nativeObject?.body?.cancel?.().catch?.(() => undefined);
      await gdriveStream?.body?.cancel?.().catch?.(() => undefined);
      return json({ error: "下载次数已用完或链接已过期" }, 410);
    }

    if (gdriveStream) {
      const upstreamLen = Number(gdriveStream.headers.get("Content-Length"));
      const finalSize = Number.isSafeInteger(upstreamLen) && upstreamLen >= 0 ? upstreamLen : row.size;
      const headers = new Headers(safeDownloadHeaders(row.name, row.content_type, finalSize));
      const contentRange = gdriveStream.headers.get("Content-Range");
      if (gdriveStream.status === 206 && contentRange) headers.set("Content-Range", contentRange);
      headers.set("Accept-Ranges", "bytes");
      return new Response(gdriveStream.body, { status: gdriveStream.status, headers });
    }
    if (remoteUrl) return redirectDownload(remoteUrl);
    if (awsUrl) return redirectDownload(awsUrl);
    const size = Number.isSafeInteger(nativeObject.size) ? nativeObject.size : row.size;
    return new Response(nativeObject.body, { headers: safeDownloadHeaders(row.name, row.content_type, size) });
  } catch (error) {
    return errorResponse(error, "下载失败");
  }
}
