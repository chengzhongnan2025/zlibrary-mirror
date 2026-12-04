/**
 * 全局默认配置
 * 所有值都可以被 wrangler.toml 的 [vars] 或 `wrangler secret put` 覆盖。
 */

/**
 * 管理员口令没有默认值。
 * 必须通过 `wrangler secret put ADMIN_PASSWORD` 配置；未配置时后台完全锁死（登录一律拒绝）。
 * 这样即使仓库公开，代码里也不存在任何可用口令。
 */

/**
 * 默认回源站域名。
 * 注意：Z-Library 的公开域名会被持续查封/劫持（.rs / .sk / .bz / 1lib.sk 现已指向
 * Facebook 的 IP 段），失效时改 wrangler.toml 的 [vars] ZLIBRARY_DOMAIN 即可，不用动代码。
 * 2026-12 实测可用：z-lib.ms（返回 503 PoW 挑战页，属正常）
 */
export const DEFAULT_ZLIBRARY_DOMAIN = "z-lib.ms";

/** 单个静态资源写入 D1 的最大体积（D1 单行上限 1MB，留出 Base64 膨胀 33% 的余量） */
export const CACHE_MAX_BYTES = 700 * 1024;

/** 管理后台会话有效期（秒） */
export const SESSION_TTL = 60 * 60 * 24 * 30;

/** 回源超时（毫秒） */
export const ORIGIN_TIMEOUT_MS = 8000;

/** 回源重试次数 */
export const ORIGIN_RETRIES = 3;

/**
 * 归一化源站域名。
 * 允许直接粘贴 `https://z-lib.xxx/` 这种形式，避免因为多了协议头/斜杠导致回源 URL 非法。
 */
export function normalizeDomain(input) {
  let d = String(input == null ? "" : input).trim();
  if (!d) return DEFAULT_ZLIBRARY_DOMAIN;
  d = d.replace(/^[a-z]+:\/\//i, "");
  d = d.split("/")[0].split("?")[0].split("#")[0];
  d = d.replace(/:\d+$/, "");
  return d.trim() || DEFAULT_ZLIBRARY_DOMAIN;
}
