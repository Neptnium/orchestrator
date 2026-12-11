import { execFileSync } from 'node:child_process';

const [action, project] = process.argv.slice(2);
const prefix = `${project}-`;
const errors = [];

function docker(...args) {
  return execFileSync('docker', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function list(kind, filter) {
  const args = [];
  let format = '{{.ID}} {{.Name}}';
  if (kind === 'container') {
    args.push('--all');
    format = '{{.ID}} {{.Names}}';
  } else if (kind === 'volume') {
    format = '{{.Name}} {{.Name}}';
  } else if (kind === 'image') {
    args.push('--all', '--no-trunc');
    format = '{{.ID}} {{if ne .Repository "<none>"}}{{.Repository}}:{{.Tag}}{{end}}';
  }
  const output = docker(kind, 'ls', ...args, '--filter', filter, '--format', format);
  return output ? output.split('\n').map((line) => line.trim().split(' ')) : [];
}

function resources(kind) {
  const rows = [
    ...list(kind, `label=com.docker.compose.project=${project}`),
    ...list(kind, `label=orch.instance=${project}`),
  ];
  if (kind === 'image') rows.push(...list(kind, `reference=${prefix}*`));
  return Array.from(new Map(rows.map(([id, name]) => [name ?? id, { id, name }])).values());
}

function owned(kind, ref) {
  const labels = JSON.parse(
    docker(
      kind,
      'inspect',
      '--format',
      kind === 'image' || kind === 'container' ? '{{json .Config.Labels}}' : '{{json .Labels}}',
      ref,
    ),
  );
  return labels?.['orch.managed'] === 'true' && labels?.['orch.instance'] === project;
}

function check(kind, { id, name }) {
  const description = `${kind} ${name ?? id}`;
  // Remove images by tag to preserve any aliases outside this project.
  const ref = kind === 'image' ? (name ?? id) : id;
  try {
    if (action === 'empty') throw new Error('unexpected resource');
    if (!owned(kind, ref))
      throw new Error(`expected orch.managed=true and orch.instance=${project}`);
    if (kind === 'image' && name && !name.startsWith(prefix)) {
      throw new Error('image tag is outside the project namespace');
    }
    if (action === 'remove') {
      const options = kind === 'container' ? ['--force'] : kind === 'image' ? ['--no-prune'] : [];
      docker(kind, 'rm', ...options, ref);
    } else {
      if (kind === 'container') {
        const mounts = JSON.parse(docker(kind, 'inspect', '--format', '{{json .Mounts}}', ref));
        for (const mount of mounts ?? []) {
          if (mount.Type === 'volume' && !owned('volume', mount.Name)) {
            throw new Error(`mounted volume ${mount.Name} lacks the project ownership labels`);
          }
        }
      }
      console.log(`e2e: ${description} (orch.managed=true, orch.instance=${project})`);
    }
  } catch (error) {
    errors.push(`${description}: ${error.message}`);
  }
}

// Stop provisioning before taking the container inventory for teardown.
if (action === 'remove') {
  const server = resources('container').find(({ name }) => name === `${prefix}server-1`);
  if (server) check('container', server);
}
for (const kind of ['container', 'volume', 'network', 'image']) {
  for (const resource of resources(kind)) check(kind, resource);
}

if (errors.length) {
  process.stderr.write(`e2e: Docker isolation check failed for ${project}\n${errors.join('\n')}\n`);
  process.exitCode = 1;
}
