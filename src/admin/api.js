/**
 * 管理后台 API
 *
 * 关键修复：旧版在 handleAdminRequest 开头写了
 *     if (!env.DB) return new Response(renderAdminPageHtml({ hasDB: false }), ...)
 * 这会把 **所有** /admin/api/* 请求（包括 POST /admin/api/login）都当成页面返回 HTML，
 * 前端 res.json() 直接抛 "Unexpected token '<'" → 表现为「页面能打开但永远登不进去」。
 * 现在页面路由和 API 路由完全分离，API 永远返回 JSON。
 */

import {
  buildClearCookie,
  buildSessionCookie,
  checkAdminAuth,
  getAdminPassword,
  getAdminToken,
  getPasswordSource,
  verifyPassword,
} from "../auth.js";
import { CACHE_MAX_BYTES, normalizeDomain, SESSION_TTL } from "../config.js";
import {
  clearAllAssets,
  deleteAsset,
  diagnoseDb,
  ensureSchema,
  getAsset,
  listAssets,
  putCachedAsset,
  resetSchemaCache,
} from "../db.js";
import { base64ByteLength, getMimeType } from "../mime.js";

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store, no-cache, must-revalidate",
};

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...JSON_HEADERS, ...extraHeaders },
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 归一化资源 key：强制以 / 开头，去掉空白 */
function normalizeKey(key) {
  let k = String(key || "").trim();
  if (!k) return "";
  if (!k.startsWith("/")) k = "/" + k;
  return k;
}

/**
 * @param {Request} request
 * @param {any} env
 * @param {URL} url
 * @param {(vars: Record<string,string>) => string} renderPage
 */
export async function handleAdmin(request, env, url, renderPage) {
  const { pathname } = url;
  const method = request.method.toUpperCase();

  // ---------- 页面 ----------
  if (pathname === "/admin" || pathname === "/admin/" || pathname === "/admin/index.html") {
    return new Response(renderPage({ hasDB: !!env.DB }), {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  }

  if (!pathname.startsWith("/admin/api/")) {
    return new Response("Not Found", { status: 404 });
  }

  const route = pathname.slice("/admin/api/".length).replace(/\/+$/, "");

  // ---------- 公开路由 ----------
  if (route === "login") {
    if (method !== "POST") return json({ error: "请使用 POST" }, 405);
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ success: false, message: "请求体不是合法 JSON" }, 400);
    }
    if (!getAdminPassword(env)) {
      console.log("[ADMIN AUTH] login rejected: ADMIN_PASSWORD not configured");
      return json(
        {
          success: false,
          message:
            "服务端未配置管理员口令。请先执行：npx wrangler secret put ADMIN_PASSWORD",
        },
        503
      );
    }
    if (!verifyPassword(env, body && body.password)) {
      // 轻微延迟，抑制暴力破解
      await sleep(400);
      console.log("[ADMIN AUTH] login failed: password mismatch");
      return json({ success: false, message: "密码错误，请重试" }, 401);
    }
    const token = await getAdminToken(env);
    console.log("[ADMIN AUTH] login ok");
    return json(
      { success: true, token, expiresIn: SESSION_TTL },
      200,
      { "set-cookie": buildSessionCookie(token, { secure: url.protocol === "https:" }) }
    );
  }

  if (route === "logout") {
    return json({ success: true }, 200, { "set-cookie": buildClearCookie() });
  }

  if (route === "health") {
    return json({
      success: true,
      hasDB: !!env.DB,
      passwordSource: getPasswordSource(env),
      now: Date.now(),
    });
  }

  // ---------- 以下全部需要鉴权 ----------
  const auth = await checkAdminAuth(request, env);
  if (!auth.ok) {
    console.log(`[ADMIN AUTH] 401 on /admin/api/${route}: ${auth.reason}`);
    return json({ success: false, error: "未授权或登录已过期，请重新登录", reason: auth.reason }, 401);
  }

  if (route === "session") {
    // 用于页面加载时校验 localStorage 里的旧 token 是否还有效
    return json({ success: true, token: await getAdminToken(env) });
  }

  if (route === "diag") {
    const db = await diagnoseDb(env.DB);
    return json({
      success: true,
      db,
      passwordSource: getPasswordSource(env),
      passwordLength: getAdminPassword(env).length,
      cacheMaxBytes: CACHE_MAX_BYTES,
      hasAdminPasswordSecret: !!(env && env.ADMIN_PASSWORD),
      origin: (env && env.ZLIBRARY_DOMAIN) || "singlelogin.rs",
    });
  }

  if (route === "probe") {
    // 从 Cloudflare 的网络实测一个源站域名，用来在域名失效时快速筛选可用源站
    const domain = normalizeDomain(url.searchParams.get("domain"));
    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const resp = await fetch(`https://${domain}/`, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "user-agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          accept: "text/html,application/xhtml+xml",
          "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
        },
      });
      clearTimeout(timer);
      const body = (await resp.text()).slice(0, 20000);
      const title = ((body.match(/<title>([^<]*)<\/title>/i) || [])[1] || "").trim();
      // 命中特征词计数：真正的 Z-Library 页面会同时出现多个特征，避免单个词误判
      const markers = [/z-library/i, /z-lib/i, /singlelogin/i, /1lib/i, /zlibrary/i];
      const hits = markers.filter((re) => re.test(body)).length;
      const looksZlib = resp.status === 503 || hits >= 2 || /z-lib|z-library|zlibrary/i.test(title);
      return json({
        success: true,
        domain,
        status: resp.status,
        ms: Date.now() - started,
        looksZlib,
        hits,
        pow: resp.status === 503,
        title,
      });
    } catch (err) {
      clearTimeout(timer);
      const aborted = err && (err.name === "AbortError" || /aborted|timeout/i.test(err.message || ""));
      return json({
        success: false,
        domain,
        ms: Date.now() - started,
        error: aborted ? "8s 内无响应（域名可能已失效/被劫持，或源站不可达）" : err.message,
      });
    }
  }

  if (route === "init-table") {
    if (method !== "POST") return json({ error: "请使用 POST" }, 405);
    if (!env.DB) return json({ success: false, error: "未绑定 D1 数据库（binding: DB）" }, 500);
    try {
      resetSchemaCache();
      await ensureSchema(env.DB);
      return json({ success: true, message: "asset_cache 表已创建并就绪" });
    } catch (err) {
      return json({ success: false, error: err.message }, 500);
    }
  }

  if (!env.DB) {
    return json(
      {
        success: false,
        error: "D1 数据库未绑定：请在 wrangler.toml 中配置 [[d1_databases]] binding = \"DB\"",
      },
      503
    );
  }

  // 列表
  if (route === "assets") {
    if (method !== "GET") return json({ error: "请使用 GET" }, 405);
    const q = url.searchParams.get("q") || "";
    const type = url.searchParams.get("type") || "";
    try {
      const data = await listAssets(env.DB, { q, type });
      return json({ success: true, ...data });
    } catch (err) {
      return json({ success: false, error: err.message }, 500);
    }
  }

  // 单条
  if (route === "asset") {
    // 读取
    if (method === "GET") {
      const key = normalizeKey(url.searchParams.get("key"));
      if (!key) return json({ success: false, error: "缺少 key 参数" }, 400);
      try {
        const item = await getAsset(env.DB, key);
        if (!item) return json({ success: false, error: "资源不存在" }, 404);
        return json({
          success: true,
          asset: {
            key: item.key,
            content_type: item.content_type,
            content: item.content,
            size_bytes: base64ByteLength((item.content || "").length),
            created_at: item.created_at,
          },
        });
      } catch (err) {
        return json({ success: false, error: err.message }, 500);
      }
    }

    // 新增
    if (method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ success: false, error: "请求体不是合法 JSON" }, 400);
      }
      const key = normalizeKey(body.key);
      const content = typeof body.content === "string" ? body.content.trim() : "";
      if (!key || !content) {
        return json({ success: false, error: "资源路径 (key) 与 Base64 内容 (content) 不能为空" }, 400);
      }
      const contentType = body.content_type || getMimeType(key);
      try {
        const res = await putCachedAsset(env.DB, key, content, contentType);
        if (res.skipped) {
          return json(
            {
              success: false,
              error: `资源体积 ${(res.bytes / 1024).toFixed(0)}KB 超过单行上限 ${(
                CACHE_MAX_BYTES / 1024
              ).toFixed(0)}KB，D1 无法存储`,
            },
            413
          );
        }
        return json({ success: true, message: `资源 ${key} 保存成功（${(res.bytes / 1024).toFixed(1)}KB）` });
      } catch (err) {
        return json({ success: false, error: err.message }, 500);
      }
    }

    // 更新（支持改名）
    if (method === "PUT") {
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ success: false, error: "请求体不是合法 JSON" }, 400);
      }
      const oldKey = normalizeKey(body.old_key);
      const newKey = normalizeKey(body.new_key);
      const content = typeof body.content === "string" ? body.content.trim() : "";
      if (!oldKey || !newKey || !content) {
        return json({ success: false, error: "缺少 old_key / new_key / content" }, 400);
      }
      const contentType = body.content_type || getMimeType(newKey);
      try {
        if (oldKey !== newKey) await deleteAsset(env.DB, oldKey);
        const res = await putCachedAsset(env.DB, newKey, content, contentType);
        if (res.skipped) {
          return json({ success: false, error: "资源体积超过单行上限，D1 无法存储" }, 413);
        }
        return json({ success: true, message: `资源 ${newKey} 更新成功` });
      } catch (err) {
        return json({ success: false, error: err.message }, 500);
      }
    }

    // 删除
    if (method === "DELETE") {
      let key = normalizeKey(url.searchParams.get("key"));
      if (!key) {
        try {
          const b = await request.json();
          key = normalizeKey(b.key);
        } catch {
          /* ignore */
        }
      }
      if (!key) return json({ success: false, error: "缺少 key 参数" }, 400);
      try {
        if (key === "/__ALL__" || key === "__ALL__") {
          await clearAllAssets(env.DB);
          return json({ success: true, message: "D1 静态资源缓存已全部清空" });
        }
        await deleteAsset(env.DB, key);
        return json({ success: true, message: `资源 ${key} 已删除` });
      } catch (err) {
        return json({ success: false, error: err.message }, 500);
      }
    }

    return json({ error: "不支持的方法" }, 405);
  }

  return json({ success: false, error: "接口不存在" }, 404);
}
