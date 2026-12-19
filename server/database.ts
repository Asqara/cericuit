import {createHash} from 'node:crypto';
import {readdir, readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import type {Pool, PoolClient} from 'pg';

export async function inTransaction<T>(pool: Pool, operation: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let releaseError: Error | undefined;
  try {
    await client.query('BEGIN');
    const result = await operation(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      releaseError = rollbackError instanceof Error ? rollbackError : new Error('Rollback failed');
    }
    throw error;
  } finally {
    client.release(releaseError);
  }
}

export async function migrate(pool: Pool, directory = resolve('db/migrations')): Promise<void> {
  const entries = (await readdir(directory)).filter((entry) => /^\d+_[a-z_]+\.sql$/.test(entry)).sort();
  if (!entries.length) throw new Error('Database migration files are missing.');
  await inTransaction(pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(360712601)');
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name text PRIMARY KEY,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const applied = await client.query<{name: string; checksum: string}>('SELECT name, checksum FROM schema_migrations');
    const checksums = new Map(applied.rows.map(({name, checksum}) => [name, checksum]));
    for (const entry of entries) {
      const contents = await readFile(resolve(directory, entry), 'utf8');
      const checksum = createHash('sha256').update(contents).digest('hex');
      if (checksums.has(entry)) {
        if (checksums.get(entry) !== checksum) throw new Error(`Applied migration has changed: ${entry}`);
        continue;
      }
      await client.query(contents);
      await client.query('INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)', [entry, checksum]);
    }
  });
}

export async function cleanExpiredData(pool: Pool): Promise<void> {
  await pool.query(`DELETE FROM magic_links WHERE expires_at <= now()`);
  await pool.query(`DELETE FROM auth_sessions WHERE expires_at <= now()`);
  await pool.query(`DELETE FROM request_limits WHERE expires_at <= now()`);
}
