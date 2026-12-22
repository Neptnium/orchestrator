import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config/config.js';
import { decideImagePromptSupport } from './runner-image-capabilities.js';

describe('decideImagePromptSupport', () => {
  it('starts an image never seen, so its first runner teaches the server', () => {
    expect(decideImagePromptSupport(undefined)).toEqual({ allowed: true });
  });

  it('follows the last announcement of a known image', () => {
    expect(decideImagePromptSupport(['orchestrator.tools', 'orchestrator.prompts'])).toEqual({
      allowed: true,
    });
    expect(decideImagePromptSupport(['orchestrator.tools'])).toEqual({
      allowed: false,
      code: 'unsupported',
    });
    expect(decideImagePromptSupport([])).toEqual({ allowed: false, code: 'unsupported' });
  });
});

describe('ORCH_ORCHESTRATOR_PROMPT_RUNNER_IMAGES', () => {
  const base = {
    ORCH_DATABASE_URL: 'postgres://x',
    ORCH_ADMIN_EMAIL: 'admin@example.com',
    ORCH_ADMIN_PASSWORD: 'long-enough',
  };

  it('is ignored, only flagged for the start-up warning when set', () => {
    expect(loadConfig(base).sandbox.retiredPromptRunnerImagesSet).toBe(false);
    expect(
      loadConfig({ ...base, ORCH_ORCHESTRATOR_PROMPT_RUNNER_IMAGES: '' }).sandbox
        .retiredPromptRunnerImagesSet,
    ).toBe(false);
    for (const value of ['auto', 'a:1,b:2']) {
      expect(
        loadConfig({ ...base, ORCH_ORCHESTRATOR_PROMPT_RUNNER_IMAGES: value }).sandbox
          .retiredPromptRunnerImagesSet,
      ).toBe(true);
    }
  });
});
