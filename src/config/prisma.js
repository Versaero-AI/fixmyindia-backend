// src/config/prisma.js
const { PrismaClient } = require('@prisma/client');
const { Pool } = require('pg');
const { PrismaPg } = require('@prisma/adapter-pg');

// Use the same DATABASE_URL you set in .env
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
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
