// A tiny stand-in for Cloudflare D1 backed by Node's built-in SQLite, so the real SQL runs in tests.
import { DatabaseSync } from "node:sqlite";

class Stmt {
  constructor(db, sql) { this.db = db; this.sql = sql; this.args = []; }
  bind(...args) { this.args = args; return this; }
  async run() { this.db.prepare(this.sql).run(...this.args); return { success: true }; }
  async all() { return { results: this.db.prepare(this.sql).all(...this.args) }; }
  async first() { return this.db.prepare(this.sql).get(...this.args) ?? null; }
}

export function fakeD1() {
  const db = new DatabaseSync(":memory:");
  return {
    raw: db,
    prepare: sql => new Stmt(db, sql),
    // Like D1, a batch runs in order and returns each statement's result
    batch: async stmts => {
      const out = [];
      for (const s of stmts) out.push(/^\s*SELECT/i.test(s.sql) ? await s.all() : await s.run());
      return out;
    },
  };
}
