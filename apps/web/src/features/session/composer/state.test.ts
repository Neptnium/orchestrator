import {
  agentOptionsForModel,
  DriverInfoSchema,
  MAX_ATTACHMENT_BYTES,
  type AgentModel,
  type DriverInfo,
  type SessionEvent,
} from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { makeEvent } from '../../../../test/fixtures';
import {
  composerSessionBySlug,
  drivers,
  fixtureId,
  queuedAttachment,
} from '../../../../test/fixtures/v2';
import {
  admitFiles,
  draftsReady,
  draftsReducer,
  formatBytes,
  type AttachmentDraft,
} from './attachments';
import { besidePosition } from './beside-position';
import {
  agentChoices,
  effortFor,
  effortLabel,
  latestModelReport,
  LOCKED_DRIVER_REASON,
  modelListFor,
  resolveModel,
  searchModels,
} from './catalog';
import { promptQueue, unstartedPrompts } from './queue';
import { removedOptionsNote } from './use-draft-agent-options';
import {
  appliedConfigureCommands,
  agentOptionsPatch,
  applySettingsChange,
  DEFAULT_SETTINGS,
  foldSettings,
} from './settings';

/** A loaded catalog (the fixtures' drivers). */
const loaded = { drivers, failed: false };

describe('model catalog', () => {
  it('prefers the models the session reported, then the catalog, else unknown', () => {
    const { events } = composerSessionBySlug('composer-queued');
    const report = latestModelReport(events, 'claude-code');
    expect(report?.currentModelId).toBe('opus-5.5');
    const fromSession = modelListFor('claude-code', loaded, report);
    expect(fromSession).toMatchObject({ state: 'known', origin: 'session' });
    // Sonnet reports fewer efforts than the catalog says: the report wins.
    expect(
      fromSession.state === 'known' &&
        fromSession.models.find((m) => m.id === 'sonnet-5.5')?.supportedEfforts,
    ).toEqual(['low', 'medium', 'high']);

    expect(modelListFor('codex', loaded, null)).toMatchObject({ origin: 'reported' });
    expect(modelListFor('claude-code', loaded, null)).toMatchObject({ origin: 'static' });
    const empty: DriverInfo[] = DriverInfoSchema.array().parse([
      { id: 'codex', available: true, reason: null },
    ]);
    expect(modelListFor('codex', { drivers: empty, failed: false }, null)).toEqual({
      state: 'unknown',
    });
    expect(modelListFor('codex', { drivers: undefined, failed: false }, null)).toEqual({
      state: 'loading',
    });
    expect(modelListFor('codex', { drivers: undefined, failed: true }, null)).toEqual({
      state: 'error',
    });
  });

  it('ignores reports of another driver and empty reports', () => {
    const report = makeEvent(9, 'agent.models', {
      driver: 'codex',
      models: [],
      currentModelId: null,
    });
    expect(latestModelReport([report], 'codex')).toBeNull();
    expect(latestModelReport([report], 'claude-code')).toBeNull();
  });

  it('locks a running session to its driver, and disables drivers the server cannot use', () => {
    const locked = agentChoices({ catalog: loaded, lockedDriver: 'codex' });
    expect(locked.map((agent) => [agent.id, agent.disabledReason])).toEqual([
      ['fake', LOCKED_DRIVER_REASON],
      ['claude-code', LOCKED_DRIVER_REASON],
      ['codex', null],
    ]);
    const catalog = DriverInfoSchema.array().parse([
      { id: 'fake', available: true, reason: null },
      { id: 'claude-code', available: false, reason: 'no token configured' },
    ]);
    const free = agentChoices({ catalog: { drivers: catalog, failed: false } });
    expect(free[1]?.disabledReason).toBe('Not configured on this server: no token configured');
    // While loading, the current choice is still listed.
    expect(
      agentChoices({ catalog: { drivers: undefined, failed: false }, include: 'codex' }).map(
        (agent) => agent.id,
      ),
    ).toEqual(['codex']);
  });

  it('resolves a null model to the default, an unknown id to itself', () => {
    const list = modelListFor('claude-code', loaded, null);
    expect(resolveModel(list, null).label).toBe('Opus 5.5');
    expect(resolveModel(list, 'sonnet-5.5').label).toBe('Sonnet 5.5');
    expect(resolveModel(list, 'retired-model')).toEqual({
      model: undefined,
      label: 'retired-model',
    });
    expect(resolveModel({ state: 'unknown' }, null).label).toBe('Default model');
  });

  it('keeps an effort only when the new model accepts it', () => {
    const model: AgentModel = {
      id: 'm',
      label: 'M',
      isDefault: false,
      supportedEfforts: ['low', 'medium'],
    };
    expect(effortFor('low', model)).toBe('low');
    expect(effortFor('xhigh', model)).toBeNull();
    expect(effortFor('low', undefined)).toBeNull();
    expect(effortLabel(null)).toBe('Default');
    expect(effortLabel('xhigh')).toBe('Xhigh');
  });

  it('searches the models of every agent that can be chosen', () => {
    const agents = agentChoices({ catalog: loaded });
    const labels = (query: string, selected = 'claude-code' as const) =>
      searchModels(agents, selected, query).map((row) => `${row.agent.id}:${row.model.label}`);
    expect(labels('')).toEqual([
      'claude-code:Fable 5.2',
      'claude-code:Opus 5.5',
      'claude-code:Opus 5.5 (1M context)',
      'claude-code:Sonnet 5.5',
    ]);
    expect(labels('sol')).toEqual(['codex:GPT-6.2-Sol', 'codex:GPT-6.1-Sol']);
    expect(labels('  CODEX ')).toHaveLength(4);
    expect(labels('nothing like it')).toEqual([]);
    // A locked session only searches its own driver.
    const locked = agentChoices({ catalog: loaded, lockedDriver: 'claude-code' });
    expect(searchModels(locked, 'claude-code', 'sol')).toEqual([]);
  });
});

describe('settings', () => {
  it('folds session.created then session.configured over the snapshot', () => {
    const { events } = composerSessionBySlug('composer-queued');
    const base = {
      model: 'stale',
      effort: null,
      approvalMode: 'auto_approve',
      agentOptions: { fastMode: true },
    } as const;
    expect(foldSettings(events.slice(0, 1), base)).toEqual({
      model: 'opus-5.5',
      effort: 'high',
      approvalMode: 'approve_for_me',
      // A creation event without options keeps the snapshot's.
      agentOptions: { fastMode: true },
    });
    // A configured event is the whole configuration.
    expect(foldSettings(events, base)).toEqual({
      model: 'opus-5.5',
      effort: 'xhigh',
      approvalMode: 'auto',
      agentOptions: { fastMode: true, autoCompactWindow: '500k' },
    });
    expect(appliedConfigureCommands(events)).toEqual(new Set([fixtureId(4, 2010)]));
  });

  it('keeps the snapshot when session.created predates the settings', () => {
    const created = makeEvent(1, 'session.created', {
      name: 'x',
      repoUrl: null,
      driver: 'fake',
      sandboxId: fixtureId(3, 1),
    });
    const base = { model: 'm', effort: 'low', approvalMode: 'auto', agentOptions: {} } as const;
    expect(foldSettings([created], base)).toEqual(base);
  });

  it('applies a change field by field, null resetting to the default', () => {
    const settings = { model: 'm', effort: 'low', approvalMode: 'auto', agentOptions: {} } as const;
    expect(applySettingsChange(settings, { effort: null })).toEqual({
      ...settings,
      effort: null,
    });
    expect(applySettingsChange(settings, { approvalMode: 'auto_approve' }).model).toBe('m');
    expect(applySettingsChange(DEFAULT_SETTINGS, {})).toEqual(DEFAULT_SETTINGS);
    const fast = applySettingsChange(settings, {
      agentOptions: { fastMode: true, autoCompactWindow: '500k' },
    });
    expect(fast.agentOptions).toEqual({ fastMode: true, autoCompactWindow: '500k' });
    expect(
      applySettingsChange(fast, { agentOptions: { autoCompactWindow: null } }).agentOptions,
    ).toEqual({ fastMode: true });
  });

  it('writes the change between two sets of agent options as a patch', () => {
    expect(agentOptionsPatch({}, {})).toBeUndefined();
    expect(agentOptionsPatch({ fastMode: true }, { autoCompactWindow: '1m' })).toEqual({
      fastMode: false,
      autoCompactWindow: '1m',
    });
    expect(agentOptionsPatch({ autoCompactWindow: '1m', ultracode: true }, {})).toEqual({
      ultracode: false,
      autoCompactWindow: null,
    });
  });

  it('folds the agent options of the created and configured events', () => {
    const created = makeEvent(1, 'session.created', {
      name: 'x',
      repoUrl: null,
      driver: 'claude-code',
      sandboxId: fixtureId(3, 1),
      agentOptions: { ultracode: true },
    });
    const configured = makeEvent(2, 'session.configured', {
      commandId: fixtureId(4, 1),
      model: null,
      effort: null,
      approvalMode: 'auto',
      agentOptions: { fastMode: true, autoCompactWindow: '200k' },
    });
    expect(foldSettings([created], DEFAULT_SETTINGS).agentOptions).toEqual({ ultracode: true });
    expect(foldSettings([created, configured], DEFAULT_SETTINGS).agentOptions).toEqual({
      fastMode: true,
      autoCompactWindow: '200k',
    });
  });

  it('takes the options from the snapshot up to its seq (cleared without an event)', () => {
    const configured = makeEvent(2, 'session.configured', {
      commandId: fixtureId(4, 1),
      model: null,
      effort: null,
      approvalMode: 'auto',
      agentOptions: { fastMode: true },
    });
    // After an accepted handoff the snapshot (seq 3) has none.
    expect(foldSettings([configured], DEFAULT_SETTINGS, 3).agentOptions).toEqual({});
    // A newer event still wins.
    expect(foldSettings([configured], DEFAULT_SETTINGS, 1).agentOptions).toEqual({
      fastMode: true,
    });
  });

  it('keeps only the options a newly chosen model takes', () => {
    const model = {
      id: 'opus',
      label: 'Opus',
      isDefault: true,
      supportedEfforts: [],
      supportedOptions: {
        fastMode: true,
        ultracode: false,
        autoCompactWindows: ['200k' as const],
      },
    };
    const options = { fastMode: true, ultracode: true, autoCompactWindow: '1m' } as const;
    expect(agentOptionsForModel('claude-code', model, options)).toEqual({ fastMode: true });
    expect(agentOptionsForModel('claude-code', model, { autoCompactWindow: '200k' })).toEqual({
      autoCompactWindow: '200k',
    });
    // A model nothing was read about: the agent's own table, so the choice stays.
    expect(agentOptionsForModel('claude-code', undefined, options)).toEqual(options);
    expect(agentOptionsForModel('codex', undefined, options)).toEqual({ fastMode: true });
  });

  it('says in one line which options a form lost, and why', () => {
    expect(removedOptionsNote([], 'Sonnet 5.5')).toBeNull();
    expect(removedOptionsNote(['fastMode'], 'Sonnet 5.5')).toBe(
      'Fast mode removed: Sonnet 5.5 does not take it.',
    );
    expect(removedOptionsNote(['ultracode', 'autoCompactWindow'], 'Haiku 5.5')).toBe(
      'Ultracode and auto-compact window removed: Haiku 5.5 does not take them.',
    );
    expect(
      removedOptionsNote(['fastMode', 'ultracode', 'autoCompactWindow'], 'GPT-6.1 Terra'),
    ).toBe(
      'Fast mode, Ultracode and auto-compact window removed: GPT-6.1 Terra does not take them.',
    );
  });

  it("completes a session's report with what the account's catalog knows of each model", () => {
    const windows = ['200k' as const, '500k' as const, '1m' as const];
    const row = (id: string, supportedOptions?: AgentModel['supportedOptions']): AgentModel => ({
      id,
      label: id,
      isDefault: id === 'default',
      supportedEfforts: [],
      ...(supportedOptions === undefined ? {} : { supportedOptions }),
    });
    // The account's probe selected every row.
    const probed: DriverInfo = {
      id: 'claude-code',
      available: true,
      reason: null,
      modelsSource: 'reported',
      models: [
        { ...row('default', { fastMode: true, ultracode: true, autoCompactWindows: windows }) },
        {
          ...row('haiku', { fastMode: false, ultracode: false, autoCompactWindows: [] }),
          supportedEfforts: ['low'],
        },
      ],
    };
    // The session selected `default` only, and found it without fast mode.
    const report = {
      driver: 'claude-code' as const,
      currentModelId: 'default',
      models: [
        row('default', { fastMode: false, ultracode: true, autoCompactWindows: windows }),
        row('haiku', { autoCompactWindows: [] }),
      ],
    };
    const list = modelListFor('claude-code', { drivers: [probed], failed: false }, report);
    expect(list.state === 'known' && list.models).toEqual([
      // What the session read wins.
      row('default', { fastMode: false, ultracode: true, autoCompactWindows: windows }),
      // What it did not say comes from the account: efforts and both switches.
      {
        ...row('haiku', { fastMode: false, ultracode: false, autoCompactWindows: [] }),
        supportedEfforts: ['low'],
      },
    ]);
  });
});

describe('prompt queue', () => {
  it('lists the queued prompts from the events, then sent ones not echoed yet', () => {
    const { events } = composerSessionBySlug('composer-queued');
    const sent = [
      { commandId: fixtureId(4, 2012), text: 'echoed already', attachments: [] },
      { commandId: fixtureId(4, 3000), text: 'Nouveau message', attachments: [] },
    ];
    const queue = promptQueue(events, sent);
    expect(queue.map((entry) => [entry.state, entry.text.slice(0, 13)])).toEqual([
      ['queued', 'Ajoute aussi '],
      ['queued', 'Puis vérifie '],
      ['sent', 'Nouveau messa'],
    ]);
    expect(queue[1]?.attachments).toEqual([queuedAttachment]);
  });

  it('drops a prompt once its turn starts or it is cancelled', () => {
    const { events } = composerSessionBySlug('composer-queued');
    const last = events.at(-1)!.seq;
    const later: SessionEvent[] = [
      ...events,
      makeEvent(last + 1, 'prompt.cancelled', { commandId: fixtureId(4, 2012), reason: 'user' }),
      makeEvent(last + 2, 'turn.started', { turnId: 'turn-2', commandId: fixtureId(4, 2013) }),
      makeEvent(last + 3, 'prompt.cancelled', { commandId: fixtureId(4, 3000), reason: 'user' }),
    ];
    const sent = [{ commandId: fixtureId(4, 3000), text: 'never echoed', attachments: [] }];
    expect(promptQueue(later, sent)).toEqual([]);
  });
});

describe('prompts that never ran', () => {
  it('are the queued, cancelled and dropped ones, never those whose turn started', () => {
    const { events } = composerSessionBySlug('composer-queued');
    expect(unstartedPrompts(events)).toEqual(new Set([fixtureId(4, 2012), fixtureId(4, 2013)]));
    const last = events.at(-1)!.seq;
    const cancelled = [
      ...events,
      makeEvent(last + 1, 'prompt.cancelled', { commandId: fixtureId(4, 2012), reason: 'user' }),
      makeEvent(last + 2, 'turn.started', { turnId: 'turn-2', commandId: fixtureId(4, 2013) }),
    ];
    expect(unstartedPrompts(cancelled)).toEqual(new Set([fixtureId(4, 2012)]));
    // A crash drops what was queued without a prompt.cancelled.
    const crashed = [
      ...events,
      makeEvent(last + 1, 'session.crashed', {
        reason: 'oom_killed',
        exitCode: 137,
        oomKilled: true,
        message: 'Mémoire épuisée.',
      }),
    ];
    expect(unstartedPrompts(crashed)).toEqual(new Set([fixtureId(4, 2012), fixtureId(4, 2013)]));
    const detached = [...events, makeEvent(last + 1, 'session.detached', { reason: 'stop' })];
    expect(unstartedPrompts(detached).size).toBe(2);
  });

  it('starts the oldest queued prompt on a turn.started without commandId (older logs)', () => {
    const one = makeEvent(1, 'user.message', { commandId: fixtureId(4, 1), text: 'un' });
    const two = makeEvent(2, 'user.message', { commandId: fixtureId(4, 2), text: 'deux' });
    const started = makeEvent(3, 'turn.started', { turnId: 'turn-1' });
    expect(unstartedPrompts([one, two, started])).toEqual(new Set([fixtureId(4, 2)]));
  });
});

describe('attachments', () => {
  it('formats sizes in binary units', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1536)).toBe('1.5 KiB');
    expect(formatBytes(48_213)).toBe('47 KiB');
    expect(formatBytes(MAX_ATTACHMENT_BYTES)).toBe('25 MiB');
  });

  it('refuses files over 25 MiB and beyond 10 per message', () => {
    const big = { name: 'video.mov', size: MAX_ATTACHMENT_BYTES + 1 };
    const small = (n: number) => ({ name: `f${n}.txt`, size: 10 });
    expect(admitFiles(0, [small(1), big, small(2)])).toEqual({
      accepted: [0, 2],
      errors: ['video.mov is larger than 25 MiB.'],
    });
    expect(admitFiles(8, [small(1), small(2), small(3), small(4)])).toEqual({
      accepted: [0, 1],
      errors: ['A message can carry 10 files at most: 2 files were not added.'],
    });
    expect(admitFiles(10, [small(1)]).errors).toEqual([
      'A message can carry 10 files at most: 1 file was not added.',
    ]);
    expect(admitFiles(0, [{ name: 'exact.bin', size: MAX_ATTACHMENT_BYTES }]).accepted).toEqual([
      0,
    ]);
  });

  it('follows an upload through progress, failure, retry and success', () => {
    const draft: AttachmentDraft = {
      key: 'a',
      name: 'a.txt',
      size: 10,
      status: 'uploading',
      progress: 0,
      ref: null,
      error: null,
    };
    let drafts = draftsReducer([], { type: 'add', drafts: [draft] });
    drafts = draftsReducer(drafts, { type: 'progress', key: 'a', progress: 1.4 });
    expect(drafts[0]?.progress).toBe(1);
    drafts = draftsReducer(drafts, { type: 'failed', key: 'a', error: 'boom' });
    expect(draftsReady(drafts)).toBe(false);
    drafts = draftsReducer(drafts, { type: 'retry', key: 'a' });
    expect(drafts[0]).toMatchObject({ status: 'uploading', progress: 0, error: null });
    drafts = draftsReducer(drafts, { type: 'uploaded', key: 'a', ref: queuedAttachment });
    expect(draftsReady(drafts)).toBe(true);
    expect(draftsReducer(drafts, { type: 'remove', key: 'a' })).toEqual([]);
    expect(draftsReducer(drafts, { type: 'release', keys: ['a'] })).toEqual([]);
    expect(draftsReducer(drafts, { type: 'release', keys: ['other'] })).toEqual(drafts);
  });
});

describe('effort submenu position', () => {
  const panel = { top: 400, bottom: 700, left: 100, right: 420 };
  const row = { top: 650, bottom: 690, left: 108, right: 412 };
  const size = { width: 140, height: 200 };

  it('goes right of the picker, bottom-aligned', () => {
    expect(besidePosition(panel, row, size, { width: 1440, height: 940 })).toEqual({
      top: 504,
      left: 426,
    });
  });

  it('goes left when there is no room on the right, over the picker on a phone', () => {
    const right = { ...panel, left: 500, right: 820 };
    expect(besidePosition(right, row, size, { width: 900, height: 940 }).left).toBe(354);
    expect(
      besidePosition(
        { top: 400, bottom: 700, left: 35, right: 355 },
        { top: 650, bottom: 690, left: 43, right: 347 },
        size,
        { width: 390, height: 844 },
      ),
    ).toEqual({ top: 444, left: 207 });
  });
});
