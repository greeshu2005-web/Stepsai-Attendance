'use strict';
// Postgres (Supabase) storage. Set DATABASE_URL to the connection string.
// Tables live in the "attendance_portal" schema (see schema.sql).
const { Pool } = require('pg');

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is not set. Add it in your host\'s environment variables.');
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === 'false' ? false : { rejectUnauthorized: false },
  max: 5,
});

// Turn "?" placeholders into $1, $2, ... so the SQL reads like before.
function toPg(sql) {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

// Small helper with the same shape as before, but async: get / all / run.
function prepare(sql) {
  const text = toPg(sql);
  return {
    async get(...params) {
      const { rows } = await pool.query(text, params);
      return rows[0];
    },
    async all(...params) {
      const { rows } = await pool.query(text, params);
      return rows;
    },
    async run(...params) {
      const r = await pool.query(text, params);
      return { changes: r.rowCount, rows: r.rows };
    },
  };
}

module.exports = { prepare, close: () => pool.end() };
