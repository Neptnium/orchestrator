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

if (errors.length) {
  process.stderr.write(`e2e: invalid Compose isolation\n${errors.join('\n')}\n`);
  process.exitCode = 1;
} else {
  for (const image of dependencies) console.log(image);
}
