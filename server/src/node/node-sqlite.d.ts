// The part of node:sqlite (Node 22.13+) this relay uses; the installed @types/node is older than the module.
declare module "node:sqlite" {
  export class StatementSync {
    all(...values: unknown[]): unknown[];
    run(...values: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  }
  export class DatabaseSync {
    constructor(path: string);
    exec(sql: string): void;
    prepare(sql: string): StatementSync;
    close(): void;
  }
}
