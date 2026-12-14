import { writeFileSync } from 'node:fs';

/** Records completed Vitest runs for the hosted CI retry wrapper. */
export default class VitestRetryReporter {
  onTestRunStart(specifications) {
    this.moduleCount = specifications.length;
    const retryFiles = process.env.ORCH_CI_VITEST_RETRY_FILES;
    if (!retryFiles) return;
    const expected = new Set(JSON.parse(retryFiles));
    const selected = new Set(specifications.map((spec) => spec.moduleId));
    // Vitest CLI file filters are substrings. Check the selection before workers run.
    if (selected.size !== expected.size || [...selected].some((file) => !expected.has(file))) {
      throw new Error('Vitest retry did not select exactly the requested files.');
    }
  }

  onTestRunEnd(modules, errors, reason) {
    const retry = Boolean(process.env.ORCH_CI_VITEST_RETRY_FILES);
    if ((!retry && reason !== 'failed') || errors.length || modules.length !== this.moduleCount) {
      return;
    }

    const states = modules.map((module) => module.state());
    if (states.some((state) => state === 'pending' || state === 'queued')) return;

    const files = modules.map((module, index) => {
      const state = states[index];
      const tests = retry
        ? [...module.children.allTests('passed')].map((test) => ({
            id: test.id,
            name: test.fullName,
          }))
        : [...module.children.allTests('failed')].map((test) => ({
            id: test.id,
            name: test.fullName,
            failure:
              test.result().errors[0]?.message?.trim().split(/\r?\n/, 1)[0] || 'Unknown failure',
          }));
      return { path: module.moduleId, state, tests };
    });
    writeFileSync(process.env.ORCH_CI_VITEST_REPORT, JSON.stringify({ reason, files }));
  }
}
