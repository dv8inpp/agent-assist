module.exports = {
  apps: [
    {
      name: 'agent-assist',
      script: 'index.js',
      cwd: __dirname,
      env: { NODE_ENV: 'production' },
      // the local embedding model makes the process ~500 MB; restart it before it can crowd the
      // license server on this 4 GB box
      max_memory_restart: '900M',
      max_restarts: 10,
      restart_delay: 2000,
      watch: true,
      ignore_watch: ['node_modules', '.git', 'logs', '*.log', 'public'],
      watch_delay: 1000,
    },
  ],
};
