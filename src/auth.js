/**
 * 管理后台鉴权
 *
 * 修复要点（对比旧版本）：
 * 1. 不再手写 SHA-1（旧实现用了已废弃的 unescape()，且比较不是定长的），
 *    改用运行时原生 crypto.subtle（SHA-256）。
 * 2. 口令比对做 trim 兼容，避免 secret 里带上换行/空格导致「密码明明对却登不进去」。
 * 3. Token 同时支持 Authorization: Bearer 与 HttpOnly Cookie 两种通道，
 *    任何一种可用即可通过，避免 localStorage 被清 / cookie 路径写错导致直接锁死。
 * 4. Cookie 的 Path 从 /admin 改成 /，避免 /admin/api/* 之外的路径拿不到会话。
 */

import { SESSION_TTL } from "./config.js";

export const TOKEN_COOKIE = "zlib_admin_token";

const encoder = new TextEncoder();

/** 取出生效的管理员口令；未配置时返回空串（此时后台完全锁死，不允许任何登录） */
export function getAdminPassword(env) {
  const raw = env && env.ADMIN_PASSWORD;
  if (typeof raw === "string" && raw.trim().length > 0) return raw.trim();
  return "";
}

/** 口令来源，仅用于诊断接口，不泄露明文 */
export function getPasswordSource(env) {
  const raw = env && env.ADMIN_PASSWORD;
  return typeof raw === "string" && raw.trim().length > 0 ? "env.ADMIN_PASSWORD" : "none";
}

export async function sha256Hex(input) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(String(input)));
  const bytes = new Uint8Array(digest);
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
  return out;
}

/**
 * 由口令推导会话 token（口令变更后旧 token 自动失效）。
 * 未配置口令时返回空串 —— 否则任何人都能用仓库里可见的固定串推出 token。
 */
export async function getAdminToken(env) {
  const pwd = getAdminPassword(env);
  if (!pwd) return "";
  return sha256Hex(`zlib-admin-token:v2:${pwd}`);
}

/** 定长比较，避免时序侧信道 */
export function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** 校验登录提交的口令；未配置口令时一律拒绝 */
export function verifyPassword(env, input) {
  if (typeof input !== "string") return false;
  const expected = getAdminPassword(env);
  if (!expected) return false;
  const given = input.trim();
  return (
    safeEqual(given, expected) ||
    safeEqual(given, String(env && env.ADMIN_PASSWORD ? env.ADMIN_PASSWORD : ""))
  );
}

export function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key) out[key] = value;
  }
  return out;
}

/** 从请求中提取候选 token（Bearer 优先，其次 Cookie，最后 X-Admin-Token） */
export function extractToken(request) {
  const auth = request.headers.get("Authorization") || "";
  if (auth.startsWith("Bearer ")) {
    const t = auth.slice(7).trim();
    if (t) return t;
  }
  const cookies = parseCookies(request.headers.get("Cookie"));
  if (cookies[TOKEN_COOKIE]) return cookies[TOKEN_COOKIE];
  const header = request.headers.get("X-Admin-Token");
  if (header) return header.trim();
  return "";
}

/** 统一的鉴权入口，返回 { ok, reason } */
export async function checkAdminAuth(request, env) {
  const expected = await getAdminToken(env);
  if (!expected) return { ok: false, reason: "no_password_configured" };
  const token = extractToken(request);
  if (!token) return { ok: false, reason: "missing_token" };
  if (!safeEqual(token, expected)) return { ok: false, reason: "token_mismatch" };
  return { ok: true };
}

export function buildSessionCookie(token, { secure = true } = {}) {
  const parts = [
    `${TOKEN_COOKIE}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${SESSION_TTL}`,
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function buildClearCookie() {
  return `${TOKEN_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}
