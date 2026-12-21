import type { InstallationSettingsArea } from './area.js';

/** Sandbox settings: size, how many run at once, idle stop, isolation, project images. */
export const sandboxesArea: InstallationSettingsArea<'sandboxes'> = {
  area: 'sandboxes',
  servedFromStore: false,
  fromConfig: ({ sandbox }) => ({
    'sandboxes.defaultCpus': sandbox.cpus,
    'sandboxes.defaultMemoryBytes': sandbox.memoryBytes,
    // Without ORCH_SANDBOX_RESOURCE_MAX the ceiling is the starting size, which null stands for.
    'sandboxes.resourceMax':
      sandbox.resourceMax.cpus === sandbox.cpus &&
      sandbox.resourceMax.memoryBytes === sandbox.memoryBytes
        ? null
        : { cpus: sandbox.resourceMax.cpus, memoryBytes: sandbox.resourceMax.memoryBytes },
    'sandboxes.pidsLimit': sandbox.pidsLimit,
    'sandboxes.maxRunning': sandbox.maxActive,
    'sandboxes.idleStopMinutes': sandbox.idleStopMinutes,
    'sandboxes.isolation': sandbox.profile,
    'sandboxes.imageRegistries': [...sandbox.allowedRegistries].sort(),
    'sandboxes.dockerfileBuilds': sandbox.dockerfileBuilds,
  }),
};
