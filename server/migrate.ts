import pg from 'pg';
import {migrate} from './database.js';

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error('DATABASE_URL is required.');
const pool = new pg.Pool({connectionString});
try {
  await migrate(pool);
  console.info('Database migrations applied.');
} finally {
  await pool.end();
}
