/**
 * 极简 D1 模拟器，只覆盖本项目用到的 SQL 形态。
 * 目的：在本地 node --test 里跑通管理后台的完整读写链路。
 */

function norm(sql) {
  return String(sql).replace(/\s+/g, " ").trim();
}

function likeToRegExp(pattern) {
  const escaped = String(pattern).replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*");
  return new RegExp(`^${escaped}$`, "i");
}

export class MockD1 {
  constructor() {
    /** @type {Map<string, {key:string, content:string, content_type:string, created_at:number}>} */
    this.rows = new Map();
    this.failOn = null; // 设为字符串可模拟故障
  }

  prepare(sql) {
    return new MockStatement(this, sql, []);
  }

  async exec(sql) {
    const s = norm(sql);
    if (this.failOn && s.includes(this.failOn)) throw new Error("D1_ERROR: simulated failure");
    if (/^CREATE/i.test(s)) return { success: true };
    if (/^DELETE FROM asset_cache/i.test(s)) {
      this.rows.clear();
      return { success: true };
    }
    if (/^INSERT/i.test(s)) return { success: true };
    return { success: true };
  }

  async batch(stmts) {
    const out = [];
    for (const st of stmts) out.push(await st.run());
    return out;
  }
}

class MockStatement {
  constructor(db, sql, params) {
    this.db = db;
    this.sql = norm(sql);
    this.params = params;
  }

  bind(...params) {
    return new MockStatement(this.db, this.sql, params);
  }

  /** 把 SQL 里的 WHERE 条件映射成过滤函数 */
  buildFilter() {
    const sql = this.sql;
    let i = 0;
    const filters = [];
    if (sql.includes("key LIKE ?")) {
      const re = likeToRegExp(this.params[i++]);
      filters.push((r) => re.test(r.key));
    }
    if (sql.includes("content_type LIKE ?")) {
      const re = likeToRegExp(this.params[i++]);
      filters.push((r) => re.test(r.content_type || ""));
    }
    return filters;
  }

  selectRows() {
    const sql = this.sql;
    let rows = Array.from(this.db.rows.values());

    // 精确 key 查询
    if (/WHERE key = \?/.test(sql)) {
      const key = this.params[0];
      const row = this.db.rows.get(key);
      return row ? [row] : [];
    }

    const filters = this.buildFilter();
    if (filters.length) rows = rows.filter((r) => filters.every((f) => f(r)));

    if (/ORDER BY created_at DESC/i.test(sql)) {
      rows.sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
    }

    const limitMatch = sql.match(/LIMIT (\d+)/i);
    if (limitMatch) rows = rows.slice(0, Number(limitMatch[1]));

    return rows;
  }

  project(rows) {
    const sql = this.sql;

    if (/count\(\*\) AS total/i.test(sql)) {
      const total = rows.length;
      const totalB64 = rows.reduce((sum, r) => sum + (r.content ? r.content.length : 0), 0);
      return [{ total, total_b64: totalB64 }];
    }

    return rows.map((r) => {
      if (/length\(content\) AS b64_size/i.test(sql)) {
        return {
          key: r.key,
          content_type: r.content_type,
          b64_size: r.content ? r.content.length : 0,
          created_at: r.created_at,
        };
      }
      if (/SELECT content, content_type/i.test(sql)) {
        return { content: r.content, content_type: r.content_type };
      }
      return { ...r };
    });
  }

  async first() {
    const rows = this.project(this.selectRows());
    return rows.length ? rows[0] : null;
  }

  async all() {
    return { results: this.project(this.selectRows()), success: true, meta: {} };
  }

  async run() {
    const sql = this.sql;
    const db = this.db;
    if (db.failOn && sql.includes(db.failOn)) throw new Error("D1_ERROR: simulated failure");

    if (/^CREATE/i.test(sql)) return { success: true, meta: { changes: 0 } };

    if (/^INSERT OR REPLACE INTO asset_cache/i.test(sql)) {
      const [key, content, contentType, createdAt] = this.params;
      db.rows.set(key, { key, content, content_type: contentType, created_at: createdAt });
      return { success: true, meta: { changes: 1 } };
    }

    if (/^INSERT OR IGNORE INTO asset_cache/i.test(sql)) {
      const [key, content, contentType, createdAt] = this.params;
      if (!db.rows.has(key)) {
        db.rows.set(key, { key, content, content_type: contentType, created_at: createdAt });
        return { success: true, meta: { changes: 1 } };
      }
      return { success: true, meta: { changes: 0 } };
    }

    if (/^DELETE FROM asset_cache WHERE key = \?/i.test(sql)) {
      const existed = db.rows.delete(this.params[0]);
      return { success: true, meta: { changes: existed ? 1 : 0 } };
    }

    if (/^DELETE FROM asset_cache/i.test(sql)) {
      db.rows.clear();
      return { success: true, meta: { changes: 1 } };
    }

    return { success: true, meta: { changes: 0 } };
  }
}
