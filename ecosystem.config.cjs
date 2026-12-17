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
        NODE_ENV: 'production'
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
      // Both environments must be explicit for BOTH apps: PM2 merges `env`
      // and only overlays `env_production` when `--env production` is given,
      // and it never sets NODE_ENV itself. Without `NODE_ENV: 'production'`
      // here the ws node would start through the documented production
      // command while still running in development mode.
      env: { NODE_ENV: 'development', WS_PORT: 4001 },
      env_production: { NODE_ENV: 'production', WS_PORT: 4001 },
      kill_timeout: 11000
    }
  ]
};
