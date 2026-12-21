import { errorResponse, isAdmin, json, requireAdmin, safeContentDisposition, safeDownloadHeaders } from "../_lib.js";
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
  const denied = requireAdmin(await isAdmin(request, env));
  if (denied) return denied;
  const id = String(new URL(request.url).searchParams.get("id") || "").trim();
  if (!id || id.length > 128) return json({ error: "文件不存在" }, 400);
  try {
    const row = await env.DB.prepare("SELECT * FROM files WHERE id = ?1 AND kind = 'file'").bind(id).first();
    if (!row) return json({ error: "文件不存在" }, 404);
    if (isGdriveStorageId(row.storage_id)) {
      const account = await getGdriveAccount(env, gdriveAccountIdFromStorageId(row.storage_id));
      const item = await getGdriveItem(env, row.id);
      if (!item?.drive_id) return json({ error: "文件记录缺失或已删除" }, 404);
      const upstream = await downloadDriveFile(env, account, item.drive_id, request.headers.get("Range") || "");
      if (upstream.status === 404) return json({ error: "文件在谷歌云盘已被删除" }, 404);
      if (upstream.status === 403 || upstream.status === 429) {
        return json({ error: "谷歌云盘当前下载频次受限，请稍后重试" }, 429);
      }
      if (upstream.status !== 200 && upstream.status !== 206) {
        throw new Error(`谷歌云盘下载失败（状态码 ${upstream.status}）`);
      }
      const upstreamLen = Number(upstream.headers.get("Content-Length"));
      const finalSize = Number.isSafeInteger(upstreamLen) && upstreamLen >= 0 ? upstreamLen : row.size;
      const headers = new Headers(safeDownloadHeaders(row.name, row.content_type, finalSize));
      const contentRange = upstream.headers.get("Content-Range");
      if (upstream.status === 206 && contentRange) headers.set("Content-Range", contentRange);
      headers.set("Accept-Ranges", "bytes");
      return new Response(upstream.body, { status: upstream.status, headers });
    }
    if (row.storage_id) return redirectDownload(await remoteDownload(env, row));
    if (row.storage === "aws") {
      const config = await getAwsConfig(env);
      if (!config.enabled || !(await reserveAwsTransfer(env, config, row.size))) {
        return json({ error: "外部对象储存本月下载流量已用完或未启用" }, 429);
      }
      const target = await presignedUrl(config, "GET", row.object_key, {
        expires: 900,
        query: { "response-content-disposition": safeContentDisposition(row.name) },
      });
      return redirectDownload(target);
    }
    const object = await env.R2.get(row.object_key);
    if (!object) return json({ error: "文件已被删除" }, 404);
    const size = Number.isSafeInteger(object.size) ? object.size : row.size;
    return new Response(object.body, { headers: safeDownloadHeaders(row.name, row.content_type, size) });
  } catch (error) {
    return errorResponse(error, "下载失败");
  }
}
