import { defaultInstallationSettings } from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config/config.js';
import { isolationRefusals, startingCpuRefusals } from './sandbox-settings.js';

const config = (env: Record<string, string> = {}) =>
  loadConfig({ ORCH_DATABASE_URL: 'postgres://unused', NODE_ENV: 'production', ...env });

const values = (isolation: 'standard' | 'hardened', pidsLimit = 512) => ({
  ...defaultInstallationSettings(),
  'sandboxes.isolation': isolation,
  'sandboxes.pidsLimit': pidsLimit,
});

describe('isolationRefusals', () => {
  // The rule loadConfig applied to ORCH_SANDBOX_PROFILE, and the Kubernetes
  // provider applies to every hardened pod.
  it('refuses hardened Kubernetes sandboxes without a kubelet PID limit', () => {
    const kubernetes = config({ ORCH_SANDBOX_PROVIDER: 'kubernetes' });
    expect(isolationRefusals(values('hardened'), kubernetes)).toEqual([
      'Hardened sandboxes on Kubernetes need ORCH_KUBERNETES_POD_PIDS_LIMIT, the podPidsLimit of the kubelet on sandbox nodes.',
    ]);
    expect(isolationRefusals(values('standard'), kubernetes)).toEqual([]);
  });

  it('refuses a process limit below the kubelet PID limit of hardened Kubernetes sandboxes', () => {
    const kubernetes = config({
      ORCH_SANDBOX_PROVIDER: 'kubernetes',
      ORCH_KUBERNETES_POD_PIDS_LIMIT: '1024',
    });
    expect(isolationRefusals(values('hardened', 512), kubernetes)).toEqual([
      'Hardened sandboxes on Kubernetes need the processes in one sandbox (512) to be at least the kubelet podPidsLimit (1024).',
    ]);
    expect(isolationRefusals(values('hardened', 1024), kubernetes)).toEqual([]);
  });

  it('leaves Docker to its prerequisite check', () => {
    expect(isolationRefusals(values('hardened'), config())).toEqual([]);
  });
});

describe('startingCpuRefusals', () => {
  // Kubernetes counts CPU in millicores: a smaller starting CPU would be 0m.
  it('refuses a Kubernetes starting CPU below one millicore', () => {
    const kubernetes = config({ ORCH_SANDBOX_PROVIDER: 'kubernetes' });
    expect(startingCpuRefusals({ 'sandboxes.defaultCpus': 0.0001 }, kubernetes)).toEqual([
      'Kubernetes counts CPU in millicores: a sandbox starts with at least 0.001 vCPU.',
    ]);
    expect(startingCpuRefusals({ 'sandboxes.defaultCpus': 0.001 }, kubernetes)).toEqual([]);
  });

  it('accepts it on Docker, which takes fractions of a CPU', () => {
    expect(startingCpuRefusals({ 'sandboxes.defaultCpus': 0.0001 }, config())).toEqual([]);
  });
});
