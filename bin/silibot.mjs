#!/usr/bin/env node
import { runCli } from '../dist/cli.js';

// `silibot doctor | head` closes the pipe early; that is not an error worth a stack trace.
process.stdout.on('error', (err) => {
  if (err.code !== 'EPIPE') throw err;
  process.exit(process.exitCode ?? 0);
});

try {
  const code = await runCli(process.argv.slice(2));
  process.exitCode = typeof code === 'number' ? code : 0;
} catch (err) {
  process.stderr.write(`Error: ${err?.message || String(err)}\n`);
  process.exitCode = 1;
}
