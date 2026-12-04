# Z-Library 镜像 Worker（Cloudflare Workers + D1）

把 Z-Library 反代到自己的域名，并把页面里的静态资源（字体 / JS / CSS / 图片）缓存进 D1，
回源只发生一次，之后由 Worker 直接以 Base64 解码后的字节返回，附带一个可视化管理后台。

## 目录结构

```
.
├── wrangler.toml            # Worker 配置：D1 绑定、变量、可观测
├── package.json
├── src/
│   ├── index.js             # 入口：路由 / D1 直出 / 回源代理
│   ├── config.js            # 默认口令、回源域名、缓存上限等
│   ├── auth.js              # 后台鉴权（SHA-256 + Cookie/Bearer 双通道）
│   ├── db.js                # D1 读写（asset_cache 表）
│   ├── mime.js              # MIME 判定 + Base64 编解码
│   ├── proxy.js             # 回源头处理、域名改写、PoW 挑战透传
│   └── admin/
│       ├── api.js           # 后台 API（登录 / 资源 CRUD / 诊断）
│       ├── page.html        # 后台页面（唯一可编辑源）
│       └── page.js          # 由 page.html 自动生成，勿手改
├── scripts/sync-page.mjs    # page.html -> page.js 内联脚本
└── test/                    # node:test 单元测试 + D1 模拟器
```

## 部署

```bash
npm install

# 1) 建 D1 库，把输出的 database_id 填进 wrangler.toml
npx wrangler d1 create zlib-assets

# 2) 设置管理员口令（必须，否则后台登录一律被拒）
npx wrangler secret put ADMIN_PASSWORD

# 3) 部署
npm run deploy
```

绑定自定义域名：在 `wrangler.toml` 里打开 `[[routes]]` 段，或在面板
「Settings → Domains & Routes」里添加。

本地调试：

```bash
npm run dev     # http://127.0.0.1:8787/admin
npm test        # 16 个用例，含登录回归测试
```

想要单文件版本（直接粘进面板在线编辑器）：`npm run build`，产物在 `dist/index.js`，
里面已经把后台页面内联进去了。

## `Proxy Error: The operation was aborted` 怎么处理

这个报错不是代码问题，是**回源域名失效**。Worker 会 abort 掉 8s 内没响应的回源请求，重试 3 次，
所以表现为等二十几秒后整站白屏报错。

判断方法（本机直接查 DNS）：

```bash
nslookup z-lib.sk
# 2026-12 实测返回：184.72.1.148 / 2a03:2880:f107:83:face:b00c:0:25de
```

`2a03:2880:f111:83:face:b00c:0:25de` 这种 `face:b00c` 段是 **Facebook 的 IP**，
说明该域名已经被收回/劫持，不再指向 Z-Library。2026-12-04 实测结果：

| 域名 | 状态 |
|---|---|
| **`z-lib.ms`** | ✅ **可用**（返回 503 PoW 挑战页，`X-Zbackend: v2-02`，属正常） |
| `singlelogin.rs` / `z-library.sk` / `1lib.sk` / `z-lib.bz` | ❌ 指向 Facebook IP 段（被劫持） |
| `z-lib.sk` | ❌ IPv6 同为 `face:b00c` 段，且返回 307 自跳转 → 镜像无限重定向 |
| `singlelogin.re` / `z-lib.gs` / `z-lib.id` / `z-lib.fm` / `z-library.ec` / `zlib.li` | ❌ 指向域名停放页 |
| `z-lib.vc` | ⚠️ 能开，但挂着 Google Analytics，是仿站，别用 |

修复只需要改一行（不需要动代码）：

```toml
# wrangler.toml
[vars]
ZLIBRARY_DOMAIN = "z-lib.ms"
```

或者面板「Settings → Variables and Secrets」里改 `ZLIBRARY_DOMAIN`，保存即生效。

### 另一种表现：无限重定向

如果源站是个已失效但仍在应答的域名，它可能返回 `307 Location: https://自身/`。
镜像会把 Location 改写成自己的域名，于是浏览器反复请求同一个地址 → `ERR_TOO_MANY_REDIRECTS`。
诊断特征：响应头里 `x-worker-status: 307` 且 `x-worker-target` 指向的域名与 `Location` 是同一个站。
这依然是「源站域名失效」，换域名即可，不是改写逻辑的问题。

**去哪拿可用域名**：登录你自己的 Z-Library 账号，在「个人域名 / Personal domains」里看，
或看官方公告。域名是频繁轮换的，不要用搜索引擎里的旧结果 —— 那些基本都已被劫持。

拿到候选域名后，用后台的**诊断 → 测试源站域名**（或 `GET /admin/api/probe?domain=xxx`）实测：
它从 Cloudflare 的网络发起请求，和 Worker 回源走同一条链路，结果比你在本地 curl 准。

```json
{ "success": true, "domain": "xxx", "status": 200, "ms": 640, "looksZlib": true, "title": "Z-Library" }
```

`looksZlib: true` 就说明能用，填进 `ZLIBRARY_DOMAIN` 即可。`pow: true`（HTTP 503）也正常，
代表是 PoW 挑战页，说明域名是活的。

`ZLIBRARY_DOMAIN` 支持直接粘 `https://xxx.com/`，会自动去掉协议头和斜杠。

## 白屏 / 乱码：brotli 压缩没解

**这是最容易误判成「站点挂了」的一个坑。**

浏览器请求会带 `Accept-Encoding: gzip, deflate, br`。如果原样转发给源站，源站会返回 **brotli** 压缩。
而 Cloudflare Workers 的 `fetch` **只自动解压 gzip/deflate，不解 brotli** —— 拿到的是压缩字节，
被 `new TextDecoder().decode()` 当文本一解，就是一堆 `\uFFFD` 乱码。浏览器收到乱码 HTML → 白屏。

为什么用 curl 测是好的：curl 默认不发 `Accept-Encoding`，源站返回明文，一切正常。
**所以「我 curl 能打开，你浏览器打不开」几乎一定是这个问题。**

修复（`src/proxy.js`）：

```js
headers.set("accept-encoding", "gzip");   // 强制只接受 gzip，Workers 会自动解压
```

再由 Cloudflare 边缘对客户端做压缩，客户端拿到的仍是压缩传输，不损失速度。

另外两道保险：

1. 万一源站无视 gzip 仍返回 brotli，检测到 `content-encoding: br` 会用 `identity` 重取一次
2. D1 里如果有旧版本存进去的乱码缓存，读取时会检测到 `\uFFFD` 并丢弃重建

## 卡在「正在验证浏览器环境…」/ 反复刷新

源站的 503 挑战页要求客户端暴力找一个 `i`，使 `sha1(c+i)` 的指定位等于 `0xb0 0x0b`。
**关键在于：`c_token` 与发起挑战的那个出口 IP 绑定。**

Cloudflare Workers 每次请求的出口 IP 是从池子里挑的，所以：

- 把挑战页丢给浏览器 → 浏览器解完再回来，只有约 **50%** 概率命中同一个出口 IP
- 一次调用里重试也没用 —— 同一次 invocation 内出口 IP 是固定的，4 次重试要么全成要么全败

实测数据（同一个新鲜 token 连打 10 次）：**5 次成功，5 次又被挑战**，失败那几次耗时明显更长（无用的重试延迟）。

**解法：`POW_SOLVER = "on"`**（`wrangler.toml` 已默认开启）

Worker 自己把挑战解掉，然后**在同一次调用内**带着 token 重新回源。两次回源复用同一条出口连接，
命中率接近 100%，用户完全看不到验证页。实测量：

```
解 79,191 次哈希 = 20~25ms CPU，结果与 Node 原生 SHA-1 逐字节一致
```

| 配置 | 行为 |
|---|---|
| `POW_SOLVER = "on"`（默认） | 服务端解题，无验证页。需要 **付费计划**（30s CPU 额度） |
| `POW_SOLVER = "off"` | 回退到浏览器解题。免费计划 10ms CPU 额度只能用这个 |

> ⚠️ **免费计划注意**：每次解题约 20~40ms CPU，超过免费额度 10ms 会触发
> `Error 1102 (Worker exceeded CPU time limit)`。如果部署后整站报 1102，
> 把 `POW_SOLVER` 改成 `off` 即可 —— 此时会退回浏览器解题，页面有进度提示，
> 通常 1~2 秒内能进（每轮约 50% 命中）。

`POW_BUDGET_MS`（默认 1200）是单次求解的时间预算，超时就回退浏览器解题。

## 登录不进去：根因与修复

旧代码里有一段：

```js
async function handleAdminRequest(request, env, url) {
  if (!env.DB) {
    return new Response(renderAdminPageHtml({ hasDB: false }), {
      headers: { "content-type": "text/html; charset=utf-8" }
    });
  }
  ...
}
```

这个早退发生在**所有 API 路由之前**。一旦 D1 绑定丢失（改名、换库、换账号、误删绑定），
`POST /admin/api/login` 也会被当成页面请求返回一段 HTML（状态码还是 200）。
前端 `await res.json()` 解析 HTML 直接抛 `Unexpected token '<'`，
于是无论口令对不对，界面都只显示「网络连接失败」，表现为**页面能打开但永远登不进去**。

本次修复（对应 `src/admin/api.js`、`src/auth.js`）：

| # | 问题 | 修复 |
|---|---|---|
| 1 | 未绑定 D1 时 API 返回 HTML，登录彻底不可用 | 页面路由与 API 路由彻底分离；API 永远返回 JSON，缺 DB 时返回可读的 503 |
| 2 | 口令严格全等比较，secret 带换行/空格就登不进 | `verifyPassword()` 对提交值与 secret 都做 trim 兼容 |
| 3 | 手写 SHA-1 实现（用了已废弃的 `unescape()`），比较非常量时间 | 改用运行时 `crypto.subtle.digest('SHA-256')` + 定长比较 |
| 4 | Cookie `Path=/admin`，`SameSite=Strict` | 改为 `Path=/; SameSite=Lax`，`/admin/api/*` 一定能带上 |
| 5 | 只认 `Authorization: Bearer`，localStorage 被清就锁死 | Bearer / Cookie / `X-Admin-Token` 三通道，任一有效即通过 |
| 6 | 页面加载直接信任 localStorage 里的旧 token，进去后每个接口都 401 | 新增 `GET /admin/api/session` 预校验，失效时回登录页并说明原因 |
| 7 | 错误口令无限重试 | 失败后延迟 400ms，抑制暴力破解 |
| 8 | 前端 `res.json()` 解析失败只报「网络连接失败」 | 现在会把 HTTP 状态码和响应片段显示出来，便于定位 |

### 还是登不进？按这个顺序查

1. 打开 `https://你的域名/admin/api/health`，应返回
   `{"success":true,"hasDB":true,"passwordSource":"env.ADMIN_PASSWORD",...}`
   - `hasDB:false` → `wrangler.toml` 里 D1 绑定丢了，重新 `d1 create` 并填 `database_id`
   - `passwordSource:"none"` → 你还没设 secret，后台此时**完全锁死**，先执行 `wrangler secret put ADMIN_PASSWORD`
2. 登录成功后进后台点「诊断」，能直接看到 D1 行数、口令来源、缓存上限。
3. 口令里如果含特殊字符，用 `wrangler secret put ADMIN_PASSWORD` 重新录入（不要写进 `[vars]`）。

## 后台功能

- 资源列表：路径 / MIME / 体积 / 缓存时间，支持关键字与类型过滤
- 上传：拖拽文件自动转 Base64，自动推断 MIME 与建议路径
- 预览：图片、字体（@font-face 实时渲染）、JS/CSS 文本高亮
- 编辑 / 改名 / 删除 / 一键清空
- 诊断面板：D1 状态、口令来源、缓存上限

## 缓存策略与限制

- 命中条件：`env.DB` 存在 + 路径是静态资源（扩展名白名单或 `/resources/`、`/img/` 等前缀）+ `GET/HEAD`
- 命中后返回 `x-cache: HIT-D1`，`cache-control: immutable`，有效期一年
- 回源成功的非 HTML 响应会异步写回 D1（`ctx.waitUntil`），同时给纯 pathname 建一份别名，
  避免 `?v=xxx` 这类查询串造成重复回源
- **单文件上限 700KB**：D1 单行上限 1MB，Base64 会膨胀约 33%，超限会被拒绝（413）而不是静默失败
- 超过 700KB 的资源（常见于完整字体包、大 JS bundle）建议放 R2 / 静态托管，D1 不适合当对象存储

## 已知边界

- PoW 挑战透传依赖源站 503 页面里的 `window.onload=async function(){` 等特征串，
  源站改版后注入会失效（此时会原样透传，用户仍可手动完成验证，只是没有加速文案）
- 改写挑战页的 `i%50000===0` 时，替换表达式**必须保持为真**，否则后面的
  `await new Promise(...)` 永不执行，主线程会被死循环卡住（旧版就有这个隐患，已修）
- 只处理配置里那一个源站域名（默认 `singlelogin.rs`），换源站请改 `ZLIBRARY_DOMAIN`
- 缓存不做过期清理，需要清理请用后台「清空全库」或 `wrangler d1 execute`
