// src/config/prisma.js
const { PrismaClient } = require('@prisma/client');
const { Pool } = require('pg');
const { PrismaPg } = require('@prisma/adapter-pg');

// Use the same DATABASE_URL you set in .env
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  // DB-10 (Phase 2 M4): explicit pool bounds to prevent exhaustion and
  // unbounded query hangs. Default pg max=10 is too low for clustered PM2.
  // statement_timeout protects against runaway queries; connectionTimeoutMillis
  // fails fast when the DB is unreachable instead of queueing forever.
  max: Math.min(20, Number.parseInt(process.env.PG_POOL_MAX, 10) || 20),
  connectionTimeoutMillis: 5000,
  statement_timeout: 30000,
  idleTimeoutMillis: 30000,
});

// Create Prisma adapter for PostgreSQL
const adapter = new PrismaPg(pool);

// Prisma 7: must pass a valid options object (with adapter)
const prisma = new PrismaClient({
  adapter,
  // Optional logs
  log: ['error', 'warn'],
});

module.exports = prisma;
