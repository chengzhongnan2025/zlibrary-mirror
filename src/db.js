/**
 * D1 数据访问层
 *
 * 表结构：
 *   asset_cache(key TEXT PRIMARY KEY, content TEXT, content_type TEXT, created_at INTEGER)
 *   key        -> 资源路径，如 /resources/fonts/zlibicons.ttf
 *   content    -> 资源原始字节的 Base64 文本
 *   content_type -> MIME
 *   created_at -> 写入时间戳(ms)
 */

import { CACHE_MAX_BYTES } from "./config.js";
import { base64ByteLength } from "./mime.js";

const CREATE_SQL = `CREATE TABLE IF NOT EXISTS asset_cache (
  key TEXT PRIMARY KEY,
  content TEXT,
  content_type TEXT,
  created_at INTEGER
)`;

const CREATE_INDEX_SQL =
  "CREATE INDEX IF NOT EXISTS idx_asset_cache_created ON asset_cache (created_at DESC)";

let schemaReady = false;

/** 幂等建表；失败会抛出，由调用方决定降级策略 */
export async function ensureSchema(db) {
  if (!db || schemaReady) return true;
  try {
    await db.prepare(CREATE_SQL).run();
    try {
      await db.prepare(CREATE_INDEX_SQL).run();
    } catch {
      /* 索引失败不影响主流程 */
    }
    schemaReady = true;
    return true;
  } catch (err) {
    // 部分老库不支持 prepare 执行 DDL，退回 exec
    await db.exec(`${CREATE_SQL}; ${CREATE_INDEX_SQL};`);
    schemaReady = true;
    return true;
  }
}

export function resetSchemaCache() {
  schemaReady = false;
}

/** 读取缓存：先精确匹配 key（可能带 query），再退回纯 pathname */
export async function getCachedAsset(db, cacheKey, pathname) {
  if (!db) return null;
  await ensureSchema(db);
  const row = await db
    .prepare("SELECT content, content_type FROM asset_cache WHERE key = ?")
    .bind(cacheKey)
    .first();
  if (row && row.content) return row;
  if (pathname && pathname !== cacheKey) {
    const fallback = await db
      .prepare("SELECT content, content_type FROM asset_cache WHERE key = ?")
      .bind(pathname)
      .first();
    if (fallback && fallback.content) return fallback;
  }
  return null;
}

export async function getAsset(db, key) {
  await ensureSchema(db);
  return db
    .prepare("SELECT key, content, content_type, created_at FROM asset_cache WHERE key = ?")
    .bind(key)
    .first();
}

/** 写入/覆盖缓存；超过单行上限时跳过并返回 skipped */
export async function putCachedAsset(db, key, base64, contentType, createdAt = Date.now()) {
  const bytes = base64ByteLength(base64.length);
  if (bytes > CACHE_MAX_BYTES) {
    return { ok: false, skipped: true, bytes, reason: "row_too_large" };
  }
  await ensureSchema(db);
  await db
    .prepare(
      "INSERT OR REPLACE INTO asset_cache (key, content, content_type, created_at) VALUES (?, ?, ?, ?)"
    )
    .bind(key, base64, contentType, createdAt)
    .run();
  return { ok: true, skipped: false, bytes };
}

/** 仅在 key 不存在时写入（用于 pathname 别名，避免覆盖带 query 的版本） */
export async function putCachedAssetIfAbsent(db, key, base64, contentType, createdAt = Date.now()) {
  const bytes = base64ByteLength(base64.length);
  if (bytes > CACHE_MAX_BYTES) return { ok: false, skipped: true, bytes, reason: "row_too_large" };
  await ensureSchema(db);
  await db
    .prepare(
      "INSERT OR IGNORE INTO asset_cache (key, content, content_type, created_at) VALUES (?, ?, ?, ?)"
    )
    .bind(key, base64, contentType, createdAt)
    .run();
  return { ok: true, skipped: false, bytes };
}

export async function deleteAsset(db, key) {
  await ensureSchema(db);
  await db.prepare("DELETE FROM asset_cache WHERE key = ?").bind(key).run();
}

export async function clearAllAssets(db) {
  await ensureSchema(db);
  await db.exec("DELETE FROM asset_cache;");
}

function buildFilter(q, type) {
  const conditions = [];
  const params = [];
  if (q) {
    conditions.push("key LIKE ?");
    params.push(`%${q}%`);
  }
  if (type) {
    conditions.push("content_type LIKE ?");
    params.push(`%${type}%`);
  }
  return {
    where: conditions.length ? ` WHERE ${conditions.join(" AND ")}` : "",
    params,
  };
}

/** 列表 + 汇总统计，一次调用返回 */
export async function listAssets(db, { q = "", type = "", limit = 200 } = {}) {
  await ensureSchema(db);
  const { where, params } = buildFilter(q, type);

  const listSql = `SELECT key, content_type, length(content) AS b64_size, created_at FROM asset_cache${where} ORDER BY created_at DESC LIMIT ${Number(
    limit
  ) || 200}`;
  const statSql = `SELECT count(*) AS total, coalesce(sum(length(content)), 0) AS total_b64 FROM asset_cache${where}`;

  const listStmt = db.prepare(listSql);
  const statStmt = db.prepare(statSql);
  const boundList = params.length ? listStmt.bind(...params) : listStmt;
  const boundStat = params.length ? statStmt.bind(...params) : statStmt;

  const [items, stats] = await Promise.all([boundList.all(), boundStat.first()]);

  const assets = (items.results || []).map((row) => {
    const b64Size = row.b64_size || 0;
    return {
      key: row.key,
      content_type: row.content_type,
      b64_size: b64Size,
      size_bytes: base64ByteLength(b64Size),
      created_at: row.created_at,
    };
  });

  return {
    total: (stats && stats.total) || 0,
    total_bytes: base64ByteLength((stats && stats.total_b64) || 0),
    assets,
  };
}

/** 诊断用：确认表是否存在、有多少行 */
export async function diagnoseDb(db) {
  if (!db) return { bound: false };
  try {
    await ensureSchema(db);
    const row = await db
      .prepare("SELECT count(*) AS total, coalesce(sum(length(content)), 0) AS total_b64 FROM asset_cache")
      .first();
    return {
      bound: true,
      ok: true,
      rows: (row && row.total) || 0,
      total_bytes: base64ByteLength((row && row.total_b64) || 0),
    };
  } catch (err) {
    return { bound: true, ok: false, error: err && err.message ? err.message : String(err) };
  }
}
