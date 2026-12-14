import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(import.meta.url);
const reporter = fileURLToPath(new URL('./vitest-retry-reporter.mjs', import.meta.url));
const root = fileURLToPath(new URL('../../', import.meta.url));

function pnpm(args, cwd = root, env = process.env) {
  const result = spawnSync('pnpm', args, { cwd, env, stdio: 'inherit' });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

function readReport(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

function vitest(target, cwd, report, args, retryFiles) {
  return pnpm(['run', target, '--reporter=default', `--reporter=${reporter}`, ...args], cwd, {
    ...process.env,
    ORCH_CI_VITEST_REPORT: report,
    ORCH_CI_VITEST_RETRY_FILES: retryFiles ? JSON.stringify(retryFiles) : '',
  });
}

function runPackage(target, work, args) {
  const cwd = process.cwd();
  const command = JSON.parse(readFileSync('package.json', 'utf8')).scripts?.[target];
  if (!command) return 0;
  if (!/^vitest run(?:\s|$)/.test(command)) return pnpm(['run', target], cwd);

  const report = join(work, `initial-${process.pid}.json`);
  const status = vitest(target, cwd, report, args);
  if (status !== 1) return status;

  const result = readReport(report);
  const failed = result?.files.filter((file) => file.state === 'failed');
  if (result?.reason !== 'failed' || !failed?.length || failed.some((file) => !file.tests.length)) {
    return status;
  }

  writeFileSync(join(work, `retry-${process.pid}.json`), JSON.stringify({ cwd, failed }));
  return 0;
}

function annotationText(text) {
  return text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
}

function tableCell(text) {
  return text
    .replace(/[&<>|\\`]/g, (character) => `&#${character.charCodeAt(0)};`)
    .replace(/[\r\n]/g, ' ');
}

function reportFlakes(flakes) {
  if (!flakes.length) return;
  const rows = flakes.map(({ file, name, failure }) => {
    console.log(`::warning title=Flaky test::${annotationText(`${file} > ${name}`)}`);
    return `| ${[file, name, failure].map(tableCell).join(' | ')} |`;
  });
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) {
    appendFileSync(
      summary,
      [
        '\n## Flaky tests\n',
        '| File | Test | First failure line |',
        '| --- | --- | --- |',
        ...rows,
        '',
      ].join('\n'),
    );
  }
}

function runStep(target, args) {
  const work = mkdtempSync(join(tmpdir(), 'vitest-ci-'));
  try {
    const concurrency = target === 'test:integration' ? ['--workspace-concurrency=1'] : [];
    const status = pnpm([
      '-r',
      ...concurrency,
      'exec',
      'node',
      script,
      'package',
      target,
      work,
      ...args,
    ]);
    if (status !== 0) return status;

    const groups = readdirSync(work)
      .filter((name) => name.startsWith('retry-'))
      .map((name) => readReport(join(work, name)));
    const count = groups.reduce((total, { failed }) => total + failed.length, 0);
    if (count > 3) {
      console.log(`Skipping Vitest retry: ${count} failed files exceed the limit of 3.`);
      return 1;
    }

    let retryStatus = 0;
    const flakes = [];
    for (const [index, { cwd, failed }] of groups.entries()) {
      // The first run already applied the shard. Sharding the filtered list would drop files.
      const files = failed.map((file) => file.path);
      const report = join(work, `rerun-${index}.json`);
      console.log(
        `Retrying Vitest files once:\n${files.map((file) => relative(root, file)).join('\n')}`,
      );
      const status = vitest(target, cwd, report, files, files);
      const result = readReport(report);
      retryStatus ||= status || (result?.reason === 'passed' ? 0 : 1);
      const retriedFiles = new Map(result?.files.map((file) => [file.path, file]));
      for (const file of failed) {
        const passed = new Map(
          retriedFiles.get(file.path)?.tests.map((test) => [test.id, test.name]),
        );
        for (const test of file.tests) {
          if (passed.get(test.id) === test.name) {
            flakes.push({
              file: relative(root, file.path),
              name: test.name,
              failure: test.failure,
            });
          } else {
            retryStatus ||= 1;
          }
        }
      }
    }
    reportFlakes(flakes);
    return retryStatus;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const [target, ...args] = process.argv.slice(2);
process.exitCode =
  target === 'package' ? runPackage(args[0], args[1], args.slice(2)) : runStep(target, args);
