import { errorResponse, filePayload, isAdmin, json, requireAdmin, validateSafePath } from "../_lib.js";
import { parseStorage } from "../r2-accounts.js";

// 严格白名单映射排序子句，默认按最近上传或更新倒序且文件夹置顶，杜绝语句拼接注入
const SORT_CLAUSES = {
  "updated:desc": "kind DESC, updated_at DESC, created_at DESC, name COLLATE NOCASE ASC",
  "updated:asc": "kind DESC, updated_at ASC, created_at ASC, name COLLATE NOCASE ASC",
  "created:desc": "kind DESC, created_at DESC, updated_at DESC, name COLLATE NOCASE ASC",
  "created:asc": "kind DESC, created_at ASC, updated_at ASC, name COLLATE NOCASE ASC",
  "name:asc": "kind DESC, name COLLATE NOCASE ASC, updated_at DESC",
  "name:desc": "kind DESC, name COLLATE NOCASE DESC, updated_at DESC",
  "size:desc": "kind DESC, size DESC, updated_at DESC, name COLLATE NOCASE ASC",
  "size:asc": "kind DESC, size ASC, updated_at DESC, name COLLATE NOCASE ASC",
};

function resolveSortClause(rawSort, rawOrder) {
  const sort = String(rawSort || "updated").toLowerCase();
  const defaultOrder = sort === "name" ? "asc" : "desc";
  const order = rawOrder ? String(rawOrder).toLowerCase() : defaultOrder;
  return SORT_CLAUSES[`${sort}:${order}`] || SORT_CLAUSES["updated:desc"];
}

export async function onRequestGet({ request, env }) {
  const denied = requireAdmin(await isAdmin(request, env));
  if (denied) return denied;
  const searchParams = new URL(request.url).searchParams;
  const rawFolder = searchParams.get("folder");
  const folder = validateSafePath(rawFolder, { folder: true, allowEmpty: true });
  if (folder === null) return json({ error: "文件夹路径无效" }, 400);
  let space;
  try {
    space = parseStorage(searchParams.get("storage") || "r2");
  } catch {
    return json({ error: "存储空间无效" }, 400);
  }
  const orderBy = resolveSortClause(searchParams.get("sort"), searchParams.get("order"));
  try {
    const { storage, storageId } = space;
    const result = await env.DB
      .prepare(
        `SELECT files.*, (SELECT COUNT(*) FROM shares WHERE file_id=files.id) AS share_count, (SELECT COUNT(*) FROM shares WHERE file_id=files.id AND (expires_at=0 OR expires_at>=?4) AND (remaining IS NULL OR remaining>0)) AS share_active, (SELECT SUM(downloads) FROM shares WHERE file_id=files.id) AS share_downloads FROM files WHERE storage = ?1 AND folder = ?2 AND storage_id = ?3 ORDER BY ${orderBy}`
      )
      .bind(storage, folder, storageId, Math.floor(Date.now() / 1000))
      .all();
    return json({
      folder,
      storage,
      storageId,
      files: (result.results || []).map((row) => ({
        ...filePayload(row),
        storageId: row.storage_id,
        shareCount: Number(row.share_count || 0),
        shareActive: Number(row.share_active || 0),
        shareDownloads: Number(row.share_downloads || 0),
      })),
    });
  } catch (error) {
    return errorResponse(error, "无法读取文件列表");
  }
}
