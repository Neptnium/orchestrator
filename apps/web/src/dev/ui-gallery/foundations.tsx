import { useState } from 'react';
import { AgentBadge, type AgentBadgeSize } from '../../ui/AgentBadge';
import { AGENT_LABELS, ORCHESTRATOR_ROLE_LABEL, type AgentKind } from '../../ui/agents';
import { Button } from '../../ui/Button';
import { Chip } from '../../ui/Chip';
import { CountBadge } from '../../ui/CountBadge';
import { DropdownTrigger } from '../../ui/DropdownTrigger';
import { Icon, ICON_NAMES } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { IdleCircle } from '../../ui/IdleCircle';
import { MenuItemView } from '../../ui/MenuItemView';
import { ModalSurface } from '../../ui/ModalSurface';
import { Pill } from '../../ui/Pill';
import { PopoverSurface } from '../../ui/PopoverSurface';
import { SearchField } from '../../ui/SearchField';
import { SegmentedControl } from '../../ui/SegmentedControl';
import { Spinner } from '../../ui/Spinner';
import { StatusDot } from '../../ui/StatusDot';
import { Toggle } from '../../ui/Toggle';
import { TONE_TEXT_CLASS, type StatusTone } from '../../ui/tone';
import { Wordmark } from '../../ui/Wordmark';
import { GallerySection, Specimen } from './parts';
import { contrastRatio, tokenValue } from './tokens';

/*
 * The four rows of docs/design/v2/preview/V2Foundations.html, drawn with the
 * real tokens and primitives.
 */

/**
 * Describes a translucent white token as `white 7%`, whether the stylesheet
 * kept it as `rgba(255, 255, 255, 0.07)` or minified it to `#ffffff12`.
 *
 * @param value - Token value.
 * @returns The description, or the value itself for other colours.
 */
function whiteAlpha(value: string): string {
  const rgba = /^rgba\(\s*255,\s*255,\s*255,\s*([\d.]+)\s*\)$/.exec(value)?.[1];
  const hex = /^#ffffff([0-9a-f]{2})$/i.exec(value)?.[1];
  if (rgba !== undefined) return `white ${Math.round(Number(rgba) * 100)}%`;
  if (hex !== undefined) return `white ${Math.round((parseInt(hex, 16) / 255) * 100)}%`;
  return value;
}

/** Surface swatches: label, token, note, extra swatch style. */
const SURFACES = [
  {
    label: 'Ground',
    token: '--color-ground',
    note: '+ ambient glow',
    swatch:
      'bg-ground bg-[radial-gradient(140px_90px_at_90%_-10%,rgba(58,112,142,.55),transparent_65%),radial-gradient(120px_80px_at_-10%_110%,rgba(126,84,58,.40),transparent_65%)]',
  },
  {
    label: 'Panel',
    token: '--color-panel',
    note: 'Inset content',
    swatch: 'bg-panel shadow-[0_1px_0_rgba(255,255,255,.04)_inset,0_12px_30px_rgba(0,0,0,.35)]',
  },
  { label: 'Surface', token: '--color-surface', note: 'Cards, inputs', swatch: 'bg-surface' },
  {
    label: 'Surface 2',
    token: '--color-surface-2',
    note: 'Selected, chips',
    swatch: 'bg-surface-2',
  },
  {
    label: 'Surface 3',
    token: '--color-surface-3',
    note: 'Pressed in menus',
    swatch: 'bg-surface-3',
  },
] as const;

/**
 * Surfaces: ground, panel, surface 1–3 and the two line weights.
 *
 * @returns The section.
 */
function SurfacesSection() {
  return (
    <GallerySection title="Surfaces">
      <div className="grid grid-cols-3 gap-2.5 sm:grid-cols-5">
        {SURFACES.map((surface) => (
          <div key={surface.token} className="flex min-w-0 flex-col gap-2">
            <div className={`h-[72px] rounded-[10px] border border-line ${surface.swatch}`} />
            <div className="flex flex-col gap-0.5">
              <span className="text-secondary font-medium">{surface.label}</span>
              <span className="mono text-meta text-ink-3">{tokenValue(surface.token)}</span>
              <span className="text-meta text-ink-3">{surface.note}</span>
            </div>
          </div>
        ))}
      </div>
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        <div className="flex h-9 items-center gap-2.5 rounded-control border border-line px-3">
          <span className="text-[13px]">Line</span>
          <span className="mono ml-auto text-meta text-ink-3">
            {whiteAlpha(tokenValue('--color-line'))}
          </span>
        </div>
        <div className="flex h-9 items-center gap-2.5 rounded-control border border-line-strong px-3">
          <span className="text-[13px]">Line strong</span>
          <span className="mono ml-auto text-meta text-ink-3">
            {whiteAlpha(tokenValue('--color-line-strong'))}
          </span>
        </div>
      </div>
    </GallerySection>
  );
}

/** Ink rows: label, token, role, text class. */
const INKS = [
  { label: 'Ink', token: '--color-ink', role: 'primary text', text: 'text-ink' },
  { label: 'Ink 2', token: '--color-ink-2', role: 'secondary', text: 'text-ink-2' },
  { label: 'Ink 3', token: '--color-ink-3', role: 'meta, times', text: 'text-ink-3' },
  { label: 'Ink 4', token: '--color-ink-4', role: 'decoration only', text: 'text-ink-4' },
] as const;

/**
 * Ink: the four text colours and code ink, with their contrast on the panel.
 *
 * @returns The section.
 */
function InkSection() {
  const panel = tokenValue('--color-panel');
  const row = 'grid min-h-11 grid-cols-[40px_minmax(0,1fr)_auto] items-center gap-x-3';
  return (
    <GallerySection title="Ink" note="Contrast on the panel" gap={10}>
      <div className="flex flex-col">
        {INKS.map((ink) => (
          <div key={ink.token} className={`${row} border-b border-line`}>
            <span className={`text-[20px] font-semibold ${ink.text}`}>Aa</span>
            <span className="flex flex-col">
              <span>{ink.label}</span>
              <span className="mono text-meta text-ink-3">
                {tokenValue(ink.token)} · {ink.role}
              </span>
            </span>
            <span className="mono num text-[13px] text-ink-2">
              {contrastRatio(tokenValue(ink.token), panel)}
            </span>
          </div>
        ))}
        <div className={row}>
          <Chip className="justify-self-start">Aa</Chip>
          <span className="flex flex-col">
            <span>Code ink</span>
            <span className="mono text-meta text-ink-3">
              {tokenValue('--color-code-ink')} on blue 10%
            </span>
          </span>
          <span className="mono num text-[13px] text-ink-2">
            {contrastRatio(tokenValue('--color-code-ink'), tokenValue('--color-code-bg'), panel)}
          </span>
        </div>
      </div>
    </GallerySection>
  );
}

/** Status rows: tone, label, token. */
const STATUSES: { tone: StatusTone; label: string; token: string }[] = [
  { tone: 'blue', label: 'Building, Working', token: '--color-blue' },
  { tone: 'pink', label: 'Validating', token: '--color-pink' },
  { tone: 'orange', label: 'In review', token: '--color-orange' },
  { tone: 'green', label: 'Ready', token: '--color-green' },
  { tone: 'red', label: 'Failed', token: '--color-red' },
  { tone: 'idle', label: 'Idle', token: '--color-ink-3' },
  { tone: 'violet', label: ORCHESTRATOR_ROLE_LABEL, token: '--color-violet' },
];

/**
 * Status colours, and the 14px state icons drawn in them.
 *
 * @returns The section.
 */
function StatusSection() {
  return (
    <GallerySection title="Status" gap={10}>
      <div className="flex flex-col">
        {STATUSES.map((status) => (
          <div key={status.tone} className="flex h-[30px] items-center gap-2.5">
            <StatusDot tone={status.tone} />
            <span className={`font-medium ${TONE_TEXT_CLASS[status.tone]}`}>{status.label}</span>
            <span className="mono ml-auto text-meta text-ink-3">{tokenValue(status.token)}</span>
          </div>
        ))}
      </div>
      <div className="flex items-center gap-3.5 border-t border-line pt-2.5">
        <span className="text-meta text-ink-3">Icons, 14px</span>
        <Spinner label="Working" />
        <Spinner tone="pink" label="Fixing CI failures" />
        <Icon
          name="message"
          size={14}
          strokeWidth={2}
          className="text-orange"
          title="Needs your input"
        />
        <Icon name="check" size={14} strokeWidth={2.25} className="text-green" title="Ready" />
        <IdleCircle label="Idle" />
      </div>
    </GallerySection>
  );
}

/** Type scale rows: name, spec, sample class, sample text. */
const TYPE_SCALE = [
  {
    name: 'Empty state',
    spec: '30/36 · 500',
    sample: 'text-display',
    text: 'What do you want to work on?',
  },
  {
    name: 'Card, modal title',
    spec: '18/24 · 600',
    sample: 'text-title',
    text: 'Forensics medium : reflet dans la boule de Noël',
  },
  { name: 'Section title', spec: '16/22 · 600', sample: 'text-section', text: 'Pull request' },
  {
    name: 'Chat',
    spec: '15/24 · 400',
    sample: 'text-chat',
    text: "Le checker valide le flag. J'ai ajouté la trace GPX et le README du challenge, il reste à relire l'énoncé.",
  },
  {
    name: 'UI base',
    spec: '14/20 · 400',
    sample: 'text-ui',
    text: 'Chercher des idées de challenges à ajouter',
  },
  {
    name: 'Secondary',
    spec: '13/18 · 400',
    sample: 'text-secondary text-ink-2',
    text: '3 commits pushed · Resets Fri 19:00',
  },
  {
    name: 'Meta',
    spec: '12/16 · 400',
    sample: 'num text-meta text-ink-3',
    text: 'now · 5m · 7m ago · 1h ago',
  },
] as const;

/**
 * Type scale: every size of the scale with a sample.
 *
 * @returns The section.
 */
function TypeScaleSection() {
  const row =
    'grid grid-cols-1 items-center gap-x-4 gap-y-1 py-2.5 sm:grid-cols-[150px_minmax(0,1fr)]';
  const name = (label: string, spec: string) => (
    <span className="flex flex-col">
      <span className="text-secondary text-ink-2">{label}</span>
      <span className="mono text-meta text-ink-3">{spec}</span>
    </span>
  );
  return (
    <GallerySection title="Type scale" note="Inter and JetBrains Mono">
      <div className="flex flex-col">
        {TYPE_SCALE.map((entry) => (
          <div key={entry.name} className={`${row} border-b border-line`}>
            {name(entry.name, entry.spec)}
            <span className={entry.sample}>{entry.text}</span>
          </div>
        ))}
        <div className={`${row} border-b border-line`}>
          {name('Mono', '13/20 · 400')}
          <span className="mono text-mono text-ink-2">
            ao/speed-trap/root <span className="text-ink-3">→ main</span>
          </span>
        </div>
        <div className={`${row} pb-0`}>
          {name('Code block', '12.5/20 · 400')}
          <pre className="mono m-0 overflow-x-auto rounded-card border border-line bg-surface px-4 py-2.5 text-code text-ink">
            {'pnpm --filter elf-run test\n'}
            <span className="text-ink-2">✓ flag accepted by checker (412 ms)</span>
          </pre>
        </div>
      </div>
    </GallerySection>
  );
}

/** Radius and elevation tiles: name, radius, note, tile classes, small (control-like) tile. */
const RADII = [
  {
    name: 'Panel',
    radius: 14,
    note: 'Shadow 24 / 60',
    tile: 'h-[72px] rounded-panel border border-line bg-panel shadow-panel',
  },
  {
    name: 'Modal',
    radius: 16,
    note: 'Shadow 30 / 80',
    tile: 'h-[72px] rounded-modal border border-line-raised bg-modal shadow-modal',
  },
  {
    name: 'Card',
    radius: 12,
    note: 'Flat, border',
    tile: 'h-[72px] rounded-card border border-line bg-surface',
  },
  {
    name: 'Popover',
    radius: 12,
    note: 'Shadow 18 / 50',
    tile: 'h-[72px] rounded-popover border border-line-raised bg-popover shadow-popover',
  },
  {
    name: 'Composer',
    radius: 18,
    note: 'Shadow 8 / 30',
    tile: 'h-[72px] rounded-composer border border-white/8 bg-surface shadow-composer',
  },
  {
    name: 'Control',
    radius: 8,
    note: 'Buttons, inputs',
    tile: 'h-[34px] w-full rounded-control border border-line-strong bg-surface',
  },
  {
    name: 'Chip',
    radius: 6,
    note: 'Code, files',
    tile: 'h-[22px] w-[72%] rounded-chip bg-surface-2',
  },
  {
    name: 'Pill',
    radius: 999,
    note: 'Badges, status',
    tile: 'h-[22px] w-[72%] rounded-pill bg-selected',
  },
] as const;

/**
 * Radii and elevation: one tile per radius token, on the ground.
 *
 * @returns The section.
 */
function RadiiSection() {
  return (
    <GallerySection title="Radii and elevation">
      <div className="grid flex-1 grid-cols-2 content-start gap-x-3.5 gap-y-[22px] rounded-card bg-ground px-4 py-[18px] sm:grid-cols-4">
        {RADII.map((entry) => (
          <div key={entry.name} className="flex flex-col gap-2">
            <div className="flex h-[72px] items-center justify-center">
              <div className={`w-full ${entry.tile}`} />
            </div>
            <span className="text-secondary">
              {entry.name} <span className="mono text-ink-3">{entry.radius}</span>
            </span>
            <span className="text-meta text-ink-3">{entry.note}</span>
          </div>
        ))}
      </div>
    </GallerySection>
  );
}

/** Mini board columns behind the frosted samples. */
const BOARD_COLUMNS = [
  {
    stage: 'Building',
    tone: 'blue',
    count: 4,
    cards: [
      { title: "OSINT easy : footing de l'elfe en GPX", branch: 'elf-run', state: 'Working' },
      { title: 'IoT hard : analyse AES', branch: 'santa-badge-cpa', state: null },
    ],
  },
  {
    stage: 'Validating',
    tone: 'pink',
    count: 1,
    cards: [
      {
        title: 'IoT multi : broker MQTT des rennes',
        branch: 'iot-mqtt-chal',
        state: 'Fixing CI failures',
      },
    ],
  },
  {
    stage: 'Ready',
    tone: 'green',
    count: 1,
    cards: [
      {
        title: 'Forensics medium : reflet dans la boule de Noël',
        branch: 'christmas-bauble',
        state: 'Approved',
      },
    ],
  },
] as const;

/** The approval menu of the frosted sample. */
const APPROVAL_SAMPLE = [
  { label: 'Approve for me', description: 'Asks before risky tools' },
  { label: 'Auto', description: 'Runs safe tools, asks for the rest' },
  { label: 'Auto-approve', description: 'Never asks' },
] as const;

/**
 * Frosted surfaces: a popover and a dialog over a busy background, so the blur shows.
 *
 * @returns The section.
 */
function FrostSection() {
  return (
    <GallerySection title="Frosted surfaces">
      {/* A static picture: inert keeps its controls out of the tab order and the a11y tree. */}
      <div
        inert
        className="relative h-[440px] overflow-hidden rounded-card border border-line bg-panel bg-[radial-gradient(220px_150px_at_16%_30%,rgba(106,165,255,.32),transparent_70%),radial-gradient(220px_150px_at_58%_85%,rgba(240,122,184,.26),transparent_70%),radial-gradient(200px_130px_at_92%_18%,rgba(69,208,143,.24),transparent_70%)] sm:h-[230px]"
      >
        <div className="absolute inset-3.5 grid grid-cols-3 gap-3">
          {BOARD_COLUMNS.map((column) => (
            <div key={column.stage} className="flex min-w-0 flex-col gap-2.5">
              <div
                className={`flex items-center gap-2 text-secondary font-medium ${TONE_TEXT_CLASS[column.tone]}`}
              >
                <StatusDot tone={column.tone} />
                {column.stage}
                <span className="ml-auto font-normal text-ink-3">{column.count}</span>
              </div>
              {column.cards.map((card) => (
                <div
                  key={card.branch}
                  className="flex flex-col gap-1.5 rounded-card border border-line bg-surface px-3 py-2.5"
                >
                  <span className="text-secondary font-semibold">{card.title}</span>
                  <span className="mono text-meta text-ink-3">{card.branch}</span>
                  {card.state !== null && (
                    <span className={`text-meta ${TONE_TEXT_CLASS[column.tone]}`}>
                      {card.state}
                    </span>
                  )}
                </div>
              ))}
            </div>
          ))}
        </div>
        <PopoverSurface className="absolute top-11 left-[22px] flex w-[250px] flex-col gap-0.5 p-1.5">
          {APPROVAL_SAMPLE.map((item) => (
            <MenuItemView
              key={item.label}
              label={item.label}
              description={item.description}
              selected={item.label === 'Auto'}
            />
          ))}
        </PopoverSurface>
        <div className="veil absolute inset-x-0 top-[52%] bottom-0 border-t border-dashed border-line-strong bg-veil sm:inset-y-0 sm:left-[54%] sm:border-t-0 sm:border-l">
          <ModalSurface className="absolute inset-x-[18px] top-6 flex flex-col gap-3 px-4 py-3.5 sm:top-[58px]">
            <div className="flex items-center gap-2">
              <span className="text-[15px] font-semibold">Project settings</span>
              <Icon name="x" className="ml-auto text-ink-3" />
            </div>
            <div className="flex items-center gap-3 text-[13px]">
              <span>Automatically fix CI failures</span>
              <Toggle
                size="sm"
                checked
                onCheckedChange={() => undefined}
                label="Automatically fix CI failures"
                className="ml-auto"
              />
            </div>
          </ModalSurface>
        </div>
      </div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-[54%_minmax(0,1fr)] sm:gap-0">
        <div className="flex flex-col gap-0.5 sm:pr-3">
          <span className="text-secondary">Popover: blur 28px, 80% tint</span>
          <span className="mono text-meta text-ink-3">rgba(36,37,42,.80) · saturate 160%</span>
        </div>
        <div className="flex flex-col gap-0.5 sm:pl-3">
          <span className="text-secondary">Behind dialogs: 45% veil, blur 14px</span>
          <span className="mono text-meta text-ink-3">rgba(8,9,11,.45) · modal 92%</span>
        </div>
      </div>
      <p className="m-0 border-t border-line pt-3 text-secondary text-ink-3">
        Works in the PWA: the frost blurs the app&apos;s own content (board, chat, sidebar). Seeing
        the desktop through the window needs a native wrapper.
      </p>
    </GallerySection>
  );
}

/**
 * Controls: buttons, segmented control, toggles, dropdown trigger, search,
 * badges and chips, in the order of the foundations sheet.
 *
 * @returns The section.
 */
function ControlsSection() {
  const [script, setScript] = useState<'setup' | 'cleanup'>('setup');
  const [autoFix, setAutoFix] = useState(true);
  const [autoMerge, setAutoMerge] = useState(false);
  const [infoOpen, setInfoOpen] = useState(true);
  return (
    <GallerySection title="Controls">
      <div className="grid grid-cols-1 gap-x-[18px] gap-y-5 sm:grid-cols-2 xl:grid-cols-3">
        <Specimen label="Primary button">
          <Button variant="primary" icon="plus">
            Task
          </Button>
        </Specimen>
        <Specimen label="Text ghost button">
          <Button icon="orchestrator" iconDot="violet">
            {ORCHESTRATOR_ROLE_LABEL}
          </Button>
        </Specimen>
        <Specimen label="Icon button: default, hover, active">
          <IconButton icon="bell" label="Notifications" />
          <IconButton icon="bell" label="Notifications, hovered" className="bg-hover! text-ink!" />
          <IconButton
            icon="list"
            label="Info panel"
            pressed={infoOpen}
            onClick={() => {
              setInfoOpen(!infoOpen);
            }}
          />
        </Specimen>
        <Specimen label="Segmented control">
          <SegmentedControl
            label="Scripts"
            value={script}
            onChange={setScript}
            options={[
              { value: 'setup', label: 'Setup' },
              { value: 'cleanup', label: 'Cleanup' },
            ]}
          />
        </Specimen>
        <Specimen label="Toggle: on, off">
          <Toggle
            checked={autoFix}
            onCheckedChange={setAutoFix}
            label="Automatically fix CI failures"
          />
          <Toggle
            checked={autoMerge}
            onCheckedChange={setAutoMerge}
            label="Auto-merge when checks pass"
          />
        </Specimen>
        <Specimen label="Dropdown trigger">
          <DropdownTrigger leading={<AgentBadge agent="claude-code" decorative />}>
            {AGENT_LABELS['claude-code']}
          </DropdownTrigger>
        </Specimen>
        <Specimen label="Search field" className="sm:col-span-2">
          <SearchField
            label="Search through board"
            placeholder="Search through board"
            className="max-w-full"
          />
        </Specimen>
        <Specimen label="Count badges">
          <IconButton icon="folder" label="Files" count={48} />
          <CountBadge count={3} />
          <CountBadge count={1} variant="plain" />
        </Specimen>
        <Specimen label="Pill">
          <Pill>open</Pill>
        </Specimen>
        <Specimen label="Code chip">
          <Chip>flag.txt</Chip>
        </Specimen>
        <Specimen label="File chip">
          <Chip variant="file">elf-run/README.md</Chip>
        </Specimen>
      </div>
    </GallerySection>
  );
}

/**
 * Icons: every icon of SPEC.md at 16px in ink-2, with its name.
 *
 * @returns The section.
 */
function IconsSection() {
  return (
    <GallerySection title="Icons" note="16px, stroke 1.75, ink 2" gap={10}>
      <ul className="m-0 grid list-none grid-cols-4 gap-x-0 gap-y-0.5 p-0 text-meta text-ink-2 sm:grid-cols-8 lg:grid-cols-11">
        {ICON_NAMES.map((name) => (
          <li key={name} className="grid min-w-0 justify-items-center gap-1.5 py-2">
            <Icon name={name} />
            <span className="clip max-w-full text-ink-3">{name}</span>
          </li>
        ))}
      </ul>
    </GallerySection>
  );
}

/** Agents shown in the badge table; `fake` is derived (not in SPEC.md). */
const BADGE_AGENTS: AgentKind[] = ['claude-code', 'codex', 'orchestrator', 'fake'];

/** Badge sizes, in table order. */
const BADGE_SIZES: AgentBadgeSize[] = [18, 22, 28];

/**
 * Glyph and agent badges: the wordmark and every agent monogram at every size.
 *
 * @returns The section.
 */
function BadgesSection() {
  return (
    <GallerySection title="Glyph and agent badges">
      <div className="flex h-14 items-center gap-2.5 rounded-card border border-line bg-ground px-3.5">
        <Wordmark />
        <span className="ml-auto text-meta text-ink-3">20px, 15/600</span>
      </div>
      <table className="w-full border-collapse">
        <thead>
          <tr>
            <th scope="col" className="v2-sr-only">
              Agent
            </th>
            {BADGE_SIZES.map((size) => (
              <th
                key={size}
                scope="col"
                className="num w-12 pb-1.5 text-center text-meta font-normal text-ink-3"
              >
                {size}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {BADGE_AGENTS.map((agent) => (
            <tr key={agent}>
              <th scope="row" className="h-[46px] text-left font-normal">
                {AGENT_LABELS[agent]}
                {agent === 'fake' && <span className="text-ink-3"> (derived)</span>}
              </th>
              {BADGE_SIZES.map((size) => (
                <td key={size} className="text-center">
                  <AgentBadge agent={agent} size={size} className="align-middle" />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <p className="m-0 text-meta text-ink-3">
        18 in lists and pills, 22 in card titles, 28 in the model picker. Monograms only, never
        vendor marks.
      </p>
    </GallerySection>
  );
}

/**
 * The foundations sheet: the four rows of V2Foundations.html.
 *
 * @returns The rows.
 */
export function FoundationsRows() {
  return (
    <>
      <div className="grid grid-cols-1 items-stretch gap-4 lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_minmax(0,1fr)]">
        <SurfacesSection />
        <InkSection />
        <StatusSection />
      </div>
      <div className="grid grid-cols-1 items-stretch gap-4 lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
        <TypeScaleSection />
        <RadiiSection />
      </div>
      <div className="grid grid-cols-1 items-stretch gap-4 lg:grid-cols-2">
        <FrostSection />
        <ControlsSection />
      </div>
      <div className="grid grid-cols-1 items-stretch gap-4 lg:grid-cols-[minmax(0,1fr)_330px]">
        <IconsSection />
        <BadgesSection />
      </div>
    </>
  );
}
