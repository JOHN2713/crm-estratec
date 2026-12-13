/**
 * Production entry for the hosted deploy (Railway): applies database migrations, then
 * runs the API and the worker inside a single service so both share the media volume.
 * Locally keep using `pnpm dev` (separate processes via turbo).
 */
import { spawn } from 'node:child_process';

const run = (cmd, args) =>
  spawn(cmd, args, { stdio: 'inherit', shell: process.platform === 'win32' });

// Migrations are idempotent: apply them on every boot before serving traffic.
const migrate = run('pnpm', ['--filter', '@crm/db', 'db:migrate']);

migrate.on('error', (err) => {
  console.error('[backend] could not run migrations:', err);
  process.exit(1);
});

migrate.on('exit', (code) => {
  if (code !== 0) {
    console.error(`[backend] migrations failed (exit ${code})`);
    process.exit(code ?? 1);
  }

  const children = [
    run('pnpm', ['--filter', '@crm/api', 'start']),
    run('pnpm', ['--filter', '@crm/worker', 'start']),
  ];

  const shutdown = (signal) => {
    for (const child of children) child.kill(signal);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  // If either process dies, stop the other and exit non-zero so Railway restarts the service.
  for (const child of children) {
    child.on('exit', (exitCode, signal) => {
      console.error(`[backend] child exited (code=${exitCode}, signal=${signal}); stopping the rest`);
      shutdown('SIGTERM');
      process.exit(exitCode ?? 1);
    });
  }
});
