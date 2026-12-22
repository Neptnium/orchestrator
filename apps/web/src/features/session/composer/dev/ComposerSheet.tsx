import {
  APP_DISPLAY_NAME,
  MAX_ATTACHMENT_BYTES,
  type AgentDriverId,
  type AgentEffort,
  type ApprovalMode,
  type DriverInfo,
} from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState, type ReactNode } from 'react';
import { errorMessage } from '../../../../lib/http';
import { driversQuery } from '../../queries';
import { ApprovalMenu } from '../ApprovalMenu';
import { AttachmentChips } from '../AttachmentChips';
import { formatBytes, type AttachmentDraft } from '../attachments';
import { agentChoices } from '../catalog';
import { Composer, type ComposerAction } from '../Composer';
import { ModelPicker, type ModelSelection } from '../ModelPicker';
import type { QueueEntry } from '../queue';
import { QueueStrip } from '../QueueStrip';

/*
 * `/dev/composer`: the composer in each state, laid out like
 * docs/design/v2/preview/V2Composer.html so the screenshot harness can put
 * the two side by side. Real components, static state; the model lists come
 * from `GET /api/drivers` (the fixtures in screenshots), never from here.
 */

/** Sample prompts waiting in a queue (French, like SPEC.md's samples). */
const QUEUE: QueueEntry[] = [
  {
    commandId: 'q1',
    text: 'Ajoute aussi un indice sur la latitude dans le README.',
    attachments: [],
    state: 'queued',
  },
  {
    commandId: 'q2',
    text: 'Puis vérifie la trace GPX jointe avec le checker, relance les tests et pousse la branche sur la PR du challenge pour que la relecture puisse commencer.',
    attachments: [
      {
        id: '00000006-0000-4000-8000-000000000001',
        name: 'piste.gpx',
        mediaType: 'application/gpx+xml',
        size: 48_213,
      },
    ],
    state: 'queued',
  },
];

/** Sample attached files: uploading, uploaded, failed. */
const DRAFTS: AttachmentDraft[] = [
  {
    key: 'a',
    name: 'capture-uart.txt',
    size: 2_048,
    status: 'uploaded',
    progress: 1,
    ref: null,
    error: null,
  },
  {
    key: 'b',
    name: 'trace-traineau-pole-nord-version-finale.gpx',
    size: 3_400_000,
    status: 'uploading',
    progress: 0.42,
    ref: null,
    error: null,
  },
  {
    key: 'c',
    name: 'photo-radar.heic',
    size: 9_100_000,
    status: 'failed',
    progress: 0.1,
    ref: null,
    error: '415 Unsupported Media Type',
  },
];

/**
 * The selection the sheet shows for a driver: one of its models by position
 * in the catalog (so no model name is written here) and one of its efforts.
 *
 * @param drivers - The catalog.
 * @param driver - Driver.
 * @param index - Position of the model.
 * @param effortIndex - Position of the effort among the model's, or null for default.
 * @returns The selection (default model when the catalog has no such model).
 */
function sampleSelection(
  drivers: readonly DriverInfo[],
  driver: AgentDriverId,
  index: number,
  effortIndex: number | null,
): ModelSelection {
  const model = drivers.find((entry) => entry.id === driver)?.models[index];
  const effort: AgentEffort | null =
    effortIndex === null ? null : (model?.supportedEfforts[effortIndex] ?? null);
  return { driver, model: model?.id ?? null, effort };
}

/** Props of {@link Sample}. */
interface SampleProps {
  /** Caption above it. */
  caption: string;
  /** Room left above it for a popover that opens upward, in pixels. */
  room?: number;
  /** The composer. */
  children: ReactNode;
}

/**
 * One state of the sheet: a caption over the composer.
 *
 * @param props - Caption, room above and content.
 * @returns The cell.
 */
function Sample({ caption, room = 0, children }: SampleProps) {
  return (
    <div className="flex min-w-0 flex-col gap-2.5">
      <div className="text-meta text-ink-3">{caption}</div>
      <div style={{ paddingTop: room }}>{children}</div>
    </div>
  );
}

/** Props of {@link SheetComposer}. */
interface SheetComposerProps {
  /** Starting text. */
  text?: string;
  /** Placeholder. */
  placeholder?: string;
  /** What the round button does. */
  action?: ComposerAction;
  /** A turn runs. */
  working?: boolean;
  /** Session ended. */
  disabled?: boolean;
  /** The catalog. */
  drivers: readonly DriverInfo[];
  /** Model selection. */
  selection: ModelSelection;
  /** Approval mode. */
  approval?: ApprovalMode;
  /** Open states. */
  open?: 'picker' | 'effort' | 'approval';
  /** Agent tile shown hovered. */
  tooltipAgent?: AgentDriverId;
  /** Queue strip entries. */
  queue?: QueueEntry[];
  /** Attached files. */
  drafts?: AttachmentDraft[];
  /** Project strip. */
  project?: string;
  /** Error lines. */
  errors?: string[];
}

/**
 * A composer drawn in one state, with local text so it can be typed into.
 *
 * @param props - The state.
 * @returns The composer.
 */
function SheetComposer({
  text: initialText = '',
  placeholder = 'Ask anything about this project',
  action = 'send',
  working = false,
  disabled = false,
  drivers,
  selection,
  approval = 'auto',
  open,
  tooltipAgent,
  queue = [],
  drafts = [],
  project,
  errors = [],
}: SheetComposerProps) {
  const [text, setText] = useState(initialText);
  const [value, setValue] = useState(selection);
  const [mode, setMode] = useState(approval);
  return (
    <Composer
      text={text}
      onTextChange={setText}
      placeholder={placeholder}
      disabled={disabled}
      working={working}
      action={action}
      canSubmit={text.trim() !== '' && drafts.every((draft) => draft.status === 'uploaded')}
      onSubmit={() => undefined}
      onStop={() => undefined}
      onFiles={() => undefined}
      modelControl={
        <ModelPicker
          agents={agentChoices({
            catalog: { drivers, failed: false },
            lockedDriver: value.driver,
          })}
          value={value}
          onChange={setValue}
          disabled={disabled}
          defaultOpen={open === 'picker' || open === 'effort'}
          defaultEffortOpen={open === 'effort'}
          defaultTooltipAgent={tooltipAgent}
        />
      }
      approvalControl={
        <ApprovalMenu
          value={mode}
          onChange={setMode}
          disabled={disabled}
          defaultOpen={open === 'approval'}
        />
      }
      above={<QueueStrip entries={queue} cancelling={new Set(['q2'])} onCancel={() => undefined} />}
      attachments={
        <AttachmentChips drafts={drafts} onRemove={() => undefined} onRetry={() => undefined} />
      }
      project={project}
      errors={errors}
      onDismissErrors={errors.length === 0 ? undefined : () => undefined}
    />
  );
}

/**
 * A section of the sheet.
 *
 * @param props - Title, grid classes and cells.
 * @returns The section.
 */
function Section({ title, grid, children }: { title: string; grid: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-4 rounded-panel border border-line bg-panel p-5">
      <h2 className="m-0 text-secondary font-medium text-ink-3">{title}</h2>
      <div className={grid}>{children}</div>
    </section>
  );
}

/**
 * The composer sheet: every state of the composer, its pickers, the queue
 * and attachments, at real size.
 *
 * @returns The page.
 */
export function ComposerSheet() {
  const catalog = useQuery(driversQuery());
  const drivers = catalog.data;

  useEffect(() => {
    const previous = document.title;
    document.title = `Composer · ${APP_DISPLAY_NAME}`;
    // The open previews move focus into themselves (which scrolls the page);
    // the sheet shows them at rest, from the top (overlays re-place on scroll).
    const timer = setTimeout(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      window.scrollTo(0, 0);
    }, 50);
    return () => {
      clearTimeout(timer);
      document.title = previous;
    };
  }, [drivers]);

  if (drivers === undefined) {
    return (
      <div className="v2 v2-page flex min-h-dvh items-center justify-center bg-ambient text-ink-3">
        {catalog.isError ? errorMessage(catalog.error) : 'Loading the driver catalog…'}
      </div>
    );
  }

  const claudeDefault = sampleSelection(drivers, 'claude-code', 1, 3);
  const claudeLong = sampleSelection(drivers, 'claude-code', 2, null);
  const codexLow = sampleSelection(drivers, 'codex', 1, 0);
  const claudeEffort = sampleSelection(drivers, 'claude-code', 1, 3);
  const states = 'grid grid-cols-3 items-end gap-6';

  return (
    <div className="v2 v2-page flex min-h-dvh flex-col gap-6 bg-ambient p-8">
      <header className="flex flex-col gap-1.5">
        <h1 className="m-0 text-title">Composer and pickers</h1>
        <p className="m-0 text-ui text-ink-2">
          The message box of sessions, with its model, effort and approval menus, the queue and
          attachments, drawn at real size from the components.
        </p>
      </header>
      <Section title="Composer states" grid={states}>
        <Sample caption="Idle, send disabled">
          <SheetComposer drivers={drivers} selection={claudeDefault} />
        </Sample>
        <Sample caption="Typing, send enabled">
          <SheetComposer
            drivers={drivers}
            selection={claudeDefault}
            text="Ajoute un sixième challenge OSINT : la carte des pistes du traîneau, niveau facile."
          />
        </Sample>
        <Sample caption="Working, the next message is queued">
          <SheetComposer
            drivers={drivers}
            selection={claudeDefault}
            working
            action="stop"
            placeholder="Next message you send will be queued"
          />
        </Sample>
        <Sample caption="With the project strip">
          <SheetComposer drivers={drivers} selection={claudeDefault} project="cctf-2" />
        </Sample>
        <Sample caption="With two queued messages, the second being cancelled">
          <SheetComposer
            drivers={drivers}
            selection={claudeDefault}
            working
            action="stop"
            placeholder="Next message you send will be queued"
            queue={QUEUE}
          />
        </Sample>
        <Sample caption="Approval menu open" room={150}>
          <SheetComposer drivers={drivers} selection={claudeDefault} open="approval" />
        </Sample>
      </Section>
      <Section
        title="Model picker"
        grid="grid grid-cols-[430px_388px_minmax(0,1fr)] items-end gap-6"
      >
        <Sample caption="Claude Code selected, a long model name, effort Default" room={330}>
          <SheetComposer drivers={drivers} selection={claudeLong} open="picker" />
        </Sample>
        <Sample caption="Codex selected, its tile hovered" room={330}>
          <SheetComposer
            drivers={drivers}
            selection={codexLow}
            open="picker"
            tooltipAgent="codex"
          />
        </Sample>
        <Sample caption="Effort submenu open beside the picker" room={330}>
          <SheetComposer drivers={drivers} selection={claudeEffort} open="effort" />
        </Sample>
      </Section>
      <Section
        title="Agent options"
        grid="grid grid-cols-[430px_388px_minmax(0,1fr)] items-end gap-6"
      >
        <Sample caption="Fast mode on, auto-compact at 500k" room={380}>
          <SheetComposer
            drivers={drivers}
            selection={{
              ...claudeEffort,
              agentOptions: { fastMode: true, autoCompactWindow: '500k' },
            }}
            open="picker"
          />
        </Sample>
        <Sample caption="Codex: fast mode only" room={380}>
          <SheetComposer
            drivers={drivers}
            selection={{ ...codexLow, agentOptions: {} }}
            open="picker"
          />
        </Sample>
        <Sample caption="Ultracode in the effort submenu" room={380}>
          <SheetComposer
            drivers={drivers}
            selection={{ ...claudeEffort, agentOptions: { ultracode: true } }}
            open="effort"
          />
        </Sample>
      </Section>
      <Section title="Attachments and errors" grid={states}>
        <Sample caption="Files attached: uploaded, uploading, failed">
          <SheetComposer
            drivers={drivers}
            selection={codexLow}
            text="Voici la capture et la trace."
            drafts={DRAFTS}
            errors={[
              'photo-radar.heic could not be uploaded: 415 Unsupported Media Type',
              `video-radar.mov is larger than ${formatBytes(MAX_ATTACHMENT_BYTES)}.`,
            ]}
          />
        </Sample>
        <Sample caption="A change refused by the server">
          <SheetComposer
            drivers={drivers}
            selection={codexLow}
            errors={['The setting was not changed: The runner is not connected']}
          />
        </Sample>
        <Sample caption="Session ended">
          <SheetComposer
            drivers={drivers}
            selection={codexLow}
            disabled
            placeholder="This session has ended."
          />
        </Sample>
      </Section>
    </div>
  );
}
