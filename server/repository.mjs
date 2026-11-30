import { DatabaseSync, backup } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";

// One indexed table per lifecycle. JSON bodies are versioned; credentials never enter exports.
export const kinds = [
  "users",
  "roles",
  "sessions",
  "conversations",
  "turns",
  "feedback",
  "jobs",
  "reviews",
  "documents",
  "exports",
  "settings",
  "events",
  "review_versions",
  "document_versions",
  "annotations",
  "annotation_versions",
  "imports",
  "asset_exports",
  "candidate_batches",
  "candidates",
  "training_jobs",
  "block_rules",
  "image_jobs",
  "departments",
  "entries",
  // 会话图片：先上传拿 image_id，再随语音轮提交；按 tenant/owner 隔离
  "voice_images",
  // 温室只读接入。两张表都只影响"能看什么"，不含任何设备控制语义。
  // greenhouse_identities：AI 用户 ↔ 温室用户 的关联（必须经上游验证，不许手填）
  // greenhouse_grants：AI 用户 → 棚 的逐棚授权
  "greenhouse_identities",
  "greenhouse_grants",
];
export async function openRepository({ filename, databaseUrl }) {
  const pool = databaseUrl
    ? new pg.Pool({ connectionString: databaseUrl, max: 5 })
    : null;
  if (!pool) fs.mkdirSync(path.dirname(filename), { recursive: true });
  const sqlite = pool ? null : new DatabaseSync(filename);
  if (sqlite)
    sqlite.exec(
      "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;",
    );
  const query = async (sql, args = [], client = pool) =>
    pool
      ? (await client.query(sql, args)).rows
      : sqlite.prepare(sql.replace(/\$\d+/g, "?")).all(...args);
  const execute = async (sql, args = [], client = pool) =>
    pool
      ? client.query(sql, args)
      : sqlite.prepare(sql.replace(/\$\d+/g, "?")).run(...args);
  // 建表包在一个事务里。SQLite 是 synchronous=FULL，每条 DDL 单独提交都要 fsync，
  // 30 多张表 × 2 条语句会拖到二十几秒（实测），而 DDL 不需要逐条持久化语义。
  // 一次事务既快又不改变任何一致性保证。
  if (sqlite) sqlite.exec("BEGIN IMMEDIATE");
  try {
    for (const kind of kinds) {
      await execute(
        `CREATE TABLE IF NOT EXISTS wb_${kind} (id TEXT PRIMARY KEY, tenant TEXT NOT NULL, owner TEXT NOT NULL, domain TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, body TEXT NOT NULL)`,
      );
      await execute(
        `CREATE INDEX IF NOT EXISTS wb_${kind}_scope ON wb_${kind}(tenant,owner,domain,status)`,
      );
    }
    if (sqlite) sqlite.exec("COMMIT");
  } catch (e) {
    if (sqlite) sqlite.exec("ROLLBACK");
    throw e;
  }
  function api(client) {
    const table = (k) => {
      if (!kinds.includes(k)) throw Error("Invalid repository kind");
      return `wb_${k}`;
    };
    return {
      /**
       * 按 id 取一条记录。
       *
       * **多租户下必须传 tenant**：只按 id 查会让 A 租户拿到 B 租户的记录
       * （只要猜到/拿到 id）。传 tenant 后查询带上租户条件，跨租户返回 null。
       *
       * 为什么保留"不传 tenant"的能力：有些调用是内部的、id 来自可信上下文
       * （如刚创建的记录）。但凡是 **id 来自请求参数** 的地方都必须传。
       */
      async get(k, id, tenant) {
        const rows = tenant
          ? await query(
              `SELECT body FROM ${table(k)} WHERE id=$1 AND tenant=$2`,
              [id, tenant],
              client,
            )
          : await query(
              `SELECT body FROM ${table(k)} WHERE id=$1`,
              [id],
              client,
            );
        return rows[0] ? JSON.parse(rows[0].body) : null;
      },
      async list(k, filters = {}) {
        const entries = Object.entries(filters);
        if (
          entries.some(
            ([key]) => !["tenant", "owner", "domain", "status"].includes(key),
          )
        )
          throw Error("Invalid filter");
        const where = entries.length
          ? " WHERE " +
            entries.map(([key], i) => `${key}=$${i + 1}`).join(" AND ")
          : "";
        return (
          await query(
            `SELECT body FROM ${table(k)}${where} ORDER BY created_at DESC,id DESC`,
            entries.map(([, v]) => v),
            client,
          )
        ).map((r) => JSON.parse(r.body));
      },
      async put(k, r) {
        await execute(
          `INSERT INTO ${table(k)}(id,tenant,owner,domain,status,created_at,body) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(id) DO UPDATE SET tenant=excluded.tenant,owner=excluded.owner,domain=excluded.domain,status=excluded.status,body=excluded.body`,
          [
            r.id,
            r.tenant || "park",
            r.owner || "",
            r.domain || "",
            r.status || "",
            r.created_at || new Date().toISOString(),
            JSON.stringify(r),
          ],
          client,
        );
        return r;
      },
      async remove(k, id) {
        await execute(`DELETE FROM ${table(k)} WHERE id=$1`, [id], client);
      },
    };
  }
  let tail = Promise.resolve();
  const repo = {
    ...api(pool),
    type: pool ? "postgresql" : "sqlite",
    transaction(fn) {
      const run = tail.then(async () => {
        const client = pool ? await pool.connect() : null;
        try {
          if (pool) {
            await client.query("BEGIN");
            await client.query("SELECT pg_advisory_xact_lock(487321)");
          } else sqlite.exec("BEGIN IMMEDIATE");
          const out = await fn(api(client));
          if (pool) await client.query("COMMIT");
          else sqlite.exec("COMMIT");
          return out;
        } catch (e) {
          if (pool) await client.query("ROLLBACK");
          else sqlite.exec("ROLLBACK");
          throw e;
        } finally {
          client?.release();
        }
      });
      tail = run.catch(() => {});
      return run;
    },
    async backup(target) {
      if (pool) throw Error("PostgreSQL 请使用 pg_dump");
      await tail;
      await backup(sqlite, target);
    },
    async close() {
      await tail;
      if (pool) await pool.end();
      else sqlite.close();
    },
  };
  return repo;
}
