// Read the resolved model on stdin. Report resource names and fields only.
import { readFileSync } from 'node:fs';

const project = process.argv[2];
const model = JSON.parse(readFileSync(0, 'utf8'));
const errors = [];
const dependencies = new Set();

function checkLabels(resource, labels) {
  if (labels?.['orch.managed'] !== 'true' || labels?.['orch.instance'] !== project) {
    errors.push(`${resource} needs orch.managed=true and orch.instance=${project}`);
  }
}

for (const [name, service] of Object.entries(model.services)) {
  checkLabels(`service ${name}`, service.labels);
  if (service.build) {
    checkLabels(`image ${service.image}`, service.build.labels);
    for (const tag of [service.image, ...(service.build.tags ?? [])]) {
      if (!tag?.startsWith(`${project}-`)) {
        errors.push(`service ${name} builds outside its project namespace (${tag})`);
      }
    }
  } else {
    dependencies.add(service.image);
  }
}

for (const kind of ['networks', 'volumes']) {
  for (const [name, resource] of Object.entries(model[kind])) {
    checkLabels(`${kind}.${name}`, resource.labels);
  }
}

// Restricted sandboxes: no route out, and no address of the Docker host on
// their bridge (a host service on 0.0.0.0 would answer there, outside the
// egress proxy). docs/docker.md, "Network egress".
const restricted = model.networks['sandboxes-restricted'];
for (const family of ['ipv4', 'ipv6']) {
  const option = `com.docker.network.bridge.gateway_mode_${family}`;
  if (restricted?.internal !== true || restricted.driver_opts?.[option] !== 'isolated') {
    errors.push(`networks.sandboxes-restricted needs internal: true and ${option}: isolated`);
  }
}

if (errors.length) {
  process.stderr.write(`e2e: invalid Compose isolation\n${errors.join('\n')}\n`);
  process.exitCode = 1;
} else {
  for (const image of dependencies) console.log(image);
}
