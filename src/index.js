/**
 * Z-Library 镜像 Worker —— 入口
 *
 * 路由顺序：
 *   /admin, /admin/api/*  -> 管理后台（永不经过回源）
 *   /sw.js                -> 主动注销 Service Worker
 *   静态资源 + D1 命中     -> 直接从 D1 出 Base64 解码后的字节
 *   其它                  -> 回源代理 + 改写
 */

import adminPageHtml from "./admin/page.js";
import { handleAdmin } from "./admin/api.js";
import { normalizeDomain, ORIGIN_RETRIES, ORIGIN_TIMEOUT_MS } from "./config.js";
import { getCachedAsset, putCachedAsset, putCachedAssetIfAbsent, deleteAsset } from "./db.js";
import {
  arrayBufferToBase64,
  base64ToBytes,
  getMimeType,
  isLikelyCorrupt,
  isStaticAsset,
} from "./mime.js";
import {
  buildOriginHeaders,
  buildPowResponse,
  buildTargetUrl,
  fetchOrigin,
  getSetCookies,
  injectSwKiller,
  isPowChallenge,
  mergeCookie,
  rewriteCookie,
  rewriteText,
  withIdentityEncoding,
} from "./proxy.js";
import { solveChallengeHtml } from "./pow.js";

const SW_UNREGISTER = `
self.addEventListener('install', (e) => self.skipWaiting());
self.addEventListener('activate', (e) => {
  self.registration.unregister();
  caches.keys().then((keys) => Promise.all(keys.map((k) => caches.delete(k))));
  self.clients.claim();
});
`;

function renderAdminPage(vars) {
  return adminPageHtml.replace("__HAS_DB__", vars && vars.hasDB ? "true" : "false");
}

function textResponse(body, status, headers) {
  return new Response(body, { status, headers: Object.assign({ "content-type": "text/plain; charset=utf-8" }, headers) });
}

/** POW_SOLVER=on 时启用服务端求解（需要付费计划的 CPU 额度） */
function solverEnabled(env) {
  const v = String((env && env.POW_SOLVER) || "off").toLowerCase();
  return v === "on" || v === "true" || v === "1";
}

/**
 * 在同一个 invocation 内解掉 PoW 再回源。
 *
 * 为什么要同一次调用：c_token 与「发挑战的那个出口 IP」绑定，而 Cloudflare Workers
 * 每次请求的出口 IP 是从池子里挑的。把挑战页丢给浏览器、浏览器解完再来，只有约 50%
 * 概率命中同一个出口 IP；而同一次 invocation 里的两次回源通常复用同一条出口连接，
 * 命中率接近 100%。
 */
async function solveInPlace(originResp, targetUrl, init, headers, env) {
  const budget = Number((env && env.POW_BUDGET_MS) || 1200);
  const deadline = Date.now() + budget;
  let current = originResp;

  for (let round = 0; round < 3; round++) {
    const html = new TextDecoder().decode(current.buffer);
    const sol = solveChallengeHtml(html, { deadline });
    if (!sol) {
      console.log("[PoW SOLVE] 未能解出挑战（超时或格式变化），回退到浏览器求解");
      return current;
    }
    console.log(`[PoW SOLVE] round=${round + 1} i=${sol.i} iter=${sol.iter}`);

    const retryHeaders = new Headers(headers);
    retryHeaders.set(
      "cookie",
      mergeCookie(retryHeaders.get("cookie") || "", { c_token: sol.token, c_time: "0.1" })
    );

    const retry = await fetchOrigin(targetUrl.href, { ...init, headers: retryHeaders });
    if (!isPowChallenge(retry)) {
      console.log(`[PoW SOLVE] 成功，status=${retry.status}`);
      return retry;
    }
    current = retry;
    if (Date.now() > deadline) break;
  }
  return current;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const host = url.host;
    const origin = url.origin;
    const domain = normalizeDomain(env && env.ZLIBRARY_DOMAIN);
    const method = request.method.toUpperCase();

    console.log(`[REQ] ${method} ${url.pathname}${url.search}`);

    // ---------- 1. 管理后台 ----------
    if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) {
      try {
        return await handleAdmin(request, env, url, renderAdminPage);
      } catch (err) {
        console.log(`[ADMIN ERROR] ${err && err.stack ? err.stack : err}`);
        return new Response(
          JSON.stringify({ success: false, error: "管理后台内部错误: " + (err && err.message) }),
          { status: 500, headers: { "content-type": "application/json; charset=utf-8" } }
        );
      }
    }

    // ---------- 2. Service Worker 自杀 ----------
    if (url.pathname === "/sw.js" || url.pathname.endsWith("/sw.js")) {
      return new Response(SW_UNREGISTER, {
        headers: {
          "content-type": "application/javascript; charset=utf-8",
          "cache-control": "no-store, no-cache, must-revalidate",
        },
      });
    }

    // ---------- 3. D1 静态资源直出 ----------
    const staticAsset = isStaticAsset(url.pathname);
    const cacheKey = url.pathname + (url.search || "");
    const cacheable = !!env.DB && staticAsset && (method === "GET" || method === "HEAD");

    if (cacheable) {
      try {
        const cached = await getCachedAsset(env.DB, cacheKey, url.pathname);
        if (cached && cached.content) {
          const bytes = base64ToBytes(cached.content);
          const cachedType = cached.content_type || getMimeType(url.pathname);
          if (isLikelyCorrupt(bytes, cachedType)) {
            // 旧版本把 brotli 字节当文本存进了 D1，这些脏数据必须丢掉重建
            console.log(`[D1 STALE] ${cacheKey} 缓存已损坏（历史 brotli 数据），回源重建`);
            ctx.waitUntil(deleteAsset(env.DB, cacheKey).catch(() => {}));
          } else {
            console.log(`[D1 HIT] ${cacheKey}`);
            const headers = {
              "content-type": cachedType,
              "cache-control": "public, max-age=31536000, immutable",
              "x-cache": "HIT-D1",
            };
            // 存储的若是 gzip 原始字节，需要带回 content-encoding
            if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
              headers["content-encoding"] = "gzip";
            }
            return new Response(method === "HEAD" ? null : bytes, { status: 200, headers });
          }
        }
      } catch (err) {
        console.log(`[D1 READ ERROR] ${err.message}`);
      }
    }

    // ---------- 4. 回源代理 ----------
    const targetUrl = buildTargetUrl(request.url, domain);
    const headers = buildOriginHeaders(request, domain);
    const hasBody = !["GET", "HEAD"].includes(method);
    const reqBody = hasBody ? await request.arrayBuffer() : undefined;

    const init = { method, headers, body: reqBody, redirect: "manual" };

    try {
      let originResp = await fetchOrigin(targetUrl.href, init);

      // 4.0 兜底：源站无视 accept-encoding: gzip 仍然回了 brotli（Workers 不会自动解压）
      if (/br\b/i.test(originResp.headers.get("content-encoding") || "")) {
        console.log("[ORIGIN] 收到 brotli，改用 identity 重取");
        originResp = await fetchOrigin(targetUrl.href, {
          ...init,
          headers: withIdentityEncoding(headers),
        });
      }

      // 4.1 503 挑战
      if (isPowChallenge(originResp)) {
        if (solverEnabled(env)) {
          originResp = await solveInPlace(originResp, targetUrl, init, headers, env);
        }
      }

      // 4.2 仍是 503 -> 透传挑战页（注入加速脚本）
      if (isPowChallenge(originResp)) {
        console.log(`[PoW] passthrough challenge for ${url.pathname}`);
        return buildPowResponse(originResp, domain, host, origin);
      }

      // 4.3 常规响应处理
      const respHeaders = new Headers(originResp.headers);
      respHeaders.set("x-worker-target", targetUrl.href);
      respHeaders.set("x-worker-status", String(originResp.status));

      const location = respHeaders.get("location");
      if (location) {
        respHeaders.set("location", rewriteText(location, domain, host, origin));
      }

      const cookies = getSetCookies(originResp.headers);
      if (cookies.length > 0) {
        respHeaders.delete("set-cookie");
        for (const cookie of cookies) {
          respHeaders.append("set-cookie", rewriteCookie(cookie, domain, host));
        }
      }

      for (const h of ["content-encoding", "content-length", "x-frame-options", "content-security-policy"]) {
        respHeaders.delete(h);
      }

      // 无实体响应
      if ([204, 301, 302, 303, 304, 307, 308].includes(originResp.status)) {
        return new Response(null, {
          status: originResp.status,
          statusText: originResp.statusText,
          headers: respHeaders,
        });
      }

      const contentType = (respHeaders.get("content-type") || "").toLowerCase();
      const isHtml = contentType.includes("text/html") || url.pathname.endsWith(".html");

      // 4.4 非 HTML 静态资源：回写 D1
      if (!isHtml) {
        if (cacheable && originResp.status === 200) {
          ctx.waitUntil(
            (async () => {
              try {
                const buf = originResp.buffer;
                if (buf.byteLength === 0) return;
                const b64 = arrayBufferToBase64(buf);
                const ct = contentType || getMimeType(url.pathname);
                const saved = await putCachedAsset(env.DB, cacheKey, b64, ct);
                if (saved.skipped) {
                  console.log(`[D1 SKIP] ${cacheKey} ${(saved.bytes / 1024).toFixed(0)}KB > limit`);
                  return;
                }
                // 同时为纯 pathname 建立别名，避免 ?v=xxx 造成重复回源
                if (url.search) {
                  await putCachedAssetIfAbsent(env.DB, url.pathname, b64, ct);
                }
                console.log(`[D1 WRITE] ${cacheKey} (${buf.byteLength}B)`);
              } catch (err) {
                console.log(`[D1 WRITE ERROR] ${cacheKey}: ${err.message}`);
              }
            })()
          );
        }
        return new Response(method === "HEAD" ? null : originResp.buffer, {
          status: originResp.status,
          statusText: originResp.statusText,
          headers: respHeaders,
        });
      }

      // 4.5 HTML：域名改写 + SW 清理
      let html = new TextDecoder().decode(originResp.buffer);
      html = rewriteText(html, domain, host, origin);
      html = injectSwKiller(html);

      return new Response(html, {
        status: originResp.status,
        statusText: originResp.statusText,
        headers: respHeaders,
      });
    } catch (err) {
      console.log(`[PROXY ERROR] ${err && err.stack ? err.stack : err}`);
      const aborted =
        (err && err.name === "AbortError") || /aborted|timeout/i.test((err && err.message) || "");
      const reason = aborted
        ? `回源超时（${Math.round((ORIGIN_TIMEOUT_MS * ORIGIN_RETRIES) / 1000)}s 内源站未响应，可能被墙或源站不可达）`
        : (err && err.message) || "unknown";
      return textResponse(`Proxy Error: ${reason}\n\n目标: ${targetUrl.href}`, 502);
    }
  },
};
