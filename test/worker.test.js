import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import worker from "../src/index.js";
import { MockD1 } from "./mock-d1.js";

const HOST = "https://mirror.example.com";

function makeCtx() {
  const pending = [];
  return {
    pending,
    waitUntil(p) {
      pending.push(p);
    },
    passThroughOnException() {},
  };
}

const TEST_PWD = "test-pass";

function call(path, { method = "GET", body, headers = {} } = {}, env = {}) {
  // 代码里不再有默认口令，测试统一注入一个 ADMIN_PASSWORD（传 "" 可覆盖为空）
  const mergedEnv = { ADMIN_PASSWORD: TEST_PWD, ...env };
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.body = typeof body === "string" ? body : JSON.stringify(body);
    if (!init.headers["content-type"]) init.headers["content-type"] = "application/json";
  }
  const ctx = makeCtx();
  const request = new Request(HOST + path, init);
  return worker.fetch(request, mergedEnv, ctx).then((res) => ({ res, ctx }));
}

async function login(env, password = TEST_PWD) {
  const { res } = await call("/admin/api/login", { method: "POST", body: { password } }, env);
  const data = await res.json();
  return { res, data };
}

const b64 = (s) => Buffer.from(s, "utf8").toString("base64");

describe("管理后台鉴权", () => {
  let db;
  beforeEach(() => {
    db = new MockD1();
  });

  it("配置了 ADMIN_PASSWORD 才能登录，返回 64 位 token 与正确 Cookie 路径", async () => {
    const { res, data } = await login({ DB: db });
    assert.equal(res.status, 200);
    assert.equal(data.success, true);
    assert.match(data.token, /^[a-f0-9]{64}$/);
    const cookie = res.headers.get("set-cookie");
    assert.ok(cookie.includes("Path=/;"), "Cookie 必须是 Path=/，否则 /admin/api/* 之外的请求拿不到会话");
    assert.ok(cookie.includes("HttpOnly"));
  });

  it("未配置 ADMIN_PASSWORD 时后台完全锁死", async () => {
    const { res, data } = await login({ DB: db, ADMIN_PASSWORD: "" }, "");
    assert.equal(res.status, 503);
    assert.equal(data.success, false);
    assert.match(data.message, /ADMIN_PASSWORD/);

    // 空口令也不该被 safeEqual("", "") 放过
    const { res: r2 } = await login({ DB: db, ADMIN_PASSWORD: "" }, TEST_PWD);
    assert.equal(r2.status, 503);
  });

  it("错误口令返回 401 且是 JSON", async () => {
    const { res, data } = await login({ DB: db }, "wrong-password");
    assert.equal(res.status, 401);
    assert.equal(data.success, false);
    assert.match(data.message, /密码错误/);
  });

  it("env.ADMIN_PASSWORD 带首尾空白时仍可用去空格后的口令登录", async () => {
    const { res, data } = await login({ DB: db, ADMIN_PASSWORD: "  my-secret \n" }, "my-secret");
    assert.equal(res.status, 200);
    assert.equal(data.success, true);
  });

  it("换了 secret 之后旧口令立即失效", async () => {
    const { res } = await login({ DB: db, ADMIN_PASSWORD: "my-secret" }, TEST_PWD);
    assert.equal(res.status, 401);
  });

  it("Bearer token 可以访问受保护接口，缺 token 返回 401 JSON", async () => {
    const { data } = await login({ DB: db });
    const ok = await call(
      "/admin/api/session",
      { headers: { Authorization: "Bearer " + data.token } },
      { DB: db, ADMIN_PASSWORD: TEST_PWD }
    );
    assert.equal(ok.res.status, 200);
    assert.equal((await ok.res.json()).success, true);

    const denied = await call("/admin/api/session", {}, { DB: db, ADMIN_PASSWORD: TEST_PWD });
    assert.equal(denied.res.status, 401);
    assert.equal((await denied.res.json()).success, false);
  });

  it("Cookie 通道同样可以鉴权（localStorage 被清也能进）", async () => {
    const { data } = await login({ DB: db });
    const res = await call(
      "/admin/api/session",
      { headers: { Cookie: `zlib_admin_token=${data.token}` } },
      { DB: db, ADMIN_PASSWORD: TEST_PWD }
    );
    assert.equal(res.res.status, 200);
  });

  it("【回归】未绑定 D1 时登录接口仍返回 JSON，而不是 HTML 页面", async () => {
    const { res, data } = await login({}, TEST_PWD);
    assert.equal(res.status, 200, "旧版这里会返回 200 + HTML，导致前端 res.json() 直接抛错");
    assert.equal(data.success, true);
    assert.match(res.headers.get("content-type"), /application\/json/);
  });

  it("未绑定 D1 时受保护接口返回可读的 503 JSON", async () => {
    const { data } = await login({}, TEST_PWD);
    const { res } = await call("/admin/api/assets", { headers: { Authorization: "Bearer " + data.token } }, {});
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.match(body.error, /D1/);
  });

  it("管理页面正常渲染且注入 hasDB 标记", async () => {
    const { res } = await call("/admin", {}, { DB: db });
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes("静态资源管控中心"));
    assert.ok(html.includes("const HAS_DB = true"));
    assert.ok(!html.includes("__HAS_DB__"));
  });
});

describe("静态资源缓存 CRUD", () => {
  let db;
  let token;
  beforeEach(async () => {
    db = new MockD1();
    const { data } = await login({ DB: db });
    token = data.token;
  });

  const auth = () => ({ Authorization: "Bearer " + token });

  it("新增 -> 列表 -> 读取 -> 改名 -> 删除 全链路", async () => {
    const content = b64("console.log('hello')");
    const created = await call(
      "/admin/api/asset",
      { method: "POST", body: { key: "/js/hello.js", content, content_type: "application/javascript" }, headers: auth() },
      { DB: db }
    );
    assert.equal(created.res.status, 200);

    const list = await call("/admin/api/assets", { headers: auth() }, { DB: db });
    const listData = await list.res.json();
    assert.equal(listData.total, 1);
    assert.equal(listData.assets[0].key, "/js/hello.js");
    assert.ok(listData.assets[0].size_bytes > 0);

    const read = await call("/admin/api/asset?key=" + encodeURIComponent("/js/hello.js"), { headers: auth() }, { DB: db });
    const readData = await read.res.json();
    assert.equal(readData.asset.content, content);

    const renamed = await call(
      "/admin/api/asset",
      { method: "PUT", body: { old_key: "/js/hello.js", new_key: "/js/hello2.js", content }, headers: auth() },
      { DB: db }
    );
    assert.equal(renamed.res.status, 200);
    assert.equal(db.rows.has("/js/hello.js"), false);
    assert.equal(db.rows.has("/js/hello2.js"), true);

    const removed = await call("/admin/api/asset?key=" + encodeURIComponent("/js/hello2.js"), { method: "DELETE", headers: auth() }, { DB: db });
    assert.equal(removed.res.status, 200);
    assert.equal(db.rows.size, 0);
  });

  it("搜索与类型过滤生效", async () => {
    await call("/admin/api/asset", { method: "POST", body: { key: "/resources/fonts/a.ttf", content: b64("f1"), content_type: "font/ttf" }, headers: auth() }, { DB: db });
    await call("/admin/api/asset", { method: "POST", body: { key: "/js/b.js", content: b64("j1"), content_type: "application/javascript" }, headers: auth() }, { DB: db });

    const byType = await call("/admin/api/assets?type=font", { headers: auth() }, { DB: db });
    const t = await byType.res.json();
    assert.equal(t.total, 1);
    assert.equal(t.assets[0].key, "/resources/fonts/a.ttf");

    const byQ = await call("/admin/api/assets?q=b.js", { headers: auth() }, { DB: db });
    const q = await byQ.res.json();
    assert.equal(q.total, 1);
    assert.equal(q.assets[0].key, "/js/b.js");
  });

  it("命中 D1 的静态资源直接返回字节并带 x-cache", async () => {
    const content = b64("console.log('cached')");
    await call("/admin/api/asset", { method: "POST", body: { key: "/js/cached.js", content, content_type: "application/javascript" }, headers: auth() }, { DB: db });

    const { res } = await call("/js/cached.js", {}, { DB: db });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-cache"), "HIT-D1");
    assert.equal(res.headers.get("content-type"), "application/javascript");
    assert.equal(await res.text(), "console.log('cached')");
  });

  it("超过单行上限的资源被拒绝（413），避免 D1 写入失败", async () => {
    const big = "A".repeat(1_000_000); // ~750KB 原始字节
    const { res, } = await call(
      "/admin/api/asset",
      { method: "POST", body: { key: "/js/big.js", content: big }, headers: auth() },
      { DB: db }
    );
    assert.equal(res.status, 413);
    assert.equal(db.rows.size, 0);
  });
});

describe("源站域名", () => {
  it("normalizeDomain 容忍协议头、端口、路径与空白", async () => {
    const { normalizeDomain, DEFAULT_ZLIBRARY_DOMAIN } = await import("../src/config.js");
    assert.equal(normalizeDomain("https://z-lib.xxx/"), "z-lib.xxx");
    assert.equal(normalizeDomain("  z-lib.xxx  "), "z-lib.xxx");
    assert.equal(normalizeDomain("http://a.b.example:8443/path?x=1"), "a.b.example");
    assert.equal(normalizeDomain(""), DEFAULT_ZLIBRARY_DOMAIN);
    assert.equal(normalizeDomain(undefined), DEFAULT_ZLIBRARY_DOMAIN);
  });

  it("probe 能从 Cloudflare 侧实测域名并识别是否为 Z-Library", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response("<html><head><title>Z-Library</title></head><body>z-library</body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    try {
      const db = new MockD1();
      const { data } = await login({ DB: db });
      const { res } = await call(
        "/admin/api/probe?domain=" + encodeURIComponent("https://z-lib.test/"),
        { headers: { Authorization: "Bearer " + data.token } },
        { DB: db }
      );
      const body = await res.json();
      assert.equal(body.domain, "z-lib.test");
      assert.equal(body.status, 200);
      assert.equal(body.looksZlib, true);
      assert.equal(body.title, "Z-Library");
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("PoW 求解器", () => {
  const C = "7DA0894C0CDDCF160BB5F5D846B132154F49ADDC";

  it("能正确解析挑战串与校验位", async () => {
    const { parseChallenge } = await import("../src/pow.js");
    const html = `<script>const a=['${C}','c_token='];document.cookie='c_token='+c+i;</script>`;
    const p = parseChallenge(html);
    assert.equal(p.c, C);
    assert.equal(p.n1, parseInt(C[0], 16));
    assert.equal(parseChallenge("<html>no challenge</html>"), null);
  });

  it("解出的 token 能通过源站那套字节校验", async () => {
    const { solvePow } = await import("../src/pow.js");
    const { createHash } = await import("node:crypto");
    const n1 = parseInt(C[0], 16);
    const sol = solvePow(C, n1);
    assert.ok(sol, "应当能解出");
    assert.equal(sol.token, C + sol.i);
    const digest = createHash("sha1").update(sol.token, "utf8").digest();
    assert.equal(digest[n1], 0xb0);
    assert.equal(digest[n1 + 1], 0x0b);
  });

  it("POW_SOLVER=on 时在同一次调用内解掉挑战并返回真实页面", async () => {
    const realFetch = globalThis.fetch;
    let calls = 0;
    let sawToken = "";

    globalThis.fetch = async (url, init) => {
      calls++;
      if (calls === 1) {
        return new Response(
          `<html><body><script>window.onload=async function(){var c='${C}';document.cookie='c_token='+c+i;}</script></body></html>`,
          { status: 503, headers: { "content-type": "text/html" } }
        );
      }
      sawToken = new Headers(init.headers).get("cookie") || "";
      return new Response("<html><head></head><body>REAL PAGE</body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    };

    try {
      const { res } = await call("/book/1", {}, { ZLIBRARY_DOMAIN: "z-lib.ms", POW_SOLVER: "on" });
      const html = await res.text();
      assert.equal(res.status, 200);
      assert.ok(html.includes("REAL PAGE"), "应当直接返回真实页面，而不是挑战页");
      assert.equal(calls, 2, "只应回源两次：挑战 + 带 token 重试");
      assert.ok(sawToken.includes("c_token=" + C), "重试时必须带上解出的 token");
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("POW_SOLVER=off 时回退到浏览器求解（返回带 UI 的挑战页）", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(
        `<html><body><script>window.onload=async function(){var c='${C}';document.cookie='c_token='+c+i;}</script></body></html>`,
        { status: 503, headers: { "content-type": "text/html" } }
      );
    try {
      const { res } = await call("/book/1", {}, { ZLIBRARY_DOMAIN: "z-lib.ms" });
      const html = await res.text();
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("x-mirror-pow"), "1");
      assert.ok(html.includes('id="__pow_ui"'), "挑战页必须有可见的验证进度，不能是纯白页");
      assert.ok(html.includes("serviceWorker"), "挑战页也要清掉可能残留的 Service Worker");
    } finally {
      globalThis.fetch = realFetch;
    }
  });
  it("源站返回 brotli 时改用 identity 重取，避免把压缩字节当文本解出乱码", async () => {
    const realFetch = globalThis.fetch;
    let calls = 0;
    const seen = [];

    globalThis.fetch = async (url, init) => {
      calls++;
      seen.push(new Headers(init.headers).get("accept-encoding"));
      if (calls === 1) {
        // 模拟源站无视 gzip，仍然回 brotli
        return new Response(new Uint8Array([0x53, 0xe1, 0x74, 0x31, 0x0b, 0x81]), {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8", "content-encoding": "br" },
        });
      }
      return new Response("<html><head></head><body>OK-IDENTITY</body></html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    };

    try {
      const { res } = await call("/book/2", {}, { ZLIBRARY_DOMAIN: "z-lib.ms" });
      const html = await res.text();
      assert.equal(html.includes("OK-IDENTITY"), true, "应当返回 identity 重取后的干净内容");
      assert.equal(seen[0], "gzip", "首次回源必须强制 gzip（Workers 会自动解压）");
      assert.equal(seen[1], "identity", "检测到 brotli 后必须用 identity 重取");
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("回源请求不允许出现 br，否则 Workers 不会自动解压", async () => {
    const realFetch = globalThis.fetch;
    let sent = "";
    globalThis.fetch = async (url, init) => {
      sent = new Headers(init.headers).get("accept-encoding") || "";
      return new Response("<html><head></head><body>x</body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    };
    try {
      await call("/book/3", { headers: { "accept-encoding": "gzip, deflate, br" } }, { ZLIBRARY_DOMAIN: "z-lib.ms" });
      assert.equal(sent.includes("br"), false, `回源头不应带 br，实际是 "${sent}"`);
      assert.equal(sent, "gzip");
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("识别出 D1 里的历史乱码缓存并丢弃重建", async () => {
    const { isLikelyCorrupt } = await import("../src/mime.js");
    // brotli 压缩后的前若干字节，按 UTF-8 解码会出现替换字符
    const garbage = new Uint8Array([0x53, 0xe1, 0x74, 0x31, 0x0b, 0x81, 0x8d, 0x03, 0x00, 0x40, 0xf5]);
    assert.equal(isLikelyCorrupt(garbage, "application/javascript"), true);
    assert.equal(isLikelyCorrupt(new TextEncoder().encode("console.log(1)"), "application/javascript"), false);
    // 二进制资源（字体/图片）不参与该判定
    assert.equal(isLikelyCorrupt(garbage, "font/ttf"), false);
  });
});

describe("回源代理", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("HTML 页面里的源站域名被改写为镜像域名，并注入 SW 清理脚本", async () => {
    globalThis.fetch = async () =>
      new Response(
        `<html><head><title>z</title></head><body><a href="https://singlelogin.rs/book/1">书</a><script src="https://cdn.singlelogin.rs/app.js"></script></body></html>`,
        { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }
      );

    const { res } = await call("/book/1", {}, { ZLIBRARY_DOMAIN: "singlelogin.rs" });
    const html = await res.text();
    assert.ok(html.includes("https://mirror.example.com/book/1"), "绝对地址应改写为镜像 origin");
    assert.ok(html.includes("mirror.example.com/app.js"));
    assert.ok(!html.includes("singlelogin.rs"), "不应残留源站域名");
    assert.ok(html.includes("serviceWorker"), "应注入 SW 清理脚本");
  });

  it("503 PoW 挑战页被透传为 200，并注入 c_token 写入逻辑", async () => {
    const challenge = `<html><body><div class="message"></div><script>
window.onload=async function(){ for(var i=0;i<1e9;i++){ if(i%50000===0){ } } window.location.reload();break; }
</script></body></html>`;

    globalThis.fetch = async () =>
      new Response(challenge, {
        status: 503,
        headers: { "content-type": "text/html", "set-cookie": "bsrv=deadbeef; path=/; HttpOnly" },
      });

    const { res } = await call("/book/1", {}, { ZLIBRARY_DOMAIN: "singlelogin.rs" });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-mirror-pow"), "1");
    const html = await res.text();
    assert.ok(html.includes("c_token="));
    assert.ok(html.includes("bsrv=deadbeef"));
    assert.ok(html.includes("powWatchdog"));
  });

  it("静态资源回源后异步写入 D1", async () => {
    globalThis.fetch = async () =>
      new Response("body{}", { status: 200, headers: { "content-type": "text/css" } });

    const db = new MockD1();
    const { ctx } = await call("/css/main.css", {}, { DB: db, ZLIBRARY_DOMAIN: "singlelogin.rs" });
    await Promise.all(ctx.pending);
    assert.ok(db.rows.has("/css/main.css"), "回源成功后应写入 D1");
    assert.equal(Buffer.from(db.rows.get("/css/main.css").content, "base64").toString(), "body{}");
  });
});
