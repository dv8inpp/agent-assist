module.exports = {
  apps: [
    {
      name: 'agent-assist',
      script: 'index.js',
      cwd: __dirname,
      env: { NODE_ENV: 'production' },
      max_restarts: 10,
      restart_delay: 2000,
    },
  ],
};
