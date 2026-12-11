// Cloudflare's SqlStorage.exec on top of Node's built-in SQLite.
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { Sql } from "../relay.ts";

export function openSql(path: string): Sql & { close(): void } {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
  const statements = new Map<string, StatementSync>();
  const prepared = (q: string) => {
    let st = statements.get(q);
    if (!st) { st = db.prepare(q); statements.set(q, st); }
    return st;
  };
  return {
    exec<T>(query: string, ...bindings: unknown[]) {
      const q = query.trim();
      const values = bindings.map((v) => (v === undefined ? null : v)) as never[];
      let rows: T[] = [];
      let written = 0;
      if (/^(SELECT|PRAGMA|WITH)\b/i.test(q)) rows = prepared(q).all(...values) as T[];
      else if (!values.length) db.exec(q); // schema: may hold several statements
      else written = Number(prepared(q).run(...values).changes);
      return {
        toArray: () => rows,
        one: () => {
          if (rows.length !== 1) throw new Error(`expected exactly one row, got ${rows.length}`);
          return rows[0];
        },
        rowsWritten: written,
      };
    },
    close: () => db.close(),
  };
}
