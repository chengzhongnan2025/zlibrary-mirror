/**
 * 服务端 PoW 求解器
 *
 * 背景：Z-Library 的 503 挑战页要求客户端暴力找 i，使
 *   sha1(c + i)[n1] === 0xb0 && sha1(c + i)[n1+1] === 0x0b
 * 其中 c 是服务端下发的一次性串，n1 = parseInt(c[0], 16)。
 *
 * 关键点：c_token 与**发起挑战的那个出口 IP** 绑定。Cloudflare Workers 每次请求的
 * 出口 IP 不同，所以「把挑战页丢给浏览器、浏览器解完再回来」只能靠运气（实测约 50%）。
 * 但如果挑战和解题发生在**同一个 invocation** 里，两次回源通常复用同一条出口连接，
 * 成功率就接近 100%。这就是本文件存在的理由。
 *
 * 成本：期望 ~65k 次单块 SHA-1，实测 40k 次约 40-60ms CPU。
 * Workers 免费计划只有 10ms CPU，会被 1102 掐断 —— 所以默认关闭，用 POW_SOLVER=on 开启。
 */

const encoder = new TextEncoder();

/** SHA-1 单块压缩（输入恰好 64 字节） */
function sha1Block(block, state, w) {
  for (let i = 0; i < 16; i++) {
    const j = i << 2;
    w[i] = (block[j] << 24) | (block[j + 1] << 16) | (block[j + 2] << 8) | block[j + 3];
  }
  for (let i = 16; i < 80; i++) {
    const x = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16];
    w[i] = (x << 1) | (x >>> 31);
  }

  let a = state[0];
  let b = state[1];
  let c = state[2];
  let d = state[3];
  let e = state[4];

  for (let i = 0; i < 80; i++) {
    let f;
    let k;
    if (i < 20) {
      f = (b & c) | (~b & d);
      k = 0x5a827999;
    } else if (i < 40) {
      f = b ^ c ^ d;
      k = 0x6ed9eba1;
    } else if (i < 60) {
      f = (b & c) | (b & d) | (c & d);
      k = 0x8f1bbcdc;
    } else {
      f = b ^ c ^ d;
      k = 0xca62c1d6;
    }
    const t = (((a << 5) | (a >>> 27)) + f + e + k + w[i]) | 0;
    e = d;
    d = c;
    c = (b << 30) | (b >>> 2);
    b = a;
    a = t;
  }

  state[0] = (state[0] + a) | 0;
  state[1] = (state[1] + b) | 0;
  state[2] = (state[2] + c) | 0;
  state[3] = (state[3] + d) | 0;
  state[4] = (state[4] + e) | 0;
}

const INIT = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0];

/**
 * 从挑战页 HTML 里取出挑战串
 * @returns {{ c: string, n1: number } | null}
 */
export function parseChallenge(html) {
  if (!html || html.indexOf("c_token") === -1) return null;
  const m = html.match(/\b([0-9A-F]{40})\b/);
  if (!m) return null;
  const c = m[1];
  const n1 = parseInt(c[0], 16);
  if (!(n1 >= 0 && n1 <= 18)) return null;
  return { c, n1 };
}

/**
 * 暴力求解
 * @param {string} c 挑战串（40 个 ASCII 字符）
 * @param {number} n1 校验位下标
 * @param {{ maxIter?: number, deadline?: number }} opts
 * @returns {{ token: string, i: number, iter: number } | null}
 */
export function solvePow(c, n1, opts = {}) {
  const maxIter = opts.maxIter || 4_000_000;
  const deadline = opts.deadline || 0;

  const prefix = encoder.encode(c);
  const block = new Uint8Array(64);
  block.set(prefix.subarray(0, 40), 0);

  const state = new Int32Array(5);
  const w = new Int32Array(80);
  const byteIdx = n1;

  for (let i = 0; i < maxIter; i++) {
    if (deadline && (i & 0x3fff) === 0 && Date.now() > deadline) return null;

    // 把十进制 i 写到 offset 40
    let p = 40;
    if (i < 10) block[p++] = 48 + i;
    else if (i < 100) {
      block[p++] = 48 + ((i / 10) | 0);
      block[p++] = 48 + (i % 10);
    } else if (i < 1000) {
      block[p++] = 48 + ((i / 100) | 0);
      block[p++] = 48 + (((i / 10) | 0) % 10);
      block[p++] = 48 + (i % 10);
    } else {
      // 通用路径
      const s = String(i);
      for (let k = 0; k < s.length; k++) block[p++] = s.charCodeAt(k);
    }

    // 清零 padding 区（40..63）
    for (let k = p; k < 64; k++) block[k] = 0;
    block[p] = 0x80;
    const bits = p * 8;
    block[62] = (bits >>> 8) & 0xff;
    block[63] = bits & 0xff;

    state[0] = INIT[0];
    state[1] = INIT[1];
    state[2] = INIT[2];
    state[3] = INIT[3];
    state[4] = INIT[4];

    sha1Block(block, state, w);

    const word = state[byteIdx >> 2];
    const shift = 24 - (byteIdx & 3) * 8;
    if (((word >>> shift) & 0xff) === 0xb0) {
      const word2 = state[(byteIdx + 1) >> 2];
      const shift2 = 24 - ((byteIdx + 1) & 3) * 8;
      if (((word2 >>> shift2) & 0xff) === 0x0b) {
        return { token: c + i, i, iter: i + 1 };
      }
    }
  }
  return null;
}

/** 一步到位：从 HTML 里解析并求解 */
export function solveChallengeHtml(html, opts) {
  const parsed = parseChallenge(html);
  if (!parsed) return null;
  return solvePow(parsed.c, parsed.n1, opts);
}
