#!/usr/bin/env node
import { runCli } from '../dist/cli.js';

try {
  const code = await runCli(process.argv.slice(2));
  process.exitCode = typeof code === 'number' ? code : 0;
} catch (err) {
  process.stderr.write(`Error: ${err?.message || String(err)}\n`);
  process.exitCode = 1;
}
