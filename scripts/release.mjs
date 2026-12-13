import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { PRODUCT_VERSION } from '../packages/protocol/src/product-version.ts';

const titles = new Map([
  ['feat', 'Features'],
  ['fix', 'Fixes'],
  ['perf', 'Performance'],
  ['refactor', 'Refactoring'],
  ['docs', 'Documentation'],
  ['test', 'Tests'],
  ['build', 'Build'],
  ['ci', 'CI'],
  ['chore', 'Maintenance'],
  ['style', 'Style'],
  ['revert', 'Reverts'],
]);

/** Formats the conventional commits in a Git revision range as a changelog section. */
function changelog(tag, range) {
  const subjects = execFileSync('git', ['log', '--no-merges', '--format=%s', range, '--'], {
    encoding: 'utf8',
  });
  const groups = new Map();
  for (const subject of subjects.split('\n')) {
    const commit = /^([a-z]+)(?:\(([^)]+)\))?(!)?: (.+)$/.exec(subject);
    if (commit === null) continue;
    const [, type, scope, breaking, summary] = commit;
    const group = groups.get(type) ?? [];
    group.push(`- ${breaking ? '**Breaking** ' : ''}${scope ? `**${scope}** ` : ''}${summary}`);
    groups.set(type, group);
  }
  if (groups.size === 0) throw new Error(`No conventional commits found in ${range}`);
  const sections = [...new Set([...titles.keys(), ...groups.keys()])]
    .filter((type) => groups.has(type))
    .map((type) => `### ${titles.get(type) ?? type}\n\n${groups.get(type).join('\n')}`);
  return `## ${tag}\n\n${sections.join('\n\n')}`;
}

/** Extracts the exact non-empty changelog section for the current release tag. */
function notes(tag) {
  const file = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
  const section = file
    .split(/^## /m)
    .slice(1)
    .find((entry) => entry.startsWith(`${tag}\n`));
  const body = section?.slice(tag.length).trim();
  if (!body) throw new Error(`CHANGELOG.md has no non-empty section headed "## ${tag}"`);
  return body;
}

try {
  const [command, tag, range = 'HEAD'] = process.argv.slice(2);
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(PRODUCT_VERSION)) {
    throw new Error(`Set PRODUCT_VERSION to a stable semantic version, got ${PRODUCT_VERSION}`);
  }
  if (command === 'version') {
    console.log(PRODUCT_VERSION);
  } else {
    if (tag !== `v${PRODUCT_VERSION}`)
      throw new Error(`Expected release tag v${PRODUCT_VERSION}, got ${tag}`);
    if (command === 'changelog') console.log(changelog(tag, range));
    else if (command === 'notes') console.log(notes(tag));
    else
      throw new Error('Usage: release.mjs version | (notes | changelog) vX.Y.Z [revision-range]');
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
