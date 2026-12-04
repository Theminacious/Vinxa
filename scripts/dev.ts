const root = new URL('..', import.meta.url).pathname;

const procs = [
  Bun.spawn(['bun', 'run', 'dev:server'], {
    cwd: root,
    stdin: 'ignore',
    stdout: 'inherit',
    stderr: 'inherit',
  }),
  Bun.spawn(['bun', 'run', 'dev:web'], {
    cwd: root,
    stdin: 'ignore',
    stdout: 'inherit',
    stderr: 'inherit',
  }),
];

let stopping = false;
const shutdown = () => {
  if (stopping) return;
  stopping = true;
  for (const proc of procs) proc.kill();
  process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

await Promise.all(procs.map((proc) => proc.exited));
shutdown();
