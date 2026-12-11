// Test hooks under /api/test/*, for both relays. They exist only in the test builds (see harness.ts).
interface Sql { exec(query: string, ...bindings: unknown[]): unknown }

/** Runs the hook at `path`; false when there is no such hook. */
export async function testHook(path: string, b: any, sql: Sql, alarm: () => Promise<void>): Promise<boolean> {
  if (path === "/api/test/seed") {
    for (const token of b.tokens) {
      const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
      const hash = Array.from(new Uint8Array(bytes), (x) => x.toString(16).padStart(2, "0")).join("");
      sql.exec("INSERT INTO devices (id, name, kind, token_hash, created) VALUES (?, ?, ?, ?, ?)",
        token, token, b.kind ?? "browser", hash, Date.now());
    }
  } else if (path === "/api/test/expire-pairs") {
    sql.exec("UPDATE pairing_requests SET expires = ?", Date.now() - 1);
  } else if (path === "/api/test/age") {
    sql.exec("UPDATE pushes SET created = created - ?", b.ms);
    sql.exec("UPDATE files SET created = created - ?", b.ms);
    sql.exec("UPDATE key_boxes SET created = created - ?", b.ms);
  } else if (path === "/api/test/alarm") {
    await alarm();
  } else {
    return false;
  }
  return true;
}
