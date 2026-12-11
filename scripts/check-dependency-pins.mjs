import { readdirSync, readFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');

function check(condition, message) {
  if (!condition) {
    console.error(`F25: ${message}`);
    process.exitCode = 1;
  }
}

const lock = read('pnpm-lock.yaml');
const minimatchVersions = new Set(
  Array.from(lock.matchAll(/^ {2}minimatch@(\d+\.\d+\.\d+[^:]*):/gm), ([, version]) => version),
);
for (const version of minimatchVersions) {
  // GHSA-g3hv-75wg-m249 and GHSA-c859-jr93-m5j4 are both fixed in 11.0.8.
  const [major, minor, patch] = version.split('.').map(Number);
  check(
    major > 11 || (major === 11 && (minor > 0 || (minor === 0 && patch >= 8))),
    `pnpm-lock.yaml resolves minimatch ${version}; use 11.0.8 or later`,
  );
}

const server = JSON.parse(read('apps/server/package.json'));
for (const name of ['@nestjs/testing', '@types/supertest', 'supertest']) {
  check(
    !(name in server.devDependencies) && !(name in server.dependencies),
    `apps/server/package.json still declares unused ${name}`,
  );
}

const nodeVersion = read('.node-version').trim();
check(/^\d+\.\d+\.\d+$/.test(nodeVersion), '.node-version must pin a Node patch release');

for (const file of readdirSync(new URL('.github/workflows/', root))) {
  if (!/\.ya?ml$/.test(file)) continue;
  const path = `.github/workflows/${file}`;
  const workflow = read(path);
  for (const [, action, ref] of workflow.matchAll(/^\s*(?:-\s+)?uses:\s*([\w./-]+)@([^\r\n]+)/gm)) {
    check(
      /^[0-9a-f]{40}\s+#\s+v?\d+\.\d+\.\d+$/.test(ref),
      `${path}: pin ${action} to a full SHA with a version comment`,
    );
  }
  if (workflow.includes('uses: actions/setup-node@')) {
    check(
      /^\s*node-version-file:\s*\.node-version\s*$/m.test(workflow),
      `${path}: read Node from .node-version`,
    );
  }
}

for (const path of ['images/server/Dockerfile', 'images/sandbox/Dockerfile']) {
  const dockerfile = read(path);
  check(
    /^# syntax=docker\/dockerfile:\d+\.\d+\.\d+(?:@sha256:[0-9a-f]{64})?$/m.test(dockerfile),
    `${path}: pin the Dockerfile frontend to a patch release`,
  );
  const baseNodeVersion = dockerfile.match(
    /^ARG NODE_IMAGE=node:(\d+\.\d+\.\d+)-bookworm-slim@sha256:[0-9a-f]{64}$/m,
  )?.[1];
  check(
    baseNodeVersion === nodeVersion,
    `${path}: match .node-version and pin the Node base image to a full SHA-256 digest`,
  );
  for (const [, args] of dockerfile
    .replace(/\\\r?\n/g, '')
    .matchAll(/\bapt-get install ([^\r\n&]+)/g)) {
    const packages = args
      .trim()
      .split(/\s+/)
      .filter((arg) => !arg.startsWith('-'));
    for (const pkg of packages) {
      check(/^[\w.+-]+=[\w.+:~%-]+$/.test(pkg), `${path}: pin apt package ${pkg}`);
    }
  }
}

check(
  /\bnpm ci\b/.test(read('images/sandbox/Dockerfile')) &&
    readdirSync(new URL('images/sandbox/', root)).includes('package-lock.json'),
  'images/sandbox/Dockerfile must install the agent CLIs from a committed npm lockfile',
);
