/**
 * Entry point of the `orch-browser` executable (`bundle.mjs` builds it into
 * `dist/orch-browser.cjs`, which the sandbox image installs on the `PATH`).
 *
 * @packageDocumentation
 */
import { runCli } from './cli.js';

void runCli(process.argv.slice(2), process.env, {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  cwd: process.cwd(),
}).then((status) => {
  process.exitCode = status;
});
