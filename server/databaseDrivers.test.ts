import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { loadSqliteDriver } from "./databaseDrivers";

test("NodeSqliteDatabase defaults busy_timeout to 5000ms and honors explicit 0", async () => {
  const Database = await loadSqliteDriver();

  const defaultDb = new Database(":memory:");
  try {
    assert.equal(defaultDb.pragma("busy_timeout", { simple: true }), 5000);
  } finally {
    defaultDb.close();
  }

  const undefinedTimeoutDb = new Database(":memory:", { timeout: undefined });
  try {
    assert.equal(undefinedTimeoutDb.pragma("busy_timeout", { simple: true }), 5000);
  } finally {
    undefinedTimeoutDb.close();
  }

  const zeroTimeoutDb = new Database(":memory:", { timeout: 0 });
  try {
    assert.equal(zeroTimeoutDb.pragma("busy_timeout", { simple: true }), 0);
  } finally {
    zeroTimeoutDb.close();
  }

  const customTimeoutDb = new Database(":memory:", { timeout: 1234.9 });
  try {
    assert.equal(customTimeoutDb.pragma("busy_timeout", { simple: true }), 1234);
  } finally {
    customTimeoutDb.close();
  }
});

test("NodeSqliteStatement ignores unknown named parameters and normalizes array-wrapped named objects", async () => {
  const Database = await loadSqliteDriver();
  const db = new Database(":memory:");
  try {
    db.exec("CREATE TABLE named_items (id INTEGER PRIMARY KEY, flag INTEGER NOT NULL, note TEXT)");

    const insert = db.prepare("INSERT INTO named_items (id, flag, note) VALUES (:id, :flag, :note)");
    insert.run({ id: 1, flag: true, note: undefined, extraDtoField: "ignored" });
    insert.run([{ id: 2, flag: false, note: undefined, anotherUnusedKey: 42 }]);

    const selectOne = db.prepare("SELECT id, flag, note FROM named_items WHERE id = :id");
    assert.deepEqual(
      selectOne.get({ id: 1, unused: "x" }),
      { id: 1, flag: 1, note: null },
    );
    assert.deepEqual(
      selectOne.get([{ id: 2, unused: true, missing: undefined }]),
      { id: 2, flag: 0, note: null },
    );

    const selectByFlag = db.prepare("SELECT id, flag, note FROM named_items WHERE flag = :flag ORDER BY id");
    assert.deepEqual(
      selectByFlag.all([{ flag: true, extra: "ignored" }]),
      [{ id: 1, flag: 1, note: null }],
    );
    assert.deepEqual(
      Array.from(selectByFlag.iterate([{ flag: false, extra: undefined }])),
      [{ id: 2, flag: 0, note: null }],
    );
  } finally {
    db.close();
  }
});

test("NodeSqliteStatement handles large lastInsertRowid and safeIntegers(true) without ERR_OUT_OF_RANGE", async () => {
  const Database = await loadSqliteDriver();
  const db = new Database(":memory:");
  try {
    db.exec("CREATE TABLE rowid_items (id INTEGER PRIMARY KEY, label TEXT)");
    const insert = db.prepare("INSERT INTO rowid_items (id, label) VALUES (?, ?)");

    const smallResult = insert.run(1, "small");
    assert.equal(smallResult.changes, 1);
    assert.equal(smallResult.lastInsertRowid, 1);
    assert.equal(typeof smallResult.lastInsertRowid, "number");

    const largeId = BigInt(Number.MAX_SAFE_INTEGER) + 4n; // 9007199254740995n
    const largeResult = insert.run(largeId, "large");
    assert.equal(largeResult.changes, 1);
    assert.equal(largeResult.lastInsertRowid, largeId);
    assert.equal(typeof largeResult.lastInsertRowid, "bigint");

    // Failed run() must still restore readBigInts = false in finally.
    assert.throws(() => insert.run(1, "duplicate"));
    const afterErrorResult = insert.run(2, "after-error");
    assert.equal(afterErrorResult.lastInsertRowid, 2);
    assert.equal(typeof afterErrorResult.lastInsertRowid, "number");

    // safeIntegers(true) must preserve bigint even when within safe integer range.
    insert.safeIntegers(true);
    const safeSmallResult = insert.run(3, "safe-small");
    assert.equal(safeSmallResult.changes, 1);
    assert.equal(safeSmallResult.lastInsertRowid, 3n);
    assert.equal(typeof safeSmallResult.lastInsertRowid, "bigint");

    const safeLargeId = largeId + 1n;
    const safeLargeResult = insert.run(safeLargeId, "safe-large");
    assert.equal(safeLargeResult.lastInsertRowid, safeLargeId);
    assert.equal(typeof safeLargeResult.lastInsertRowid, "bigint");

    const select = db.prepare("SELECT id FROM rowid_items WHERE id = ?");
    assert.equal((select.get(3) as { id: unknown }).id, 3);
    select.safeIntegers(true);
    assert.equal((select.get(3) as { id: unknown }).id, 3n);
    assert.equal((select.get(largeId) as { id: unknown }).id, largeId);
    select.safeIntegers(false);
    assert.equal((select.get(3) as { id: unknown }).id, 3);
  } finally {
    db.close();
  }
});

test("NodeSqliteDatabase LRU statement cache isolates raw/pluck/object modes and invalidates on DDL", async () => {
  const Database = await loadSqliteDriver();
  const db = new Database(":memory:");
  try {
    db.exec("CREATE TABLE cache_items (id INTEGER PRIMARY KEY, val TEXT)");
    db.prepare("INSERT INTO cache_items (id, val) VALUES (?, ?)").run(1, "alpha");
    db.prepare("INSERT INTO cache_items (id, val) VALUES (?, ?)").run(2, "beta");

    const sql = "SELECT id, val FROM cache_items ORDER BY id";
    const asRaw = db.prepare(sql).raw(true);
    const asPluck = db.prepare(sql).pluck(true);
    const asObj = db.prepare(sql);
    assert.deepEqual(asRaw.all(), [[1, "alpha"], [2, "beta"]]);
    assert.deepEqual(asPluck.all(), [1, 2]);
    assert.deepEqual(asObj.all(), [{ id: 1, val: "alpha" }, { id: 2, val: "beta" }]);

    // Re-entrant iteration + cached get() must not clash
    const iterated: unknown[] = [];
    for (const row of asObj.iterate()) {
      iterated.push(row);
      assert.deepEqual(db.prepare("SELECT id, val FROM cache_items WHERE id = ?").get(1), { id: 1, val: "alpha" });
    }
    assert.equal(iterated.length, 2);

    // DDL exec invalidates cached statement cleanly
    db.exec("ALTER TABLE cache_items ADD COLUMN extra TEXT DEFAULT 'ok'");
    assert.deepEqual(db.prepare("SELECT id, val, extra FROM cache_items WHERE id = ?").get(1), {
      id: 1, val: "alpha", extra: "ok",
    });

    // DDL executed via prepare().run() (as executeRaw does during online migrations) must also invalidate cache
    const cachedSelectAll = db.prepare("SELECT * FROM cache_items WHERE id = ?");
    assert.deepEqual(cachedSelectAll.get(1), { id: 1, val: "alpha", extra: "ok" });
    db.prepare("ALTER TABLE cache_items ADD COLUMN note TEXT DEFAULT 'migrated'").run();
    assert.deepEqual(db.prepare("SELECT * FROM cache_items WHERE id = ?").get(1), {
      id: 1, val: "alpha", extra: "ok", note: "migrated",
    });
  } finally {
    db.close();
  }
});

test("load-test agent-package.json does not depend on better-sqlite3", () => {
  const pkgPath = path.resolve(process.cwd(), "scripts/load-test/agent-package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { dependencies?: Record<string, string> };
  assert.equal("better-sqlite3" in (pkg.dependencies ?? {}), false);
});
