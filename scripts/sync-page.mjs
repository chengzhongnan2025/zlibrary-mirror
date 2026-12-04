/**
 * 把 src/admin/page.html 内联成 src/admin/page.js
 *
 * 为什么这么做：
 * - 用 wrangler 的 Text module 也能 import HTML，但打包后会拆成独立模块，
 *   没法直接粘贴到 Cloudflare 面板的在线编辑器里。
 * - 内联成普通 JS 字符串后，esbuild 会把它打进单一文件，
 *   既能 `wrangler deploy`，也能直接贴进面板。
 *
 * page.html 是唯一可编辑源，page.js 是生成物，不要手改。
 */

import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const htmlPath = join(root, "src", "admin", "page.html");
const outPath = join(root, "src", "admin", "page.js");

const html = await readFile(htmlPath, "utf8");

if (!html.includes("__HAS_DB__")) {
  console.warn("[sync-page] 警告：page.html 里没有 __HAS_DB__ 占位符，hasDB 标记将失效");
}

const banner =
  "// 该文件由 scripts/sync-page.mjs 从 page.html 自动生成，请勿手动修改。\n";

await writeFile(outPath, `${banner}export default ${JSON.stringify(html)};\n`, "utf8");
console.log(`[sync-page] page.html -> page.js (${html.length} chars)`);
