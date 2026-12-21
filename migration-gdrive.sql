-- 增量新增谷歌云盘对象映射表：不改动既有文件表与分享表，零影响历史数据与取件码
CREATE TABLE IF NOT EXISTS gdrive_items (
  file_id TEXT PRIMARY KEY REFERENCES files(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL,
  drive_id TEXT NOT NULL,
  parent_drive_id TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_gdrive_items_account ON gdrive_items(account_id, drive_id);
