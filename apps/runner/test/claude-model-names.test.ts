// What a Claude sign-in or model refresh reports as the account's models
// (docs/protocol.md, "Agent accounts"): the names Claude Code's adapter
// gives, version included, the default row named after the model it runs,
// and the older versions Claude Code knows, outside its picker. Always with
// fake commands: a real CLI never runs in tests (test/setup.ts).
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { claudeModelName, probeClaudeModels } from '../src/drivers/claude-code-driver.js';
import type { AgentLoginConfig } from '../src/login/agent-login.js';
import {
  claudeCandidateIds,
  knownClaudeModels,
  MAX_CLAUDE_CANDIDATES,
} from '../src/login/claude-known-models.js';
import { readLoginMetadata, readProbeModels } from '../src/login/login-metadata.js';

/** What the fake commands answer. */
interface Scenario {
  /**
   * Rows of the adapter's `model` option, with what the adapter offers once
   * the row is the current model: its effort levels, fast mode, Ultracode.
   * `refuses`: Claude Code refuses to select it.
   */
  rows: {
    value: string;
    name: string;
    description?: string;
    efforts?: string[];
    fast?: boolean;
    ultracode?: boolean;
    refuses?: boolean;
  }[];
  /** Write each selection in the journal. */
  noteSelections?: boolean;
  /** Rows of the native CLI's `list_models`. */
  native: { value: string; displayName: string; resolvedModel?: string; efforts?: string[] }[];
  /** Models Claude Code has itself; `null`: the adapter refuses the request. */
  builtIn: { id: string; name: string }[] | null;
  /** Candidates Claude Code knows, by id: its name, or the built-in model it is. */
  known?: Record<string, { name: string } | { sameAs: string }>;
}

const FIXTURE = `
  const fs = require('node:fs');
  const { mode, scenario, journal } = JSON.parse(process.argv[1]);
  const note = (text) => fs.appendFileSync(journal, text + '\\n');
  if (mode === 'status') {
    console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'alex@example.com' }));
  } else {
    require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
      const { id, method, params, type, request_id, request } = JSON.parse(line);
      if (mode === 'native') {
        if (type !== 'control_request' || request.subtype !== 'list_models') process.exit(1);
        note('native list_models');
        console.log(JSON.stringify({ type: 'control_response', response: {
          subtype: 'success', request_id, response: { models: scenario.native.map((row) => ({
            value: row.value, displayName: row.displayName, description: 'A model',
            ...(row.resolvedModel === undefined ? {} : { resolvedModel: row.resolvedModel }),
            supportedEffortLevels: row.efforts ?? [],
          })) },
        }}));
        return;
      }
      const answer = (result) => console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
      // The options as adapter 0.119.2 builds them (session-config-options.js
      // \`buildConfigOptions\`): the rows, each with its effort levels for a
      // client that declared the AIR extension, then effort, fast mode and
      // Ultracode of the CURRENT model only.
      const toggle = (id) => ({
        type: 'select', id, category: id === 'fast' ? 'speed' : 'model_config', name: id,
        currentValue: 'off', options: [{ value: 'off', name: 'Off' }, { value: 'on', name: 'On' }],
      });
      const optionsFor = (current) => {
        const row = scenario.rows.find((candidate) => candidate.value === current);
        if (row === undefined) return [];
        return [
          {
            type: 'select', id: 'model', category: 'model', name: 'Model', currentValue: current,
            options: scenario.rows.map(({ value, name, description, efforts }) => ({
              value, name, ...(description === undefined ? {} : { description }),
              ...(globalThis.air && efforts !== undefined && efforts.length > 0 ? { _meta: { jetbrains: {
                air: { version: 1, reasoningEfforts: { values: efforts, recommended: efforts[0] } },
              } } } : {}),
            })),
          },
          ...(row.efforts === undefined || row.efforts.length === 0 ? [] : [{
            type: 'select', id: 'effort', category: 'thought_level', name: 'Effort',
            currentValue: 'default',
            options: ['default', ...row.efforts].map((value) => ({ value, name: value })),
          }]),
          ...(row.fast === true ? [toggle('fast')] : []),
          ...(row.ultracode === true ? [toggle('ultracode')] : []),
        ];
      };
      if (method === 'initialize') {
        globalThis.air = params.clientCapabilities?._meta?.jetbrains?.air !== undefined;
        return answer({ protocolVersion: params.protocolVersion });
      }
      if (method === 'session/new') {
        note('adapter session/new');
        return answer({ sessionId: 'fixture', configOptions: optionsFor(scenario.rows[0]?.value) });
      }
      if (method === 'session/set_config_option' && params.configId === 'model') {
        if (scenario.noteSelections === true) note('adapter select ' + params.value);
        const row = scenario.rows.find((candidate) => candidate.value === params.value);
        if (row === undefined || row.refuses === true) {
          return console.log(JSON.stringify({
            jsonrpc: '2.0', id, error: { code: -32603, message: 'Internal error' },
          }));
        }
        return answer({ configOptions: optionsFor(params.value) });
      }
      if (method === '_providers/models') {
        const candidates = params.candidateModels ?? [];
        note('adapter known models ' + JSON.stringify(candidates));
        if (scenario.builtIn === null) {
          return console.log(JSON.stringify({
            jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' },
          }));
        }
        const knownModels = [...scenario.builtIn];
        const knownCandidates = [];
        for (const candidate of candidates) {
          const known = (scenario.known ?? {})[candidate];
          if (known === undefined) continue;
          if (known.sameAs !== undefined) {
            knownCandidates.push({ id: candidate, knownId: known.sameAs });
          } else {
            knownModels.push({ id: candidate, name: known.name });
            knownCandidates.push({ id: candidate, knownId: candidate });
          }
        }
        return answer({ knownModels, knownCandidates });
      }
      process.exit(1);
    });
  }
`;

const homes: string[] = [];
afterEach(async () => {
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
});

async function setUp(
  scenario: Scenario,
): Promise<{ config: AgentLoginConfig; journal: () => Promise<string[]> }> {
  const home = await mkdtemp(join(tmpdir(), 'claude-model-names-'));
  homes.push(home);
  const journal = join(home, 'journal.log');
  const command = (mode: 'status' | 'acp' | 'native') => [
    process.execPath,
    '-e',
    FIXTURE,
    JSON.stringify({ mode, scenario, journal }),
  ];
  return {
    config: {
      serverUrl: 'http://127.0.0.1:9',
      loginId: 'login-fixture',
      runnerToken: 'test-sign-in-token-0123456789',
      agent: 'claude-code',
      agentHome: home,
      probe: 'cli_login',
      identityCommand: command('status'),
      modelCommand: command('acp'),
      fullModelCommand: command('native'),
    },
    journal: async () =>
      (await readFile(journal, 'utf8').catch(() => '')).split('\n').filter((line) => line !== ''),
  };
}

const env = { PATH: process.env['PATH'] ?? '' };
const probe = (config: AgentLoginConfig) =>
  readProbeModels(config, 'CLAUDE_CONFIG_DIR', env, AbortSignal.timeout(20_000), null);

/** What the installed adapter and CLI report for a subscription account. */
const SUBSCRIPTION: Scenario = {
  rows: [
    { value: 'default', name: 'Default (recommended)', description: 'Opus' },
    { value: 'opus', name: 'Opus 5.5', description: 'Most capable for complex work' },
    { value: 'sonnet', name: 'Sonnet 5.5', description: 'Best for everyday tasks' },
    { value: 'haiku', name: 'Haiku 5.5', description: 'Fastest for quick answers' },
  ],
  native: [
    { value: 'default', displayName: 'Default (recommended)', resolvedModel: 'claude-opus-5-5' },
    { value: 'opus', displayName: 'Opus', resolvedModel: 'claude-opus-5-5', efforts: ['high'] },
    { value: 'sonnet', displayName: 'Sonnet', resolvedModel: 'claude-sonnet-5-5' },
    { value: 'haiku', displayName: 'Haiku', resolvedModel: 'claude-haiku-5-5' },
  ],
  builtIn: [
    { id: 'claude-opus-5-5', name: 'Opus 5.5' },
    { id: 'claude-sonnet-5-5', name: 'Sonnet 5.5' },
    { id: 'claude-haiku-5-5', name: 'Haiku 5.5' },
  ],
  known: {
    'claude-opus-5-4': { name: 'Opus 5.4' },
    'claude-opus-4-8': { name: 'Opus 4.8' },
    // Another spelling of a model the picker already has.
    'claude-opus-5': { sameAs: 'claude-opus-5-5' },
    'claude-sonnet-4-6': { name: 'Sonnet 4.6' },
  },
};

describe('the models of a Claude sign-in account', () => {
  it('keeps the version in each name and names the default after the model it runs', async () => {
    const { config } = await setUp(SUBSCRIPTION);
    const { models, modelsIncomplete } = await probe(config);
    expect(
      models.filter(({ featured }) => featured !== false).map(({ id, label }) => [id, label]),
    ).toEqual([
      ['default', 'Default (Opus 5.5)'],
      ['opus', 'Opus 5.5'],
      ['sonnet', 'Sonnet 5.5'],
      ['haiku', 'Haiku 5.5'],
    ]);
    // The alias stays the stored value, and the adapter's options are kept.
    const opus = models.find(({ id }) => id === 'opus');
    expect(opus).toMatchObject({ featured: true, supportedEfforts: ['high'] });
    expect(opus?.supportedOptions?.autoCompactWindows).toEqual(['200k', '500k', '1m']);
    expect(models.find(({ id }) => id === 'default')?.isDefault).toBe(true);
    expect(modelsIncomplete).toBeUndefined();
  });

  it('lists the older versions Claude Code knows under "More models"', async () => {
    const { config, journal } = await setUp(SUBSCRIPTION);
    const { models, modelsIncomplete } = await probe(config);
    expect(
      models.filter(({ featured }) => featured === false).map(({ id, label }) => [id, label]),
    ).toEqual([
      ['claude-opus-5-4', 'Opus 5.4'],
      ['claude-opus-4-8', 'Opus 4.8'],
      ['claude-sonnet-4-6', 'Sonnet 4.6'],
    ]);
    expect(models.find(({ id }) => id === 'claude-opus-4-8')).toMatchObject({
      isDefault: false,
      supportedEfforts: [],
    });

    expect(modelsIncomplete).toBeUndefined();

    // The picker's rows first, as before; then one request without
    // candidates and one with all of them: one Claude Code at a time.
    const lines = await journal();
    expect(lines.map((line) => line.replace(/ \[.*$/, ''))).toEqual([
      'adapter session/new',
      'native list_models',
      'adapter known models',
      'adapter known models',
    ]);
    expect(lines[2]).toBe('adapter known models []');
    const asked = JSON.parse(lines[3]!.slice('adapter known models '.length)) as string[];
    // Built from what Claude Code reported: same families, this major and the one before.
    expect(asked).toContain('claude-opus-5-4');
    expect(asked).toContain('claude-opus-4-0');
    expect(asked).toContain('claude-haiku-4-9');
    expect(asked).not.toContain('claude-opus-5-5');
    expect(asked.some((id) => id.startsWith('claude-opus-3'))).toBe(false);
    expect(asked.every((id) => /^claude-(opus|sonnet|haiku)-[45](-\d)?$/.test(id))).toBe(true);
    expect(asked.length).toBeLessThanOrEqual(100);
  });

  it('keeps the main list when the adapter refuses the extra request, and says the list is incomplete', async () => {
    const { config } = await setUp({ ...SUBSCRIPTION, builtIn: null });
    const warnings: string[] = [];
    const { models, modelsIncomplete } = await readProbeModels(
      config,
      'CLAUDE_CONFIG_DIR',
      env,
      AbortSignal.timeout(20_000),
      null,
      (message) => warnings.push(message),
    );
    expect(models.map(({ id, label, featured }) => [id, label, featured])).toEqual([
      ['default', 'Default (Opus 5.5)', true],
      ['opus', 'Opus 5.5', true],
      ['sonnet', 'Sonnet 5.5', true],
      ['haiku', 'Haiku 5.5', true],
    ]);
    expect(warnings).toEqual(['Claude Code did not list its other models']);
    // Not an answer: the server keeps the older versions it already had.
    expect(modelsIncomplete).toBe(true);
  });

  it('adds nothing when Claude Code knows none of the candidates', async () => {
    const { config } = await setUp({ ...SUBSCRIPTION, known: {} });
    const { models, modelsIncomplete } = await probe(config);
    expect(models.map(({ id }) => id)).toEqual(['default', 'opus', 'sonnet', 'haiku']);
    // An answer: Claude Code knows no other version, and the server may forget the old ones.
    expect(modelsIncomplete).toBeUndefined();
  });

  it('derives the version from the concrete model when only the native list answers', async () => {
    // An adapter that reports no model option: the native rows are all there is.
    const { config } = await setUp({ ...SUBSCRIPTION, rows: [], builtIn: null });
    const { models } = await probe(config);
    expect(models.map(({ id, label }) => [id, label])).toEqual([
      ['default', 'Default (Opus 5.5)'],
      ['opus', 'Opus 5.5'],
      ['sonnet', 'Sonnet 5.5'],
      ['haiku', 'Haiku 5.5'],
    ]);
  });

  it('reports the names at a sign-in and leaves the older versions to a refresh', async () => {
    const { config, journal } = await setUp(SUBSCRIPTION);
    const { probe: _probe, ...signIn } = config;
    const metadata = await readLoginMetadata(
      { ...signIn, command: ['fake-cli'] },
      'CLAUDE_CONFIG_DIR',
      env,
      AbortSignal.timeout(20_000),
    );
    expect(metadata.email).toBe('alex@example.com');
    expect(metadata.models?.map(({ id, label, featured }) => [id, label, featured])).toEqual([
      ['default', 'Default (Opus 5.5)', true],
      ['opus', 'Opus 5.5', true],
      ['sonnet', 'Sonnet 5.5', true],
      ['haiku', 'Haiku 5.5', true],
    ]);
    // A sign-in's success is reported once this returns: it never waits for
    // the optional request. The server keeps what it knew and a refresh asks.
    expect(metadata.modelsIncomplete).toBe(true);
    expect(await journal()).toEqual(['adapter session/new', 'native list_models']);
  });
});

/** A subscription account on Claude Code 2.1.355: what each row is offered once selected. */
const WITH_OPTIONS: Scenario = {
  noteSelections: true,
  rows: [
    {
      value: 'default',
      name: 'Default (recommended)',
      description: 'Opus 5.6',
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      fast: true,
      ultracode: true,
    },
    {
      value: 'opus',
      name: 'Opus 5.6',
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      fast: true,
      ultracode: true,
    },
    {
      value: 'sonnet',
      name: 'Sonnet 5.6',
      efforts: ['low', 'medium', 'high', 'xhigh'],
      ultracode: true,
    },
    { value: 'haiku', name: 'Haiku 5.5', efforts: ['low', 'medium', 'high'] },
    // Claude Code refuses to select it for this account.
    { value: 'restricted', name: 'Opus 5.6 (1M context)', efforts: ['high'], refuses: true },
  ],
  native: [
    { value: 'default', displayName: 'Default (recommended)', resolvedModel: 'claude-opus-5-6' },
    { value: 'opus', displayName: 'Opus', resolvedModel: 'claude-opus-5-6' },
    { value: 'sonnet', displayName: 'Sonnet', resolvedModel: 'claude-sonnet-5-6' },
    { value: 'haiku', displayName: 'Haiku', resolvedModel: 'claude-haiku-5-5' },
  ],
  builtIn: [
    { id: 'claude-opus-5-6', name: 'Opus 5.6' },
    { id: 'claude-sonnet-5-6', name: 'Sonnet 5.6' },
    { id: 'claude-haiku-5-5', name: 'Haiku 5.5' },
  ],
  known: { 'claude-opus-5-5': { name: 'Opus 5.5' } },
};

describe('what each Claude model takes, read before any session exists', () => {
  const windows = ['200k', '500k', '1m'];

  it('selects every row in the probe session and reports its efforts, fast mode and Ultracode', async () => {
    const { config, journal } = await setUp(WITH_OPTIONS);
    const { models } = await probe(config);
    const taken = Object.fromEntries(
      models.map(({ id, supportedEfforts, supportedOptions }) => [
        id,
        { supportedEfforts, supportedOptions },
      ]),
    );
    expect(taken).toEqual({
      default: {
        supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
        supportedOptions: { fastMode: true, ultracode: true, autoCompactWindows: windows },
      },
      opus: {
        supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
        supportedOptions: { fastMode: true, ultracode: true, autoCompactWindows: windows },
      },
      sonnet: {
        supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
        supportedOptions: { fastMode: false, ultracode: true, autoCompactWindows: windows },
      },
      // Known to take none: said, not left out.
      haiku: {
        supportedEfforts: ['low', 'medium', 'high'],
        supportedOptions: { fastMode: false, ultracode: false, autoCompactWindows: [] },
      },
      // Not selectable: its efforts come from its row; its fast mode and
      // Ultracode stay unknown (the driver's table applies).
      restricted: { supportedEfforts: ['high'], supportedOptions: { autoCompactWindows: windows } },
      // Outside the picker: the adapter offers such a model neither toggle.
      'claude-opus-5-5': {
        supportedEfforts: [],
        supportedOptions: { fastMode: false, ultracode: false, autoCompactWindows: windows },
      },
    });
    // One selection per other row, then back to the row the session started
    // on; no prompt (the fixture exits on any other request).
    expect((await journal()).filter((line) => line.startsWith('adapter se'))).toEqual([
      'adapter session/new',
      'adapter select opus',
      'adapter select sonnet',
      'adapter select haiku',
      'adapter select restricted',
      'adapter select default',
    ]);
  });

  it('selects no row at a sign-in: its success never waits for the options', async () => {
    const { config, journal } = await setUp(WITH_OPTIONS);
    const { probe: _probe, ...signIn } = config;
    const metadata = await readLoginMetadata(
      { ...signIn, command: ['fake-cli'] },
      'CLAUDE_CONFIG_DIR',
      env,
      AbortSignal.timeout(20_000),
    );
    expect(await journal()).toEqual(['adapter session/new', 'native list_models']);
    // Incomplete, so the account stays due for a refresh, which reads every row.
    expect(metadata.modelsIncomplete).toBe(true);
    const options = Object.fromEntries(
      (metadata.models ?? []).map(({ id, supportedOptions }) => [id, supportedOptions]),
    );
    // The row the session opened on is known; the others say nothing of
    // their fast mode and Ultracode, and the driver's table applies meanwhile.
    expect(options).toMatchObject({
      default: { fastMode: true, ultracode: true, autoCompactWindows: windows },
      opus: { autoCompactWindows: windows },
      sonnet: { autoCompactWindows: windows },
      haiku: { autoCompactWindows: [] },
    });
    expect(options['opus']).not.toHaveProperty('fastMode');
    // Each row's effort levels come with the rows, without a selection.
    expect(metadata.models?.find(({ id }) => id === 'haiku')?.supportedEfforts).toEqual([
      'low',
      'medium',
      'high',
    ]);
  });

  it('keeps the rows it read when the time for selecting runs out', async () => {
    const rows = ['default', 'opus', 'sonnet'].map((value) => ({ value, name: value }));
    const options = (current: string, fast: boolean) => [
      {
        type: 'select' as const,
        id: 'model',
        category: 'model',
        name: 'Model',
        currentValue: current,
        options: rows,
      },
      ...(fast
        ? [
            {
              type: 'select' as const,
              id: 'fast',
              category: 'speed',
              name: 'Fast mode',
              currentValue: 'off',
              options: [
                { value: 'off', name: 'Off' },
                { value: 'on', name: 'On' },
              ],
            },
          ]
        : []),
    ];
    const deadline = new AbortController();
    const selected: string[] = [];
    const models = await probeClaudeModels(
      options('default', false),
      (_configId, value) => {
        selected.push(value);
        // The time is up once the first selection answered.
        deadline.abort();
        return Promise.resolve(options(value, true));
      },
      deadline.signal,
    );
    expect(selected).toEqual(['opus']);
    expect(models.map(({ id, supportedOptions }) => [id, supportedOptions])).toEqual([
      ['default', { fastMode: false, ultracode: false, autoCompactWindows: windows }],
      ['opus', { fastMode: true, ultracode: false, autoCompactWindows: windows }],
      // Not reached: nothing said of its fast mode and Ultracode.
      ['sonnet', { autoCompactWindows: windows }],
    ]);
  });
});

describe('the name of the default row, in a session report too', () => {
  const names = async (rows: { value: string; name: string; description?: string }[]) =>
    (
      await probeClaudeModels(
        [
          {
            type: 'select',
            id: 'model',
            category: 'model',
            name: 'Model',
            currentValue: 'default',
            options: rows,
          },
        ],
        () => Promise.reject(new Error('No row is selected for a name')),
        AbortSignal.abort(),
      )
    ).map(({ label }) => label);

  it("names the listed row it runs, with that row's version", async () => {
    expect(
      await names([
        { value: 'default', name: 'Default (recommended)', description: 'Opus' },
        { value: 'opus', name: 'Opus 5.5' },
        { value: 'sonnet', name: 'Sonnet 5.5' },
      ]),
    ).toEqual(['Default (Opus 5.5)', 'Opus 5.5', 'Sonnet 5.5']);
    const [versioned] = await names([
      { value: 'default', name: 'Default (recommended)', description: 'Sonnet 5.5' },
      { value: 'sonnet', name: 'Sonnet 5.5' },
    ]);
    expect(versioned).toBe('Default (Sonnet 5.5)');
  });

  it('takes the versioned name adapter 0.119.2 writes (it wrote the bare family before)', async () => {
    // session-model.js `buildModelConfigOption`: `versionedModelDisplayName(defaultTarget)`.
    expect(
      await names([
        { value: 'default', name: 'Default (recommended)', description: 'Opus 5.6' },
        { value: 'opus', name: 'Opus 5.6' },
        { value: 'sonnet', name: 'Sonnet 5.6' },
        { value: 'haiku', name: 'Haiku 5.5' },
      ]),
    ).toEqual(['Default (Opus 5.6)', 'Opus 5.6', 'Sonnet 5.6', 'Haiku 5.5']);
  });

  it('reads the version in a concrete model id when no row is the target', async () => {
    const [name] = await names([
      { value: 'default', name: 'Default (recommended)', description: 'claude-opus-5-5' },
      { value: 'sonnet', name: 'Sonnet 5.5' },
    ]);
    expect(name).toBe('Default (Opus 5.5)');
  });

  it("keeps Claude Code's own name when the description does not say what it runs", async () => {
    // Free text, no description, and a name two rows could be.
    const [freeText] = await names([
      { value: 'default', name: 'Default (recommended)', description: 'Use the default model' },
      { value: 'opus', name: 'Opus 5.5' },
    ]);
    expect(freeText).toBe('Default (recommended)');
    expect(await names([{ value: 'default', name: 'Default' }])).toEqual(['Default']);
    const [ambiguous] = await names([
      { value: 'default', name: 'Default (recommended)', description: 'Opus' },
      { value: 'opus', name: 'Opus 5.5' },
      { value: 'opus-next', name: 'Opus 5.6' },
    ]);
    expect(ambiguous).toBe('Default (recommended)');
  });

  it('reads a family and a version in a concrete id, and nothing in another id', () => {
    expect(claudeModelName('claude-opus-5-5')).toBe('Opus 5.5');
    expect(claudeModelName('claude-sonnet-5')).toBe('Sonnet 5');
    expect(claudeModelName('claude-haiku-4-5-20251001')).toBe('Haiku 4.5');
    expect(claudeModelName('claude-opus-5-5[1m]')).toBe('Opus 5.5');
    for (const other of ['opus', 'default', 'claude-3-5-haiku', 'gpt-5.2', 'Use the default']) {
      expect(claudeModelName(other)).toBeNull();
    }
  });
});

describe('the candidates Claude Code is asked about', () => {
  it('covers this major and the one before, for the reported families only', () => {
    const ids = claudeCandidateIds(['claude-opus-5-5', 'claude-fable-5-2', 'opus', 'default']);
    expect(ids.slice(0, 5)).toEqual([
      'claude-opus-5-9',
      'claude-opus-5-8',
      'claude-opus-5-7',
      'claude-opus-5-6',
      // The reported id itself is not asked again.
      'claude-opus-5-4',
    ]);
    expect(ids).toContain('claude-opus-5');
    expect(ids).toContain('claude-opus-4-0');
    expect(ids).toContain('claude-fable-4-9');
    expect(ids).not.toContain('claude-fable-5-2');
    expect(ids.some((id) => /^claude-[a-z]+-(3|6)(-\d)?$/.test(id))).toBe(false);
    expect(ids).toHaveLength(2 * 22 - 2);
  });

  it('asks nothing without a concrete id, and never more than the limit', () => {
    expect(claudeCandidateIds([])).toEqual([]);
    expect(claudeCandidateIds(['opus', 'default', 'gpt-5.2'])).toEqual([]);
    // A first major has no major before it.
    expect(claudeCandidateIds(['claude-nova-1-0']).every((id) => /^claude-nova-1/.test(id))).toBe(
      true,
    );
    const families = ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => `claude-${name}-5-0`);
    expect(claudeCandidateIds(families)).toHaveLength(MAX_CLAUDE_CANDIDATES);
  });

  it('keeps only what Claude Code named, once per name', async () => {
    const asked: (readonly string[] | null)[] = [];
    const models = await knownClaudeModels((candidates) => {
      asked.push(candidates);
      const builtIn = [{ id: 'claude-opus-5-5', name: 'Opus 5.5' }];
      return Promise.resolve(
        candidates === null
          ? { knownModels: builtIn, knownCandidates: [] }
          : {
              knownModels: [
                ...builtIn,
                { id: 'claude-opus-5-0', name: 'Opus 5' },
                { id: 'claude-opus-4-8', name: 'Opus 4.8' },
                // Not named: Claude Code gave the id back.
                { id: 'claude-opus-4-1', name: 'claude-opus-4-1' },
                // The name of a model of the picker.
                { id: 'claude-opus-4-2', name: 'Opus 5.5' },
              ],
              knownCandidates: [
                { id: 'claude-opus-5-0', knownId: 'claude-opus-5-0' },
                { id: 'claude-opus-5', knownId: 'claude-opus-5-0' },
                { id: 'claude-opus-4-8', knownId: 'claude-opus-4-8' },
                { id: 'claude-opus-4-1', knownId: 'claude-opus-4-1' },
                { id: 'claude-opus-4-2', knownId: 'claude-opus-4-2' },
                // An id that was never asked.
                { id: 'claude-opus-2-0', knownId: 'claude-opus-2-0' },
              ],
            },
      );
    });
    expect(models).toEqual([
      { id: 'claude-opus-5-0', name: 'Opus 5' },
      { id: 'claude-opus-4-8', name: 'Opus 4.8' },
    ]);
    expect(asked[0]).toBeNull();
    expect(asked).toHaveLength(2);
  });

  it('asks only once when Claude Code reports no concrete id', async () => {
    let requests = 0;
    const models = await knownClaudeModels(() => {
      requests += 1;
      return Promise.resolve({ knownModels: [], knownCandidates: [] });
    });
    expect(models).toEqual([]);
    expect(requests).toBe(1);
  });

  it('refuses an answer of another shape', async () => {
    await expect(knownClaudeModels(() => Promise.resolve({ models: [] }))).rejects.toThrow();
  });
});

describe('the models of a Codex sign-in account', () => {
  it('keeps Codex\'s own names and puts its hidden models under "More models"', async () => {
    const home = await mkdtemp(join(tmpdir(), 'codex-model-names-'));
    homes.push(home);
    const row = (model: string, hidden: boolean, isDefault = false) => ({
      model,
      displayName: model,
      hidden,
      isDefault,
      supportedReasoningEfforts: [{ reasoningEffort: 'high' }],
      defaultReasoningEffort: 'high',
    });
    const fixture = `
      const rows = JSON.parse(process.argv[1]);
      require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
        const { id, method, params } = JSON.parse(line);
        if (method === 'initialized') return;
        let result;
        if (method === 'initialize') result = {};
        else if (method === 'account/read') result = { account: { type: 'chatgpt' } };
        else if (method === 'model/list' && params.includeHidden === true) result = { data: rows };
        else process.exit(1);
        console.log(JSON.stringify({ id, result }));
      });
    `;
    const { models, modelsIncomplete } = await readProbeModels(
      {
        serverUrl: 'http://127.0.0.1:9',
        loginId: 'login-fixture',
        runnerToken: 'test-sign-in-token-0123456789',
        agent: 'codex',
        agentHome: home,
        probe: 'cli_login',
        identityCommand: [
          process.execPath,
          '-e',
          fixture,
          JSON.stringify([
            row('gpt-5.5-codex', false, true),
            row('gpt-5.5', false),
            row('gpt-5.2-codex', true),
          ]),
        ],
      },
      'CODEX_HOME',
      env,
      AbortSignal.timeout(20_000),
      null,
    );
    expect(
      models.map(({ id, label, featured, isDefault }) => [id, label, featured, isDefault]),
    ).toEqual([
      ['gpt-5.5-codex', 'gpt-5.5-codex', true, true],
      ['gpt-5.5', 'gpt-5.5', true, false],
      ['gpt-5.2-codex', 'gpt-5.2-codex', false, false],
    ]);
    expect(modelsIncomplete).toBeUndefined();
  });
});
