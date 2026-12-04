/** MIME 判定 + Base64 编解码工具 */

const MIME_MAP = {
  js: "application/javascript; charset=utf-8",
  mjs: "application/javascript; charset=utf-8",
  cjs: "application/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  xml: "application/xml; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  ico: "image/x-icon",
  avif: "image/avif",
  bmp: "image/bmp",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  eot: "application/vnd.ms-fontobject",
  json: "application/json; charset=utf-8",
  wasm: "application/wasm",
  map: "application/json; charset=utf-8",
};

/** 静态资源扩展名白名单（用于决定是否走 D1 缓存） */
const STATIC_EXT_RE =
  /\.(js|mjs|cjs|css|svg|png|jpg|jpeg|gif|webp|avif|ico|woff2?|ttf|otf|eot|wasm|map|json)(\?.*)?$/i;

/** 静态资源路径前缀白名单 */
const STATIC_PREFIXES = [
  "/resources/",
  "/components/",
  "/img/",
  "/assets/",
  "/static/",
  "/fonts/",
  "/css/",
  "/js/",
];

export function getMimeType(pathname) {
  const clean = String(pathname || "").split("?")[0].split("#")[0];
  const ext = (clean.split(".").pop() || "").toLowerCase();
  return MIME_MAP[ext] || "application/octet-stream";
}

export function isStaticAsset(pathname) {
  const p = pathname || "/";
  if (STATIC_EXT_RE.test(p)) return true;
  return STATIC_PREFIXES.some((prefix) => p.startsWith(prefix));
}

/** ArrayBuffer -> Base64（分块，避免大文件爆栈） */
export function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

/** Base64 -> Uint8Array */
export function base64ToBytes(base64) {
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** Base64 字符串对应的原始字节数（不含 padding 误差） */
export function base64ByteLength(b64len) {
  return Math.floor((b64len * 3) / 4);
}

const TEXTUAL_MIME = ["javascript", "css", "html", "json", "svg", "xml"];

/**
 * 判断一段字节对「文本类资源」来说是否已经损坏。
 * 用途：早期版本把 brotli 压缩字节当文本存进了 D1，这些缓存必须丢弃重取，
 * 否则修好代码后浏览器拿到的仍是乱码。
 */
export function isLikelyCorrupt(bytes, contentType) {
  const ct = String(contentType || "").toLowerCase();
  const textual = ct.startsWith("text/") || TEXTUAL_MIME.some((k) => ct.includes(k));
  if (!textual) return false;
  const head = bytes.subarray(0, 512);
  // 合法的 UTF-8 文本不会产生替换字符；出现 U+FFFD 基本可以断定是二进制
  return new TextDecoder("utf-8").decode(head).includes("\uFFFD");
}
