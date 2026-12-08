import { SQL } from "bun";
import { normalizeConfig } from "../../../lib/sql_client";
import { executeQuery } from "../db_pool";

export const MAX_ROWS = 200;
const STATEMENT_TIMEOUT_MS = 15000;

export async function listTables(config: any): Promise<{ server_version: string; tables: any[] }> {
  const version = await executeQuery("SHOW server_version", config);
  const res = await executeQuery(
    `SELECT n.nspname AS schema, c.relname AS name,
            CASE c.relkind WHEN 'r' THEN 'table' WHEN 'p' THEN 'partitioned table'
              WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized view' ELSE 'foreign table' END AS type,
            obj_description(c.oid, 'pg_class') AS comment
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
        AND n.nspname <> 'information_schema' AND n.nspname NOT LIKE 'pg\\_%'
      ORDER BY 1, 2`,
    config
  );
  return { server_version: version.rows[0]?.server_version, tables: res.rows };
}

export async function getSchema(config: any, table: string, schema: string = "public") {
  const values = [schema, table];
  const target = `FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace`;
  const where = `n.nspname = $1 AND c.relname = $2`;
  const columns = await executeQuery(
    `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
            NOT a.attnotnull AS nullable, pg_get_expr(d.adbin, d.adrelid) AS default,
            col_description(c.oid, a.attnum) AS comment
       ${target}
       JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
       LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
      WHERE ${where}
      ORDER BY a.attnum`,
    config,
    { values }
  );
  if (columns.rows.length === 0) {
    throw new Error(`No table ${schema}.${table}. Call list_tables to see what exists.`);
  }
  const constraints = await executeQuery(
    `SELECT con.conname AS name, pg_get_constraintdef(con.oid) AS definition
       ${target}
       JOIN pg_catalog.pg_constraint con ON con.conrelid = c.oid
      WHERE ${where}
      ORDER BY 1`,
    config,
    { values }
  );
  const indexes = await executeQuery(
    `SELECT pg_get_indexdef(i.indexrelid) AS definition
       ${target}
       JOIN pg_catalog.pg_index i ON i.indrelid = c.oid
      WHERE ${where}`,
    config,
    { values }
  );
  return { schema, table, columns: columns.rows, constraints: constraints.rows, indexes: indexes.rows };
}

/**
 * Runs one SELECT in a READ ONLY transaction on its own connection. The bound LIMIT forces the
 * extended protocol, which refuses a second statement, so the SQL can't COMMIT its way out.
 */
export async function readQuery(config: any, sql: string, limit: number = 50) {
  const capped = Math.max(1, Math.min(Math.floor(Number(limit)) || 50, MAX_ROWS));
  const body = String(sql).trim().replace(/;+\s*$/, "");
  const db = new SQL({ ...normalizeConfig(config), max: 1 });
  try {
    const rows = await db.begin("read only", async (tx: any) => {
      await tx.unsafe(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`);
      return await tx.unsafe(`SELECT * FROM (\n${body}\n) AS postbird_agent_query LIMIT $1`, [capped]);
    });
    return { rows: Array.from(rows), limit: capped };
  } finally {
    await db.close().catch(() => {});
  }
}
