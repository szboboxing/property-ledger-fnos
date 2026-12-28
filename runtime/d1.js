/**
 * D1 兼容层：Cloudflare D1 API -> Node 内置 node:sqlite
 *
 * 只实现业务代码实际用到的子集：
 *   db.prepare(sql).bind(...).first() / .all() / .run()
 *   db.batch([stmt, ...])
 *
 * 设计要点：
 * - 同步 API 包成 Promise 语义（业务代码全部 await，无需改动）
 * - batch 用事务包裹，失败整体回滚（与 D1 batch 的语义一致）
 * - 打开 WAL，读不阻塞写；busy_timeout 兜底瞬时锁
 */
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

/** D1 允许绑定 null/number/string/ArrayBuffer；node:sqlite 不接受 boolean/undefined */
function native(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v instanceof Date) return v.toISOString();
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  return v;
}

class Statement {
  constructor(db, sql) {
    this.db = db;
    this.sql = sql;
    this.args = [];
    this._prepared = null;
  }

  bind(...args) {
    const next = new Statement(this.db, this.sql);
    next.args = args.map(native);
    return next;
  }

  prepared() {
    if (!this._prepared) this._prepared = this.db.prepare(this.sql);
    return this._prepared;
  }

  /** D1: 无行时返回 null/undefined；可选列名 */
  async first(column) {
    const row = this.prepared().get(...this.args);
    if (!row) return null;
    if (column) return Object.prototype.hasOwnProperty.call(row, column) ? row[column] : null;
    return { ...row };
  }

  async all() {
    const results = this.prepared().all(...this.args).map((r) => ({ ...r }));
    return { results, success: true, meta: { duration: 0 } };
  }

  async run() {
    const r = this.prepared().run(...this.args);
    return {
      success: true,
      meta: {
        duration: 0,
        changes: Number(r.changes || 0),
        last_row_id: Number(r.lastInsertRowid || 0),
      },
    };
  }
}

export class D1Database {
  constructor(file) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.file = file;
    this.sqlite = new DatabaseSync(file);
    this.sqlite.exec('PRAGMA journal_mode = WAL');
    this.sqlite.exec('PRAGMA synchronous = NORMAL');
    this.sqlite.exec('PRAGMA busy_timeout = 5000');
    this.sqlite.exec('PRAGMA foreign_keys = ON');
  }

  prepare(sql) {
    return new Statement(this.sqlite, sql);
  }

  /** 多语句脚本（建表等），D1 里没有对应 API，仅适配层内部使用 */
  execScript(sql) {
    this.sqlite.exec(sql);
  }

  async batch(statements) {
    const list = Array.isArray(statements) ? statements : [];
    const out = [];
    this.sqlite.exec('BEGIN IMMEDIATE');
    try {
      for (const stmt of list) out.push(await stmt.run());
      this.sqlite.exec('COMMIT');
    } catch (err) {
      try {
        this.sqlite.exec('ROLLBACK');
      } catch (_) {
        /* 回滚失败时保留原始错误 */
      }
      throw err;
    }
    return out;
  }

  /** 仅用于健康检查/测试 */
  async ping() {
    return (await this.prepare('SELECT 1 AS ok').first())?.ok === 1;
  }
}
