#!/usr/bin/env node
// A fake agent CLI for the sign-in tests, never a real one: it prints a
// sign-in address the way Claude Code (`claude auth login`) or Codex
// (`codex login --device-auth`) does, reads a code from its input, and
// writes a dummy credential file in its home (CLAUDE_CONFIG_DIR or
// CODEX_HOME). No real credential is ever involved.
//
// FAKE_LOGIN_MODE:
//   claude       address, paste prompt, checks the code (FAKE_LOGIN_CODE)
//   codex        address and a one-time code, approves after FAKE_LOGIN_APPROVE_MS
//   codex-refuse address and code, then fails as an expired device code
//   silent       prints nothing and waits
//   foreign      prints an address on another site and waits
//   hang         like claude, but never ends once it got a code
// FAKE_LOGIN_CREDENTIAL: content of the dummy credential file.
// FAKE_LOGIN_NOISE: extra text printed, which the runner must never relay.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const mode = process.env.FAKE_LOGIN_MODE ?? 'claude';
const home = process.env.CLAUDE_CONFIG_DIR ?? process.env.CODEX_HOME ?? '';
const credential = process.env.FAKE_LOGIN_CREDENTIAL ?? 'dummy-credential-for-tests';
const noise = process.env.FAKE_LOGIN_NOISE ?? '';
const forever = () => setInterval(() => undefined, 60_000);

function writeCredential(name) {
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, name), JSON.stringify({ fake: credential }), { mode: 0o600 });
}

if (noise !== '') process.stderr.write(`debug: ${noise}\n`);

if (mode === 'silent') {
  forever();
} else if (mode === 'foreign') {
  process.stdout.write('Open https://login.example.com/oauth/authorize?state=1 to sign in\n');
  forever();
} else if (mode === 'codex' || mode === 'codex-refuse') {
  process.stdout.write('\nWelcome to Codex\n\nFollow these steps to sign in with ChatGPT:\n');
  process.stdout.write('1. Open this link in your browser and sign in\n');
  process.stdout.write('   \u001b[94mhttps://auth.openai.com/codex/device\u001b[0m\n');
  process.stdout.write('2. Enter this one-time code (expires in 15 minutes)\n');
  process.stdout.write('   \u001b[94mFAKE-C0DE1\u001b[0m\n');
  setTimeout(
    () => {
      if (mode === 'codex-refuse') {
        process.stderr.write('Error: device code expired\n');
        process.exit(1);
      }
      writeCredential('auth.json');
      process.stdout.write('Successfully logged in\n');
      process.exit(0);
    },
    Number(process.env.FAKE_LOGIN_APPROVE_MS ?? '200'),
  );
} else {
  // claude and hang
  const state = 'fakeState0123456789';
  const url = `https://claude.com/cai/oauth/authorize?code=true&client_id=fake&state=${state}`;
  process.stdout.write('\u001b[1mWelcome to Claude Code\u001b[0m\n');
  process.stdout.write(`Browser didn't open? Use the url below to sign in:\n\n`);
  process.stdout.write(`\u001b]8;;${url}\u0007${url}\u001b]8;;\u0007\n\n`);
  process.stdout.write('Paste code here if prompted > ');
  const lines = createInterface({ input: process.stdin });
  lines.once('line', (line) => {
    lines.close();
    if (mode === 'hang') {
      forever();
      return;
    }
    if (line.trim() !== (process.env.FAKE_LOGIN_CODE ?? '')) {
      process.stdout.write('\nOAuth error: invalid code\n');
      process.exit(1);
    }
    writeCredential('.credentials.json');
    process.stdout.write('\nLogin successful.\n');
    process.exit(0);
  });
}
