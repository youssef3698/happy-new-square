// Postgres in production, an embedded Postgres (PGlite) in ./.data for local work.
let db;

export async function getDb() {
  return (db ??= await connect());
}

async function connect() {
  if (process.env.DATABASE_URL) {
    const { default: pg } = await import("pg");
    const pool = new pg.Pool({
      connectionString: process.env.DATABASE_URL, max: 5, idleTimeoutMillis: 5000, connectionTimeoutMillis: 8000,
    });
    pool.on("error", (err) => console.error(err.message)); // a dropped idle connection is not fatal
    return pool;
  }
  if (process.env.VERCEL) throw new Error("DATABASE_URL is not set");
  const pglite = "@electric-sql/pglite"; // indirect so it stays out of the Vercel bundle
  const { PGlite } = await import(pglite);
  return new PGlite(process.env.PGLITE_DIR ?? ".data");
}

const runner = (conn) => async (sql, params = []) => (await conn.query(sql, params)).rows;

export const q = async (sql, params) => runner(await getDb())(sql, params);

// Runs fn(q) in a transaction.
export async function tx(fn) {
  const conn = await getDb();
  if (conn.transaction) return conn.transaction((t) => fn(runner(t)));
  const client = await conn.connect();
  try {
    await client.query("begin");
    const result = await fn(runner(client));
    await client.query("commit");
    return result;
  } catch (err) {
    await client.query("rollback").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function migrate() {
  const { readFile } = await import("node:fs/promises");
  const schema = await readFile(new URL("./schema.sql", import.meta.url), "utf8");
  const conn = await getDb();
  await (conn.exec ? conn.exec(schema) : conn.query(schema));
}
