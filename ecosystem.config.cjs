// PM2 process file — production process manager (restarts, clustering, logs)
// Usage: pm2 start ecosystem.config.cjs --env production
module.exports = {
  apps: [
    {
      name: 'fixmyindia-api',
      script: 'src/server.js',
      instances: process.env.API_INSTANCES || 1, // set to 'max' once WS sessions are Redis-backed (they are)
      exec_mode: 'cluster',
      autorestart: true,
      max_restarts: 10,
      restart_delay: 2000,
      max_memory_restart: '512M',
      time: true,
      env: {
        NODE_ENV: 'development'
      },
      env_production: {
        NODE_ENV: 'production',
        // The dedicated fixmyindia-worker process drains the outbox here —
        // running both is safe (FOR UPDATE SKIP LOCKED) but wasteful.
        OUTBOX_WORKER: 'false'
      },
      // Drain on reload/deploy instead of killing in-flight requests
      kill_timeout: 11000,
      listen_timeout: 10000
    },
    {
      name: 'fixmyindia-ws',
      script: 'ws-server.js',
      instances: process.env.WS_INSTANCES || 1,
      exec_mode: 'cluster',
      autorestart: true,
      max_restarts: 10,
      restart_delay: 2000,
      max_memory_restart: '256M',
      time: true,
      env: { WS_PORT: 4001 },
      env_production: { WS_PORT: 4001 },
      kill_timeout: 11000
    },
    {
      // Transactional outbox publisher. Multi-instance safe (SKIP LOCKED),
      // so scaling this with `instances: max` only increases drain throughput.
      name: 'fixmyindia-worker',
      script: 'src/workers/run.js',
      instances: process.env.WORKER_INSTANCES || 1,
      exec_mode: 'fork',
      autorestart: true,
      max_restarts: 10,
      restart_delay: 2000,
      max_memory_restart: '256M',
      time: true,
      kill_timeout: 11000
    }
  ]
};
