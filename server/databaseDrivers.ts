import fs from "node:fs";

// Keep drivers out of startup/router imports. Connection tests, health probes
// and migrations use these same entry points and load only the requested kind.
// import() is cached by Node; it never opens a connection by itself.

export interface SqliteOpenOptions {
  readonly?: boolean;
  fileMustExist?: boolean;
  timeout?: number;
}

export interface SqlitePragmaOptions {
  simple?: boolean;
}

export interface SqliteBackupProgressInfo {
  totalPages: number;
  remainingPages: number;
}

export interface SqliteBackupOptions {
  rate?: number;
  progress?: (info: SqliteBackupProgressInfo) => number | void;
}

export interface SqliteBackupMetadata {
  totalPages: number;
  remainingPages: number;
}

export interface SqliteRunResult {
  changes: number;
  lastInsertRowid: number | bigint;
}

export interface SqliteColumnMetadata {
  column: string | null;
  database: string | null;
  name: string;
  table: string | null;
  type: string | null;
}

export interface SqliteStatement<BindParameters extends unknown[] = any[], Result = any> {
  readonly source: string;
  readonly reader: boolean;
  run(...params: BindParameters): SqliteRunResult;
  get(...params: BindParameters): Result | undefined;
  all(...params: BindParameters): Result[];
  iterate(...params: BindParameters): IterableIterator<Result>;
  raw(toggle?: boolean): this;
  pluck(toggle?: boolean): this;
  safeIntegers(toggle?: boolean): this;
  columns(): SqliteColumnMetadata[];
}

export interface SqliteTransaction<F extends (...args: any[]) => any> {
  (...args: Parameters<F>): ReturnType<F>;
  deferred: (...args: Parameters<F>) => ReturnType<F>;
  immediate: (...args: Parameters<F>) => ReturnType<F>;
  exclusive: (...args: Parameters<F>) => ReturnType<F>;
  default: (...args: Parameters<F>) => ReturnType<F>;
}

export interface SqliteFunctionOptions {
  varargs?: boolean;
  deterministic?: boolean;
  directOnly?: boolean;
  safeIntegers?: boolean;
  useBigIntArguments?: boolean;
}

export interface SqliteDatabase {
  readonly name: string;
  readonly readonly: boolean;
  readonly open: boolean;
  readonly inTransaction: boolean;
  prepare<BindParameters extends unknown[] = any[], Result = any>(sql: string): SqliteStatement<BindParameters, Result>;
  exec(sql: string): this;
  pragma(source: string, options?: SqlitePragmaOptions): any;
  function(name: string, fn: (...args: any[]) => any): this;
  function(name: string, options: SqliteFunctionOptions, fn: (...args: any[]) => any): this;
  transaction<F extends (...args: any[]) => any>(fn: F): SqliteTransaction<F>;
  backup(destinationFile: string, options?: SqliteBackupOptions): Promise<SqliteBackupMetadata>;
  close(): this;
}

export type SqliteDatabaseConstructor = new (filename: string, options?: SqliteOpenOptions) => SqliteDatabase;

function wrapMissingDriverError(error: unknown, packageName: string, label: string): never {
  const code = String((error as any)?.code || "");
  const message = error instanceof Error ? error.message : String(error);
  if (code === "ERR_MODULE_NOT_FOUND" || /Cannot find (?:package|module)/i.test(message)) {
    throw new Error(
      `当前环境仅安装了已选数据库驱动，未安装 ${label} 驱动（${packageName}）。如需切换数据库类型，请先在面板目录执行 pnpm install --prod --frozen-lockfile 补齐驱动后重试。`,
    );
  }
  throw error;
}

export async function loadMysqlDriver() {
  try {
    return (await import("mysql2/promise")).default;
  } catch (error) {
    wrapMissingDriverError(error, "mysql2", "MySQL");
  }
}

export async function loadPostgresqlDriver() {
  try {
    return (await import("pg")).default;
  } catch (error) {
    wrapMissingDriverError(error, "pg", "PostgreSQL");
  }
}

type NodeSqliteModule = typeof import("node:sqlite");
let cachedSqliteConstructorPromise: Promise<SqliteDatabaseConstructor> | null = null;

async function importNodeSqlite(): Promise<NodeSqliteModule> {
  // Node 22 emits an ExperimentalWarning on the first dynamic import of node:sqlite.
  const originalEmitWarning = process.emitWarning;
  process.emitWarning = ((warning: unknown, ...args: any[]) => {
    const type = typeof args[0] === "string"
      ? args[0]
      : (typeof args[0] === "object" && args[0] !== null ? (args[0] as { type?: string }).type : undefined);
    const warningName = warning instanceof Error ? warning.name : type;
    const message = warning instanceof Error ? warning.message : String(warning ?? "");
    if (
      (warningName === "ExperimentalWarning" || /ExperimentalWarning/i.test(String(type || "")))
      && /SQLite is an experimental feature/i.test(message)
    ) {
      return;
    }
    return Reflect.apply(originalEmitWarning, process, [warning, ...args]);
  }) as typeof process.emitWarning;
  try {
    return await import("node:sqlite");
  } finally {
    process.emitWarning = originalEmitWarning;
  }
}

function normalizeBindValue(value: unknown): any {
  if (value === undefined) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  return value;
}

function isNamedParameterObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object"
    && value !== null
    && !Array.isArray(value)
    && !ArrayBuffer.isView(value)
    && !(value instanceof ArrayBuffer)
    && !(value instanceof Date)
  );
}

function normalizeBindEntry(value: unknown): any {
  if (isNamedParameterObject(value)) {
    const named: Record<string, any> = {};
    for (const [key, entryValue] of Object.entries(value)) {
      named[key] = normalizeBindValue(entryValue);
    }
    return named;
  }
  return normalizeBindValue(value);
}

function normalizeBindArgs(args: unknown[]): any[] {
  const bound: any[] = [];
  for (const arg of args) {
    if (Array.isArray(arg)) {
      for (const item of arg) {
        bound.push(normalizeBindEntry(item));
      }
      continue;
    }
    bound.push(normalizeBindEntry(arg));
  }
  return bound;
}

function toPlainRow(row: unknown): any {
  if (!row || typeof row !== "object" || Array.isArray(row)) return row;
  return Object.assign({}, row);
}

function createSqliteConstructor(sqliteModule: NodeSqliteModule): SqliteDatabaseConstructor {
  const { DatabaseSync, backup } = sqliteModule;
  const STMT_CACHE_MAX = 256;
  const TX_CONTROL_SQL_RE = /^\s*(?:BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i;
  const DDL_SQL_RE = /^\s*(?:CREATE|ALTER|DROP|REINDEX|VACUUM|ATTACH|DETACH)\b/i;
  const PRAGMA_SQL_RE = /^\s*PRAGMA\b/i;

  type CachedStatementEntry = {
    stmt: import("node:sqlite").StatementSync;
    inUse: boolean;
  };

  function configureNativeStatement(stmt: import("node:sqlite").StatementSync) {
    if (typeof stmt.setAllowBareNamedParameters === "function") {
      stmt.setAllowBareNamedParameters(true);
    }
    if (typeof stmt.setAllowUnknownNamedParameters === "function") {
      stmt.setAllowUnknownNamedParameters(true);
    }
    return stmt;
  }

  class NodeSqliteStatement<BindParameters extends unknown[] = any[], Result = any>
    implements SqliteStatement<BindParameters, Result> {
    readonly #db: import("node:sqlite").DatabaseSync;
    readonly #sql: string;
    readonly #entry: CachedStatementEntry | null;
    readonly #ownedStmt: import("node:sqlite").StatementSync | null;
    readonly #onDdlRun: (() => void) | null;
    #rawMode = false;
    #pluckMode = false;
    #safeIntegers = false;

    constructor(
      db: import("node:sqlite").DatabaseSync,
      sql: string,
      entry: CachedStatementEntry | null,
      ownedStmt: import("node:sqlite").StatementSync | null,
      onDdlRun: (() => void) | null = null,
    ) {
      this.#db = db;
      this.#sql = sql;
      this.#entry = entry;
      this.#ownedStmt = ownedStmt;
      this.#onDdlRun = onDdlRun;
    }

    #withLease<T>(fn: (stmt: import("node:sqlite").StatementSync) => T): T {
      const entry = this.#entry;
      if (entry && !entry.inUse) {
        entry.inUse = true;
        try {
          entry.stmt.setReturnArrays(this.#rawMode || this.#pluckMode);
          entry.stmt.setReadBigInts(this.#safeIntegers);
          return fn(entry.stmt);
        } finally {
          entry.inUse = false;
        }
      }
      const stmt = this.#ownedStmt ?? configureNativeStatement(this.#db.prepare(this.#sql));
      stmt.setReturnArrays(this.#rawMode || this.#pluckMode);
      stmt.setReadBigInts(this.#safeIntegers);
      return fn(stmt);
    }

    get source(): string {
      return this.#withLease((stmt) => stmt.sourceSQL);
    }

    get reader(): boolean {
      return this.#withLease((stmt) => stmt.columns().length > 0);
    }

    raw(toggle = true): this {
      this.#rawMode = Boolean(toggle);
      if (this.#rawMode) this.#pluckMode = false;
      return this;
    }

    pluck(toggle = true): this {
      this.#pluckMode = Boolean(toggle);
      if (this.#pluckMode) this.#rawMode = false;
      return this;
    }

    safeIntegers(toggle = true): this {
      this.#safeIntegers = Boolean(toggle);
      return this;
    }

    columns(): SqliteColumnMetadata[] {
      return this.#withLease((stmt) => stmt.columns());
    }

    run(...params: BindParameters): SqliteRunResult {
      const bindArgs = normalizeBindArgs(params);
      const safeIntegers = this.#safeIntegers;
      const result = this.#withLease((stmt) => {
        if (safeIntegers) return stmt.run(...bindArgs);
        // node:sqlite throws ERR_OUT_OF_RANGE on lastInsertRowid > MAX_SAFE_INTEGER when readBigInts is false.
        stmt.setReadBigInts(true);
        try {
          return stmt.run(...bindArgs);
        } finally {
          stmt.setReadBigInts(false);
        }
      });
      if (this.#onDdlRun) this.#onDdlRun();
      const rowid = result.lastInsertRowid;
      return {
        changes: Number(result.changes),
        lastInsertRowid:
          !safeIntegers
          && typeof rowid === "bigint"
          && rowid >= Number.MIN_SAFE_INTEGER
          && rowid <= Number.MAX_SAFE_INTEGER
            ? Number(rowid)
            : rowid,
      };
    }

    get(...params: BindParameters): Result | undefined {
      const row = this.#withLease((stmt) => stmt.get(...normalizeBindArgs(params)));
      if (row === undefined) return undefined;
      if (this.#pluckMode) return (row as unknown as unknown[])[0] as Result;
      if (this.#rawMode) return row as Result;
      return toPlainRow(row) as Result;
    }

    all(...params: BindParameters): Result[] {
      const rows = this.#withLease((stmt) => stmt.all(...normalizeBindArgs(params))) as unknown[];
      if (this.#pluckMode) {
        for (let i = 0; i < rows.length; i += 1) rows[i] = (rows[i] as unknown[])[0];
        return rows as Result[];
      }
      if (this.#rawMode) return rows as Result[];
      for (let i = 0; i < rows.length; i += 1) rows[i] = toPlainRow(rows[i]);
      return rows as Result[];
    }

    *iterate(...params: BindParameters): IterableIterator<Result> {
      // Dedicated statement per iterator guarantees safe concurrent or nested execution.
      const stmt = configureNativeStatement(this.#db.prepare(this.#sql));
      stmt.setReturnArrays(this.#rawMode || this.#pluckMode);
      stmt.setReadBigInts(this.#safeIntegers);
      for (const row of stmt.iterate(...normalizeBindArgs(params))) {
        if (this.#pluckMode) {
          yield (row as unknown as unknown[])[0] as Result;
        } else if (this.#rawMode) {
          yield row as Result;
        } else {
          yield toPlainRow(row) as Result;
        }
      }
    }
  }

  return class NodeSqliteDatabase implements SqliteDatabase {
    readonly #db: import("node:sqlite").DatabaseSync;
    readonly #filename: string;
    readonly #readonly: boolean;
    readonly #stmtCache = new Map<string, CachedStatementEntry>();
    #transactionDepth = 0;
    #savepointSeq = 0;

    constructor(filename: string, options: SqliteOpenOptions = {}) {
      this.#filename = String(filename);
      this.#readonly = Boolean(options.readonly);
      if (
        options.fileMustExist
        && !this.#readonly
        && this.#filename !== ":memory:"
        && !fs.existsSync(this.#filename)
      ) {
        throw new Error(`SQLite database file does not exist: ${this.#filename}`);
      }
      const syncOptions: import("node:sqlite").DatabaseSyncOptions = {
        readOnly: this.#readonly,
        enableForeignKeyConstraints: false,
      };
      const timeoutMs = options.timeout === undefined
        ? 5000
        : (typeof options.timeout === "number" && Number.isFinite(options.timeout) && options.timeout >= 0
          ? Math.floor(options.timeout)
          : undefined);
      if (timeoutMs !== undefined) {
        syncOptions.timeout = timeoutMs;
      }
      this.#db = new DatabaseSync(this.#filename, syncOptions);
      if (timeoutMs !== undefined && timeoutMs > 0) {
        this.#db.exec(`PRAGMA busy_timeout = ${timeoutMs}`);
      }
    }

    get name(): string {
      return this.#filename;
    }

    get readonly(): boolean {
      return this.#readonly;
    }

    get open(): boolean {
      return this.#db.isOpen;
    }

    get inTransaction(): boolean {
      if (typeof (this.#db as { isTransaction?: boolean }).isTransaction === "boolean") {
        return Boolean((this.#db as { isTransaction: boolean }).isTransaction);
      }
      return this.#transactionDepth > 0;
    }

    prepare<BindParameters extends unknown[] = any[], Result = any>(
      sql: string,
    ): SqliteStatement<BindParameters, Result> {
      if (DDL_SQL_RE.test(sql)) {
        this.#stmtCache.clear();
        const stmt = configureNativeStatement(this.#db.prepare(sql));
        return new NodeSqliteStatement<BindParameters, Result>(this.#db, sql, null, stmt, () => this.#stmtCache.clear());
      }
      if (PRAGMA_SQL_RE.test(sql)) {
        const stmt = configureNativeStatement(this.#db.prepare(sql));
        return new NodeSqliteStatement<BindParameters, Result>(this.#db, sql, null, stmt);
      }
      let entry = this.#stmtCache.get(sql);
      if (entry) {
        this.#stmtCache.delete(sql);
        this.#stmtCache.set(sql, entry);
        return new NodeSqliteStatement<BindParameters, Result>(this.#db, sql, entry, null);
      }
      const stmt = configureNativeStatement(this.#db.prepare(sql));
      entry = { stmt, inUse: false };
      if (this.#stmtCache.size >= STMT_CACHE_MAX) {
        for (const [evictKey, evictEntry] of this.#stmtCache) {
          if (!evictEntry.inUse) {
            this.#stmtCache.delete(evictKey);
            break;
          }
        }
      }
      this.#stmtCache.set(sql, entry);
      return new NodeSqliteStatement<BindParameters, Result>(this.#db, sql, entry, null);
    }

    exec(sql: string): this {
      if (!TX_CONTROL_SQL_RE.test(sql)) {
        this.#stmtCache.clear();
      }
      this.#db.exec(sql);
      return this;
    }

    pragma(source: string, options?: SqlitePragmaOptions): any {
      const trimmed = String(source || "").trim();
      const sql = /^pragma\b/i.test(trimmed) ? trimmed : `PRAGMA ${trimmed}`;
      const rows = new NodeSqliteStatement(this.#db, sql, null, configureNativeStatement(this.#db.prepare(sql))).all();
      if (options?.simple) {
        if (rows.length === 0) return undefined;
        const first = rows[0] as Record<string, unknown>;
        const firstKey = Object.keys(first)[0];
        return firstKey === undefined ? undefined : first[firstKey];
      }
      return rows;
    }

    function(
      name: string,
      optionsOrFn: SqliteFunctionOptions | ((...args: any[]) => any),
      maybeFn?: (...args: any[]) => any,
    ): this {
      if (typeof optionsOrFn === "function") {
        this.#db.function(name, optionsOrFn);
      } else if (maybeFn) {
        this.#db.function(
          name,
          {
            varargs: optionsOrFn.varargs,
            deterministic: optionsOrFn.deterministic,
            directOnly: optionsOrFn.directOnly,
            useBigIntArguments: optionsOrFn.useBigIntArguments ?? optionsOrFn.safeIntegers,
          },
          maybeFn,
        );
      }
      return this;
    }

    transaction<F extends (...args: any[]) => any>(fn: F): SqliteTransaction<F> {
      const runWithMode = (mode: "DEFERRED" | "IMMEDIATE" | "EXCLUSIVE" | "", args: Parameters<F>): ReturnType<F> => {
        if (this.inTransaction) {
          const savepoint = `__jf_sp_${++this.#savepointSeq}`;
          this.#db.exec(`SAVEPOINT ${savepoint}`);
          this.#transactionDepth += 1;
          try {
            const result = fn(...args);
            if (result && typeof (result as any).then === "function") {
              throw new TypeError("Transaction function cannot return a promise");
            }
            this.#db.exec(`RELEASE ${savepoint}`);
            return result;
          } catch (error) {
            try {
              this.#db.exec(`ROLLBACK TO ${savepoint}`);
              this.#db.exec(`RELEASE ${savepoint}`);
            } catch {
              // ignore rollback errors if connection is no longer active
            }
            throw error;
          } finally {
            this.#transactionDepth = Math.max(0, this.#transactionDepth - 1);
          }
        }

        const beginSql = mode ? `BEGIN ${mode}` : "BEGIN";
        this.#db.exec(beginSql);
        this.#transactionDepth += 1;
        try {
          const result = fn(...args);
          if (result && typeof (result as any).then === "function") {
            throw new TypeError("Transaction function cannot return a promise");
          }
          this.#db.exec("COMMIT");
          return result;
        } catch (error) {
          try {
            this.#db.exec("ROLLBACK");
          } catch {
            // transaction may already be closed
          }
          throw error;
        } finally {
          this.#transactionDepth = Math.max(0, this.#transactionDepth - 1);
        }
      };

      const wrapper = ((...args: Parameters<F>) => runWithMode("", args)) as SqliteTransaction<F>;
      wrapper.default = (...args: Parameters<F>) => runWithMode("", args);
      wrapper.deferred = (...args: Parameters<F>) => runWithMode("DEFERRED", args);
      wrapper.immediate = (...args: Parameters<F>) => runWithMode("IMMEDIATE", args);
      wrapper.exclusive = (...args: Parameters<F>) => runWithMode("EXCLUSIVE", args);
      return wrapper;
    }

    async backup(destinationFile: string, options?: SqliteBackupOptions): Promise<SqliteBackupMetadata> {
      const state: SqliteBackupMetadata = { totalPages: 0, remainingPages: 0 };
      const transferred = await backup(this.#db, destinationFile, {
        rate: options?.rate ?? 100,
        progress: (info) => {
          state.totalPages = info.totalPages;
          state.remainingPages = info.remainingPages;
          options?.progress?.(info);
        },
      });
      return {
        totalPages: typeof transferred === "number" ? transferred : state.totalPages,
        remainingPages: 0,
      };
    }

    close(): this {
      this.#stmtCache.clear();
      if (this.#db.isOpen) {
        this.#db.close();
      }
      return this;
    }
  };
}

export async function loadSqliteDriver(): Promise<SqliteDatabaseConstructor> {
  if (!cachedSqliteConstructorPromise) {
    cachedSqliteConstructorPromise = importNodeSqlite()
      .then((sqliteModule) => createSqliteConstructor(sqliteModule))
      .catch((error) => {
        cachedSqliteConstructorPromise = null;
        throw error;
      });
  }
  return cachedSqliteConstructorPromise;
}
