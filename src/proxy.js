/**
 * 回源代理层
 *
 * 职责：
 * 1. 把请求转发到真实 Z-Library 源站，并清洗 CF 相关头
 * 2. 改写响应中的域名 / 重定向 / Set-Cookie，让镜像站看起来是同源的
 * 3. 503 PoW 挑战页透传 + 注入客户端加速脚本（减少「一直转圈」）
 * 4. HTML 注入 Service Worker 清理脚本（避免旧 SW 缓存导致白屏）
 */

import { ORIGIN_RETRIES, ORIGIN_TIMEOUT_MS } from "./config.js";

const HOP_BY_HOP = [
  "x-forwarded-proto",
  "x-forwarded-for",
  "cf-connecting-ip",
  "cf-ipcountry",
  "cf-ray",
  "cf-visitor",
  "cf-worker",
];

const STRIP_RESPONSE_HEADERS = [
  "content-encoding",
  "content-length",
  "x-frame-options",
  "content-security-policy",
  "content-security-policy-report-only",
];

/** 构造回源 URL */
export function buildTargetUrl(requestUrl, domain) {
  const target = new URL(requestUrl);
  target.protocol = "https:";
  target.hostname = domain;
  target.port = "443";
  return target;
}

/** 构造回源请求头 */
export function buildOriginHeaders(request, domain) {
  const headers = new Headers(request.headers);
  headers.set("Host", domain);

  const currentHost = new URL(request.url).host;
  const referer = headers.get("referer");
  if (referer) {
    // 注意：replaceAll("") 会在每个字符间插入内容，必须先判空
    headers.set("referer", currentHost ? referer.replaceAll(currentHost, domain) : `https://${domain}/`);
  } else {
    headers.set("referer", `https://${domain}/`);
  }

  if (!headers.get("user-agent")) {
    headers.set(
      "user-agent",
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
    );
  }
  if (!headers.get("accept-language")) {
    headers.set("accept-language", "zh-CN,zh;q=0.9,en;q=0.8");
  }

  // 【关键】浏览器会发 accept-encoding: gzip, deflate, br。如果原样转发，源站会返回 brotli，
  // 而 Workers 的 fetch 只会自动解压 gzip/deflate，**不解 brotli**。
  // 于是拿到的是压缩字节，被 TextDecoder 当文本解码后变成乱码 —— 整站白屏。
  // 这里强制只接受 gzip（Workers 会自动解压），由 Cloudflare 边缘再对客户端做压缩。
  headers.set("accept-encoding", "gzip");

  for (const h of HOP_BY_HOP) headers.delete(h);

  const cookies = headers.get("cookie");
  if (cookies) {
    headers.set(
      "cookie",
      cookies
        .split(";")
        .map((c) => c.trim())
        .filter(Boolean)
        .join("; ")
    );
  }
  return headers;
}

/** 带超时 + 重试的回源请求，返回 { status, statusText, headers, buffer } */
export async function fetchOrigin(targetUrl, init, retries = ORIGIN_RETRIES) {
  let lastError;
  for (let attempt = 1; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ORIGIN_TIMEOUT_MS);
    try {
      const resp = await fetch(targetUrl, { ...init, signal: controller.signal });
      const buffer = await resp.arrayBuffer();
      clearTimeout(timer);
      return {
        status: resp.status,
        statusText: resp.statusText,
        headers: resp.headers,
        buffer,
      };
    } catch (err) {
      clearTimeout(timer);
      lastError = err;
      console.log(`[ORIGIN] attempt ${attempt}/${retries} failed: ${err.message}`);
      if (attempt === retries) break;
      await new Promise((r) => setTimeout(r, 300 * attempt));
    }
  }
  throw lastError || new Error("origin fetch failed");
}

/** 提取所有 Set-Cookie */
export function getSetCookies(headers) {
  if (typeof headers.getSetCookie === "function") return headers.getSetCookie();
  if (typeof headers.getAll === "function") return headers.getAll("set-cookie");
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

/** 把源站域名替换成镜像域名 */
export function rewriteCookie(cookie, domain, host) {
  const escaped = domain.replace(/\./g, "\\.");
  return String(cookie)
    .replace(new RegExp(escaped, "ig"), host)
    .replace(/z-lib\.sk/gi, host)
    .replace(/z-library\.sk/gi, host);
}

/** 重写 HTML / JS 文本里的绝对地址 */
export function rewriteText(body, domain, host, origin) {
  const d = domain.replace(/\./g, "\\.");
  let out = body;
  // 完整 URL（含子域名）
  out = out.replace(new RegExp(`https:(//|\\\\/\\\\/)([a-zA-Z0-9-]+\\.)?${d}`, "gi"), origin);
  out = out.replace(new RegExp(`http:(//|\\\\/\\\\/)([a-zA-Z0-9-]+\\.)?${d}`, "gi"), origin);
  out = out.replace(/https:(\/\/|\\\/\\\/)([a-zA-Z0-9-]+\.)?z-lib\.sk/gi, origin);
  out = out.replace(/http:(\/\/|\\\/\\\/)([a-zA-Z0-9-]+\.)?z-lib\.sk/gi, origin);
  out = out.replace(/https:(\/\/|\\\/\\\/)([a-zA-Z0-9-]+\.)?z-library\.sk/gi, origin);
  out = out.replace(/http:(\/\/|\\\/\\\/)([a-zA-Z0-9-]+\.)?z-library\.sk/gi, origin);
  // 裸域名
  out = out.replace(new RegExp(d, "gi"), host);
  out = out.replace(/z-lib\.sk/gi, host);
  out = out.replace(/z-library\.sk/gi, host);
  return out;
}

const SW_KILLER =
  "<script>if('serviceWorker' in navigator){navigator.serviceWorker.getRegistrations().then(function(r){r.forEach(function(x){x.unregister()})});caches.keys().then(function(k){k.forEach(function(x){caches.delete(x)})});}try{sessionStorage.removeItem('__pow_n')}catch(e){}</script>";

export function injectSwKiller(html) {
  if (html.includes("<head>")) return html.replace("<head>", "<head>" + SW_KILLER);
  if (html.includes("<HEAD>")) return html.replace("<HEAD>", "<HEAD>" + SW_KILLER);
  return SW_KILLER + html;
}

/** 挑战页原本 body 是空的，用户看到纯白页会以为站点挂了；这里加一层可见的状态卡 */
const POW_OVERLAY = `<div id="__pow_ui" style="position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;background:#0a0d14;color:#e2e8f0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif">
  <div style="text-align:center;max-width:340px;padding:24px">
    <div style="width:34px;height:34px;margin:0 auto 18px;border:3px solid rgba(255,255,255,.15);border-top-color:#6366f1;border-radius:50%;animation:__powspin .8s linear infinite"></div>
    <div id="__pow_msg" style="font-size:15px;font-weight:600;margin-bottom:8px">正在验证浏览器环境…</div>
    <div id="__pow_sub" style="font-size:12.5px;line-height:1.7;color:#94a3b8">首次访问需要完成一次安全校验，通常 1-2 秒，请勿关闭页面</div>
    <button id="__pow_retry" style="display:none;margin-top:16px;padding:8px 18px;border-radius:8px;border:1px solid rgba(255,255,255,.15);background:rgba(255,255,255,.06);color:#e2e8f0;font-size:13px;cursor:pointer">重新加载</button>
  </div>
</div>
<style>@keyframes __powspin{to{transform:rotate(360deg)}}</style>`;

function injectPowOverlay(html) {
  if (html.includes('id="__pow_ui"')) return html;
  if (html.includes("<body>")) return html.replace("<body>", "<body>" + POW_OVERLAY);
  if (html.includes("<BODY>")) return html.replace("<BODY>", "<BODY>" + POW_OVERLAY);
  return POW_OVERLAY + html;
}

/**
 * 注入 PoW 客户端脚本：
 * - 显示可见的验证进度（原来 body 是空的，纯白页）
 * - 45s 看门狗，避免挑战卡死
 * - 破解成功后写 c_token / c_time / bsrv 再刷新
 * - 连续失败 10 次就停下来报错，不要无限静默重载
 */
export function injectPowClient(html, bsrv) {
  let out = html;

  if (out.includes("window.onload=async function(){")) {
    out = out.replace(
      "window.onload=async function(){",
      `window.onload=async function(){
        var uiMsg=document.getElementById('__pow_msg');
        var uiSub=document.getElementById('__pow_sub');
        var uiRetry=document.getElementById('__pow_retry');
        var tries=0;
        try{tries=+(sessionStorage.getItem('__pow_n')||0)}catch(e){}
        if(tries>=10){
          if(uiMsg)uiMsg.innerText='验证未通过';
          if(uiSub)uiSub.innerText='源站连续拒绝本次会话，可能是网络出口被轮换。点击下方按钮重试。';
          if(uiRetry){uiRetry.style.display='inline-block';uiRetry.onclick=function(){try{sessionStorage.removeItem('__pow_n')}catch(e){}location.reload()}}
          return;
        }
        try{sessionStorage.setItem('__pow_n',tries+1)}catch(e){}
        if(uiMsg)uiMsg.innerText='正在验证浏览器环境…';
        var msgEl=document.querySelector('.message');
        if(msgEl)msgEl.innerText='正在进行浏览器安全验证，正在计算中...';
        window.__powWatchdog=setTimeout(function(){
          if(uiMsg)uiMsg.innerText='验证超时，正在重试…';
          window.location.replace(window.location.href);
        },45000);`
    );
  }

  if (out.includes("window.location.reload();break;")) {
    out = out.replace(
      "window.location.reload();break;",
      `clearTimeout(window.__powWatchdog||0);
        var m2=document.querySelector('.message');
        if(m2)m2.innerText='验证通过！正在进入 Z-Library 首页...';
        var m3=document.getElementById('__pow_msg');
        if(m3)m3.innerText='验证通过，正在进入…';
        var m4=document.getElementById('__pow_sub');
        if(m4)m4.innerText='正在加载页面';
        document.cookie='c_token='+c+i+'; path=/; max-age=86400; SameSite=Lax';
        document.cookie='c_time='+((performance.now()-start)/1000).toFixed(3)+'; path=/; max-age=86400; SameSite=Lax';
        if('${bsrv}'){document.cookie='bsrv=${bsrv}; path=/; max-age=86400; SameSite=Lax';}
        setTimeout(function(){window.location.replace(window.location.href);},30);
        break;`
    );
  }

  if (out.includes("i%50000===0")) {
    // 注意：必须保持整个表达式为真，否则后面的 await 永不执行，主线程会被死循环卡住
    out = out.replace(
      "i%50000===0",
      `i%10000===0&&(function(){var el=document.querySelector('.message');if(el)el.innerText='正在进行安全验证，已计算 '+i.toLocaleString()+' 次哈希...';return true;})()`
    );
  }

  return injectPowOverlay(out);
}

/** 处理 503 PoW 挑战，返回可直接给浏览器的响应 */
export function buildPowResponse(originResponse, domain, host, origin) {
  let html = new TextDecoder().decode(originResponse.buffer);

  const bsrvCookie = getSetCookies(originResponse.headers).find(
    (c) => c && c.toLowerCase().includes("bsrv=")
  );
  const match = bsrvCookie ? bsrvCookie.match(/bsrv=([a-f0-9]+)/i) : null;
  const bsrv = match ? match[1] : "";

  html = injectPowClient(html, bsrv);
  html = injectSwKiller(html);
  html = rewriteText(html, domain, host, origin);

  const headers = new Headers(originResponse.headers);
  for (const h of STRIP_RESPONSE_HEADERS) headers.delete(h);

  // 把 bsrv 等挑战 cookie 透传给浏览器（改写 domain），客户端解完 PoW 后才不会重复挑战
  const cookies = getSetCookies(originResponse.headers);
  if (cookies.length > 0) {
    headers.delete("set-cookie");
    for (const cookie of cookies) headers.append("set-cookie", rewriteCookie(cookie, domain, host));
  }

  headers.set("cache-control", "no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0");
  headers.set("pragma", "no-cache");
  headers.set("expires", "0");
  headers.set("x-mirror-pow", "1");

  return new Response(html, { status: 200, statusText: "OK", headers });
}

/** 兜底：万一源站无视 gzip 仍然返回了 brotli，就用 identity 重取一次 */
export function withIdentityEncoding(headers) {
  const h = new Headers(headers);
  h.set("accept-encoding", "identity");
  return h;
}

/** 判断响应是否可视为 PoW 挑战 */export function isPowChallenge(originResponse) {
  if (originResponse.status !== 503) return false;
  const ct = (originResponse.headers.get("content-type") || "").toLowerCase();
  return ct.includes("text/html");
}

/**
 * 在现有 Cookie 头里覆盖/追加若干键值，返回新的 Cookie 字符串。
 * 用于服务端解出 PoW 后带上 c_token 重新回源。
 */
export function mergeCookie(cookieHeader, extra) {
  const map = new Map();
  if (cookieHeader) {
    for (const part of cookieHeader.split(";")) {
      const idx = part.indexOf("=");
      if (idx < 0) continue;
      const k = part.slice(0, idx).trim();
      if (k) map.set(k, part.slice(idx + 1).trim());
    }
  }
  for (const [k, v] of Object.entries(extra)) map.set(k, v);
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}
