/** Just enough of Cloudflare's D1 API on top of Node's SQLite to run the real queries in tests. */
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const MIGRATIONS = new URL("../../workers/migrations/", import.meta.url);

export function migrate(sqlite, only = () => true) {
  for (const file of readdirSync(MIGRATIONS).sort().filter(only)) {
    sqlite.exec(readFileSync(new URL(file, MIGRATIONS), "utf8"));
  }
}

class Statement {
  constructor(sqlite, sql, params = []) {
    Object.assign(this, { sqlite, sql, params });
  }
  bind(...params) {
    if (params.includes(undefined)) throw new TypeError("D1 does not accept undefined");
    return new Statement(this.sqlite, this.sql, params);
  }
  // node:sqlite takes ?1-style parameters by name and ? by position
  execute() {
    const statement = this.sqlite.prepare(this.sql);
    const numbered = /\?\d/.test(this.sql);
    const args = numbered ? [Object.fromEntries(this.params.map((p, i) => [`?${i + 1}`, p]))] : this.params;
    return { results: statement.all(...args) };
  }
  async all() {
    return this.execute();
  }
  async run() {
    return this.execute();
  }
  async first() {
    return this.execute().results[0] ?? null;
  }
}

export function createD1(sqlite = new DatabaseSync(":memory:"), { migrated = false } = {}) {
  if (!migrated) migrate(sqlite);
  return {
    sqlite,
    prepare: (sql) => new Statement(sqlite, sql),
    async batch(statements) {
      sqlite.exec("BEGIN");
      try {
        const results = statements.map((s) => s.execute());
        sqlite.exec("COMMIT");
        return results;
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
    }
  };
}
