import { stdin, stdout, stderr } from 'node:process';
import { addAbortSignal, type Writable } from 'node:stream';
import { runCli } from './cli.js';

const cancellation = new AbortController();
const interrupt = () => {
  cancellation.abort();
};
process.once('SIGINT', interrupt);

async function readToken(): Promise<string> {
  if (stdin.isTTY) throw new Error('Provide the token on standard input or set ORCH_TOKEN.');
  let value = '';
  stdin.setEncoding('utf8');
  for await (const chunk of addAbortSignal(cancellation.signal, stdin) as AsyncIterable<string>) {
    value += chunk;
    if (value.length > 4096) throw new Error('The token input is too long.');
  }
  return value.trim();
}

function writer(stream: Writable): (text: string) => Promise<void> {
  stream.on('error', () => undefined); // write callbacks handle output errors.
  return (text) =>
    new Promise((resolve, reject) => {
      stream.write(text, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
}

try {
  process.exitCode = await runCli(process.argv.slice(2), {
    cwd: process.cwd(),
    env: process.env,
    readToken,
    writeOut: writer(stdout),
    writeError: writer(stderr),
    signal: cancellation.signal,
  });
} catch {
  // Output may have closed while the command was reporting an error.
  process.exitCode = cancellation.signal.aborted ? 130 : 1;
} finally {
  process.removeListener('SIGINT', interrupt);
}
