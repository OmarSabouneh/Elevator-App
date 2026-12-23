import pg from 'pg';
import { SCHEMA_SQL } from './schema.js';

const { Pool } = pg;

let pool;

function toPgParams(sql) {
  let n = 0;
  return sql.replace(/\?/g, () => `$${++n}`);
}

export async function initPostgres() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL is required for PostgreSQL');

  const useSsl =
    process.env.DATABASE_SSL !== 'false' &&
    (connectionString.includes('supabase') || process.env.DATABASE_SSL === 'true');

  pool = new Pool({
    connectionString,
    ssl: useSsl ? { rejectUnauthorized: false } : undefined,
  });

  try {
    await pool.query(SCHEMA_SQL);
    await pool.query('ALTER TABLE switch_state ADD COLUMN IF NOT EXISTS indefinite_until TIMESTAMPTZ');
    await pool.query('SELECT 1');
  } catch (err) {
    if (err.code === '28P01') {
      throw new Error(
        'Supabase password rejected. In server/.env fix DATABASE_URL: remove [ ] around the password, use the exact database password from Supabase → Settings → Database.'
      );
    }
    throw err;
  }
  return 'postgres';
}

export async function queryOne(sql, params = []) {
  const res = await pool.query(toPgParams(sql), params);
  return res.rows[0] ?? null;
}

export async function queryAll(sql, params = []) {
  const res = await pool.query(toPgParams(sql), params);
  return res.rows;
}

export async function execute(sql, params = []) {
  let q = toPgParams(sql);
  const upper = q.trim().toUpperCase();
  const appendedReturning = upper.startsWith('INSERT') && !upper.includes('RETURNING');
  if (appendedReturning) {
    q += ' RETURNING id';
  }
  try {
    const res = await pool.query(q, params);
    return { insertId: res.rows[0]?.id };
  } catch (err) {
    if (appendedReturning && err.message && err.message.includes('column "id" does not exist')) {
      const fallbackQuery = q.slice(0, -' RETURNING id'.length);
      const res = await pool.query(fallbackQuery, params);
      return { insertId: res.rows[0]?.id };
    }
    throw err;
  }
}

export async function pingPostgres() {
  if (!pool) return false;
  const res = await pool.query('SELECT 1 as ping');
  return res.rows[0]?.ping === 1;
}

