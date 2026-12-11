import { useId, useRef, useState } from 'react';
import { AgentBadge } from '../../ui/AgentBadge';
import { AGENT_LABELS, type AgentKind } from '../../ui/agents';
import { Button } from '../../ui/Button';
import { Card } from '../../ui/Card';
import { Chip } from '../../ui/Chip';
import { CountBadge } from '../../ui/CountBadge';
import { DropdownTrigger } from '../../ui/DropdownTrigger';
import { HoverCard } from '../../ui/HoverCard';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { IdleCircle } from '../../ui/IdleCircle';
import { Menu, type MenuItem } from '../../ui/Menu';
import { MenuItemView } from '../../ui/MenuItemView';
import { Modal } from '../../ui/Modal';
import { ModalSurface } from '../../ui/ModalSurface';
import { Pill } from '../../ui/Pill';
import { Popover } from '../../ui/Popover';
import { PopoverSurface } from '../../ui/PopoverSurface';
import { SearchField } from '../../ui/SearchField';
import { SectionHeader } from '../../ui/SectionHeader';
import { SegmentedControl } from '../../ui/SegmentedControl';
import { SettingsRow } from '../../ui/SettingsRow';
import { Spinner } from '../../ui/Spinner';
import { StatusDot } from '../../ui/StatusDot';
import { TextField } from '../../ui/TextField';
import { Textarea } from '../../ui/Textarea';
import { ThinkingIndicator } from '../../ui/ThinkingIndicator';
import { Toggle } from '../../ui/Toggle';
import { STATUS_TONES, TONE_TEXT_CLASS } from '../../ui/tone';
import { Tooltip } from '../../ui/Tooltip';
import { TooltipChip } from '../../ui/TooltipChip';
import { Wordmark } from '../../ui/Wordmark';
import { GallerySection, Specimen } from './parts';

/*
 * Every primitive in every state, beyond the foundations sheet. Overlays
 * appear twice: a live demo (closed until used) and a static picture of the
 * open state drawn with the same surfaces, so screenshots show both.
 */

/** Agents of the agent picker sample. */
type PickerAgent = Exclude<AgentKind, 'orchestrator'>;

/** Entries of the agent picker sample. */
const AGENT_ITEMS: MenuItem<PickerAgent>[] = (['claude-code', 'codex', 'fake'] as const).map(
  (agent) => ({
    value: agent,
    label: AGENT_LABELS[agent],
    leading: <AgentBadge agent={agent} decorative />,
  }),
);

/** Approval modes of SPEC.md's composer. */
type Approval = 'ask' | 'auto' | 'auto-approve';

/** Entries of the approval menu. */
const APPROVAL_ITEMS: MenuItem<Approval>[] = [
  { value: 'ask', label: 'Approve for me', description: 'Asks before risky tools' },
  { value: 'auto', label: 'Auto', description: 'Runs safe tools, asks for the rest' },
  { value: 'auto-approve', label: 'Auto-approve', description: 'Never asks' },
];

/** Session row actions (a plain action menu, one entry disabled). */
const ACTION_ITEMS: MenuItem<'pin' | 'archive' | 'fork' | 'delete'>[] = [
  { value: 'pin', label: 'Pin', leading: <Icon name="pin" className="text-ink-3" /> },
  { value: 'fork', label: 'Fork', leading: <Icon name="fork" className="text-ink-3" /> },
  { value: 'archive', label: 'Archive', leading: <Icon name="archive" className="text-ink-3" /> },
  {
    value: 'delete',
    label: 'Delete',
    leading: <Icon name="trash" className="text-ink-4" />,
    disabled: true,
  },
];

/**
 * Buttons in every state.
 *
 * @returns The section.
 */
function ButtonsSection() {
  return (
    <GallerySection title="Buttons">
      <div className="grid grid-cols-1 gap-x-[18px] gap-y-5 sm:grid-cols-2">
        <Specimen label="Primary: default, disabled">
          <Button variant="primary" icon="plus">
            Task
          </Button>
          <Button variant="primary" disabled>
            Save changes
          </Button>
        </Specimen>
        <Specimen label="Text ghost: default, hover, disabled">
          <Button icon="sign-in">Sign in</Button>
          <Button icon="sign-in" className="bg-hover! text-ink!">
            Sign in
          </Button>
          <Button disabled>Clear all</Button>
        </Specimen>
        <Specimen label="Icon button 34: pressed, dot, count, disabled">
          <IconButton icon="review" label="Review panel" pressed />
          <IconButton icon="orchestrator" label="Orchestrator" dot="violet" />
          <IconButton icon="folder" label="Files" count={7} />
          <IconButton icon="play" label="Run" disabled />
        </Specimen>
        <Specimen label="Icon button 28 and 24, muted">
          <IconButton icon="copy" label="Copy" size={28} muted />
          <IconButton icon="undo" label="Undo" size={28} muted />
          <IconButton icon="fork" label="Fork" size={28} muted />
          <IconButton icon="pin" label="Pin" size={24} iconSize={14} muted />
          <IconButton icon="archive" label="Archive" size={24} iconSize={14} muted />
        </Specimen>
      </div>
    </GallerySection>
  );
}

/**
 * Toggles and segmented controls in every state.
 *
 * @returns The section.
 */
function SwitchesSection() {
  const [on, setOn] = useState(true);
  const [panel, setPanel] = useState<'info' | 'files' | 'review'>('files');
  return (
    <GallerySection title="Toggles and segmented controls">
      <div className="grid grid-cols-1 gap-x-[18px] gap-y-5 sm:grid-cols-2">
        <Specimen label="Toggle md: live, disabled on, disabled off">
          <Toggle checked={on} onCheckedChange={setOn} label="Notifications" />
          <Toggle checked disabled onCheckedChange={() => undefined} label="Locked on" />
          <Toggle checked={false} disabled onCheckedChange={() => undefined} label="Locked off" />
        </Specimen>
        <Specimen label="Toggle sm (dense dialogs)">
          <Toggle size="sm" checked onCheckedChange={() => undefined} label="Dense on" />
          <Toggle size="sm" checked={false} onCheckedChange={() => undefined} label="Dense off" />
        </Specimen>
        <Specimen
          label="Segmented, three options (arrow keys, Home, End)"
          className="sm:col-span-2"
        >
          <SegmentedControl
            label="Side panel"
            value={panel}
            onChange={setPanel}
            options={[
              { value: 'info', label: 'Info' },
              { value: 'files', label: 'Files' },
              { value: 'review', label: 'Review' },
            ]}
          />
        </Specimen>
      </div>
    </GallerySection>
  );
}

/**
 * Dropdown triggers and menus: live menus, and pictures of open ones.
 *
 * @returns The section.
 */
function MenusSection() {
  const [agent, setAgent] = useState<PickerAgent>('claude-code');
  const [approval, setApproval] = useState<Approval>('auto');
  const [lastAction, setLastAction] = useState<string>('none yet');
  return (
    <GallerySection title="Menus and dropdowns">
      <div className="grid grid-cols-1 gap-x-[18px] gap-y-5 sm:grid-cols-3">
        <Specimen label="Agent picker (live)">
          <Menu
            label="Agent"
            items={AGENT_ITEMS}
            value={agent}
            onSelect={setAgent}
            renderTrigger={(props) => (
              <DropdownTrigger {...props} leading={<AgentBadge agent={agent} decorative />}>
                {AGENT_LABELS[agent]}
              </DropdownTrigger>
            )}
          />
        </Specimen>
        <Specimen label="Approval menu, ghost (live)">
          <Menu
            label="Approval mode"
            items={APPROVAL_ITEMS}
            value={approval}
            onSelect={setApproval}
            placement="top-end"
            renderTrigger={(props) => (
              <DropdownTrigger {...props} variant="ghost" leading={<Icon name="shield" />}>
                {APPROVAL_ITEMS.find((item) => item.value === approval)?.label}
              </DropdownTrigger>
            )}
          />
        </Specimen>
        <Specimen label={`Action menu (live) · last: ${lastAction}`}>
          <Menu
            label="Session actions"
            items={ACTION_ITEMS}
            onSelect={setLastAction}
            placement="bottom-end"
            renderTrigger={(props) => (
              <IconButton {...props} icon="more-vertical" label="Session actions" muted />
            )}
          />
        </Specimen>
        <Specimen label="Trigger: closed, open" wrap>
          <DropdownTrigger leading={<AgentBadge agent="codex" decorative />}>Codex</DropdownTrigger>
          <DropdownTrigger aria-expanded leading={<AgentBadge agent="codex" decorative />}>
            Codex
          </DropdownTrigger>
          <DropdownTrigger variant="ghost" aria-expanded leading={<Icon name="shield" />}>
            Auto
          </DropdownTrigger>
        </Specimen>
        <Specimen label="Open menu: selected, keyboard focus" wrap className="sm:col-span-2">
          <PopoverSurface className="flex w-[220px] flex-col gap-0.5 p-1.5">
            {AGENT_ITEMS.map((item) => (
              <MenuItemView
                key={item.value}
                label={item.label}
                leading={item.leading}
                selected={item.value === 'claude-code'}
                className={
                  item.value === 'codex' ? 'bg-hover outline-2 -outline-offset-2 outline-focus' : ''
                }
              />
            ))}
          </PopoverSurface>
          <PopoverSurface className="flex w-[180px] flex-col gap-0.5 p-1.5">
            {ACTION_ITEMS.map((item) => (
              <MenuItemView
                key={item.value}
                label={item.label}
                leading={item.leading}
                disabled={item.disabled}
              />
            ))}
          </PopoverSurface>
        </Specimen>
      </div>
    </GallerySection>
  );
}

/** Notifications of the popover sample. */
const NOTIFICATIONS = [
  {
    icon: 'message',
    tone: 'text-orange',
    title: 'Needs your input',
    description: 'Le port UART répond à 115200 bauds, quelle trame garder ?',
    context: 'cctf-2 · IoT easy : port de debug UART (toy-debug-port)',
    time: '2m',
    unread: true,
  },
  {
    icon: 'double-check',
    tone: 'text-green',
    title: 'Review complete',
    description: 'PR #94 approved, ready to merge.',
    context: 'cctf-2 · Forensics medium : reflet dans la boule de Noël',
    time: '14m',
    unread: false,
  },
] as const;

/**
 * Content of the notifications popover sample.
 *
 * @returns Header and items.
 */
function NotificationsContent() {
  return (
    <>
      <div className="flex flex-none items-center gap-2.5 border-b border-line px-[18px] py-3.5">
        <Icon name="bell" />
        <span className="text-[15px] font-semibold">Notifications</span>
        <CountBadge count={NOTIFICATIONS.length} />
        <Button className="-mr-2.5 ml-auto">Clear all</Button>
      </div>
      <ul className="m-0 min-h-0 flex-1 list-none overflow-y-auto overscroll-contain p-0">
        {NOTIFICATIONS.map((item) => (
          <li
            key={item.title}
            className={`grid grid-cols-[22px_minmax(0,1fr)_auto] gap-x-3 border-b border-line px-[18px] py-3.5 last:border-b-0 ${item.unread ? 'bg-white/4' : ''}`}
          >
            <Icon name={item.icon} className={`mt-0.5 ${item.tone}`} />
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-[15px] font-medium">{item.title}</span>
              <span className="text-ink-3">{item.description}</span>
              <span className="clip text-secondary text-ink-3">{item.context}</span>
            </div>
            <span className="num text-secondary text-ink-3">{item.time}</span>
          </li>
        ))}
      </ul>
    </>
  );
}

/**
 * Content of a session hover card (SPEC.md "Hover card").
 *
 * @returns Title row, branch, PR and status line.
 */
function SessionPreview() {
  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex items-start gap-2.5">
        <AgentBadge agent="codex" size={22} />
        <span className="line-clamp-2 font-semibold">
          OSINT multi : radar et plaque floutée (speed-trap)
        </span>
      </div>
      <div className="flex items-center gap-2 text-ink-3">
        <Icon name="branch" size={14} />
        <span className="mono text-code">speed-trap</span>
      </div>
      <div className="flex items-center gap-2">
        <Icon name="pull-request" size={14} className="text-green" />
        <span className="font-medium">#95</span>
      </div>
      <div className="flex items-center gap-2 text-secondary">
        <Spinner tone="orange" />
        <span className="font-medium text-orange">Checks running</span>
        <span className="num ml-auto text-ink-3">4m</span>
      </div>
    </div>
  );
}

/**
 * Body of the live modal: settings rows, a menu inside the dialog, a footer.
 *
 * @param props - Close handler.
 * @returns The body.
 */
function ModalBody({ onClose }: { onClose: () => void }) {
  const [autoFix, setAutoFix] = useState(true);
  const [agent, setAgent] = useState<PickerAgent>('codex');
  return (
    <div className="flex flex-col">
      <SectionHeader variant="settings" title="Pull requests" />
      <SettingsRow
        label="Automatically fix CI failures"
        description="Workers push a fix when checks fail."
        control={({ labelId, descriptionId }) => (
          <Toggle
            checked={autoFix}
            onCheckedChange={setAutoFix}
            aria-labelledby={labelId}
            aria-describedby={descriptionId}
          />
        )}
      />
      <SettingsRow
        label="Default agent"
        control={({ labelId }) => (
          <Menu
            label="Default agent"
            items={AGENT_ITEMS}
            value={agent}
            onSelect={setAgent}
            placement="bottom-end"
            renderTrigger={(props) => (
              <DropdownTrigger
                {...props}
                aria-labelledby={`${labelId} ${props.id}`}
                leading={<AgentBadge agent={agent} decorative />}
              >
                {AGENT_LABELS[agent]}
              </DropdownTrigger>
            )}
          />
        )}
      />
      <div className="flex justify-end gap-2 pt-5">
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="primary" onClick={onClose}>
          Save changes
        </Button>
      </div>
    </div>
  );
}

/**
 * Overlays: live popover, modal, tooltip and hover card, and pictures of
 * their open states.
 *
 * @returns The section.
 */
function OverlaysSection() {
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const bellRef = useRef<HTMLButtonElement>(null);
  return (
    <GallerySection title="Overlays">
      <div className="grid grid-cols-1 gap-x-[18px] gap-y-5 sm:grid-cols-4">
        <Specimen label="Popover (live)">
          <IconButton
            ref={bellRef}
            icon="bell"
            label="Notifications"
            aria-haspopup="dialog"
            aria-expanded={popoverOpen}
            onClick={() => {
              setPopoverOpen(!popoverOpen);
            }}
          />
          <Popover
            open={popoverOpen}
            onClose={() => {
              setPopoverOpen(false);
            }}
            anchorRef={bellRef}
            label="Notifications"
            placement="bottom-start"
            className="w-[min(440px,calc(100vw-16px))]"
          >
            <NotificationsContent />
          </Popover>
        </Specimen>
        <Specimen label="Modal (live)">
          <Button
            icon="gear"
            onClick={() => {
              setModalOpen(true);
            }}
          >
            Project settings
          </Button>
          <Modal
            open={modalOpen}
            onClose={() => {
              setModalOpen(false);
            }}
            title="Project settings"
            className="max-w-[640px]"
          >
            <ModalBody
              onClose={() => {
                setModalOpen(false);
              }}
            />
          </Modal>
        </Specimen>
        <Specimen label="Tooltip (live: hover or focus)">
          <Tooltip content="Codex">
            {(props) => (
              <button
                type="button"
                {...props}
                aria-label="Use Codex"
                className="inline-flex size-10 items-center justify-center rounded-[9px] border-0 bg-transparent hover:bg-surface-3"
              >
                <AgentBadge agent="codex" size={28} decorative />
              </button>
            )}
          </Tooltip>
        </Specimen>
        <Specimen label="Hover card (live)">
          <HoverCard content={<SessionPreview />}>
            {(props) => (
              <a {...props} href="#speed-trap" className="clip text-ink-2 underline">
                speed-trap
              </a>
            )}
          </HoverCard>
        </Specimen>
      </div>
      <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-[minmax(0,440px)_minmax(0,1fr)]">
        <Specimen label="Popover, open" wrap>
          <PopoverSurface className="w-full max-w-[440px] overflow-hidden">
            <NotificationsContent />
          </PopoverSurface>
        </Specimen>
        <div className="flex flex-col gap-5">
          <Specimen label="Hover card, open" wrap>
            <PopoverSurface className="w-[300px] max-w-full px-4 py-3.5">
              <SessionPreview />
            </PopoverSurface>
          </Specimen>
          <Specimen label="Tooltip, shown" wrap>
            <div className="flex flex-col items-center gap-1.5">
              <span className="inline-flex size-10 items-center justify-center rounded-[9px] bg-surface-3">
                <AgentBadge agent="codex" size={28} decorative />
              </span>
              <TooltipChip>Codex</TooltipChip>
            </div>
          </Specimen>
        </div>
      </div>
      <Specimen label="Modal, open (veil over the page)" wrap>
        <div className="relative w-full overflow-hidden rounded-card border border-line bg-ambient p-6">
          <div className="veil absolute inset-0 bg-veil" />
          <ModalSurface className="relative mx-auto flex max-w-[520px] flex-col">
            <div className="flex items-center gap-2 px-7 pt-[22px] pb-1">
              <span className="text-[20px]/7 font-semibold">Project settings</span>
              <Icon name="x" className="ml-auto text-ink-3" />
            </div>
            <div className="px-7 pb-[22px]">
              <SettingsRow
                label="Automatically fix CI failures"
                className="border-b-0"
                control={({ labelId }) => (
                  <Toggle checked onCheckedChange={() => undefined} aria-labelledby={labelId} />
                )}
              />
            </div>
          </ModalSurface>
        </div>
      </Specimen>
    </GallerySection>
  );
}

/**
 * Text fields, search fields and text areas in every state.
 *
 * @returns The section.
 */
function FieldsSection() {
  return (
    <GallerySection title="Fields">
      <div className="grid grid-cols-1 gap-x-[18px] gap-y-5 sm:grid-cols-2">
        <TextField label="Project name" placeholder="cctf-2" />
        <TextField
          label="Repository path"
          defaultValue="~/code/cctf-2"
          hint="Cloned into the sandbox."
        />
        <TextField
          label="Branch"
          defaultValue="elf-run"
          error="A session already uses this branch."
        />
        <TextField label="Session prefix" defaultValue="ao" disabled />
        <Specimen label="Search: empty">
          <SearchField label="Search sessions" placeholder="Search sessions" className="w-full" />
        </Specimen>
        <Specimen label="Search: filled">
          <SearchField label="Search sessions, filled" defaultValue="mqtt" className="w-full" />
        </Specimen>
        <Textarea label="Setup script" defaultValue={'pnpm install\npnpm --filter elf-run build'} />
        <Specimen label="Textarea, bare (composer)" wrap>
          <div className="w-full rounded-composer border border-white/8 bg-surface pt-3.5 pr-3.5 pb-2.5 pl-[18px] shadow-composer">
            <Textarea
              variant="bare"
              label="Message"
              rows={2}
              placeholder="Ask anything about this project"
            />
          </div>
        </Specimen>
      </div>
    </GallerySection>
  );
}

/**
 * Chips, pills and count badges in every variant.
 *
 * @returns The section.
 */
function ChipsSection() {
  return (
    <GallerySection title="Chips, pills and badges">
      <div className="grid grid-cols-1 gap-x-[18px] gap-y-5 sm:grid-cols-2">
        <Specimen label="Chip: code, file, neutral" wrap>
          <Chip>cat flag.txt</Chip>
          <Chip variant="file">checker.py</Chip>
          <Chip variant="neutral">
            <Icon name="branch" size={12} />
            elf-run
          </Chip>
        </Specimen>
        <Specimen label="File chip, truncated">
          <span className="flex w-[180px] min-w-0">
            <Chip variant="file">challenges/osint/elf-run/assets/footing.gpx</Chip>
          </span>
        </Specimen>
        <Specimen label="Pill" wrap>
          <Pill>open</Pill>
          <Pill>draft</Pill>
          <Pill>
            <Icon name="pull-request" size={12} className="text-green" />
            merged
          </Pill>
        </Specimen>
        <Specimen label="Count badge: overlay, mono, plain" wrap>
          <IconButton icon="bell" label="Notifications" count={12} />
          <CountBadge count={12} />
          <CountBadge count={12} variant="plain" />
        </Specimen>
      </div>
    </GallerySection>
  );
}

/**
 * A board card built from the primitives (SPEC.md "Board card").
 *
 * @param props - Whether to draw the hover border.
 * @returns The card.
 */
function BoardCardSample({ hovered = false }: { hovered?: boolean }) {
  return (
    <Card as="article" interactive className={hovered ? 'border-line-strong' : ''}>
      <div className="flex flex-col gap-2.5 px-4 py-3.5">
        <div className="flex items-start gap-2.5">
          <AgentBadge agent="claude-code" size={22} />
          <span className="line-clamp-2 font-semibold">
            Forensics medium : reflet dans la boule de Noël (christmas-bauble)
          </span>
        </div>
        <div className="flex items-center gap-2 text-ink-3">
          <Icon name="branch" size={14} />
          <span className="mono text-code">christmas-bauble</span>
        </div>
        <div className="flex items-center gap-2">
          <Icon name="pull-request" size={14} className="text-green" />
          <span className="font-medium">#94</span>
        </div>
      </div>
      <div className="flex items-center gap-2 border-t border-line px-4 py-2.5 text-secondary">
        <span className="font-medium text-green">Approved</span>
        <span className="num ml-auto text-ink-3">1h</span>
      </div>
    </Card>
  );
}

/**
 * Cards, section headers and settings rows.
 *
 * @returns The section.
 */
function RowsSection() {
  const [expanded, setExpanded] = useState(true);
  const [autoMerge, setAutoMerge] = useState(false);
  const bodyId = useId();
  return (
    <GallerySection title="Cards, headers and rows">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Specimen label="Card: default" wrap>
          <BoardCardSample />
        </Specimen>
        <Specimen label="Card: hover" wrap>
          <BoardCardSample hovered />
        </Specimen>
      </div>
      <div className="flex flex-col gap-4">
        <SectionHeader
          title="Pull request"
          expanded={expanded}
          onToggle={() => {
            setExpanded(!expanded);
          }}
          controlsId={bodyId}
        />
        <div id={bodyId} hidden={!expanded} className="text-secondary text-ink-3">
          The section body, hidden when the header is collapsed.
        </div>
        <SectionHeader title="Activity" expanded={false} onToggle={() => undefined} />
        <SectionHeader title="Usage" actions={<Button className="-mr-2.5">View details</Button>} />
      </div>
      <div className="flex flex-col">
        <SectionHeader variant="settings" title="Merging" />
        <SettingsRow
          label="Auto-merge when checks pass"
          description="Merges approved pull requests once every check is green."
          control={({ labelId, descriptionId }) => (
            <Toggle
              checked={autoMerge}
              onCheckedChange={setAutoMerge}
              aria-labelledby={labelId}
              aria-describedby={descriptionId}
            />
          )}
        />
        <SettingsRow
          label="Merge method"
          control={() => (
            <SegmentedControl
              label="Merge method"
              value="squash"
              onChange={() => undefined}
              options={[
                { value: 'squash', label: 'Squash' },
                { value: 'merge', label: 'Merge' },
              ]}
            />
          )}
        />
      </div>
    </GallerySection>
  );
}

/**
 * Status indicators, the thinking indicator and the wordmark.
 *
 * @returns The section.
 */
function IndicatorsSection() {
  return (
    <GallerySection title="Indicators">
      <div className="grid grid-cols-1 gap-x-[18px] gap-y-5 sm:grid-cols-2">
        <Specimen label="Status dots, 8 and 6">
          {STATUS_TONES.map((tone) => (
            <StatusDot key={tone} tone={tone} label={tone} />
          ))}
          {STATUS_TONES.map((tone) => (
            <StatusDot key={`small-${tone}`} tone={tone} size={6} />
          ))}
        </Specimen>
        <Specimen label="Spinners, 14 and 16; idle circle">
          {STATUS_TONES.filter((tone) => tone !== 'idle').map((tone) => (
            <Spinner key={tone} tone={tone} />
          ))}
          <Spinner size={16} />
          <IdleCircle />
        </Specimen>
        <Specimen label="Thinking indicator">
          <ThinkingIndicator elapsed="7m" />
        </Specimen>
        <Specimen label="Working title (shimmer)">
          <span className="clip">
            <span className="shimmer">OSINT easy : footing de l&apos;elfe en GPX</span>
          </span>
        </Specimen>
        <Specimen label="Status labels">
          {(['blue', 'pink', 'orange', 'green', 'red'] as const).map((tone) => (
            <span key={tone} className={`text-secondary font-medium ${TONE_TEXT_CLASS[tone]}`}>
              {tone}
            </span>
          ))}
        </Specimen>
        <Specimen label="Wordmark">
          <Wordmark />
        </Specimen>
      </div>
    </GallerySection>
  );
}

/**
 * The component states part of the gallery.
 *
 * @returns The sections.
 */
export function StatesRows() {
  return (
    <>
      <div className="grid grid-cols-1 items-stretch gap-4 lg:grid-cols-2">
        <ButtonsSection />
        <SwitchesSection />
      </div>
      <MenusSection />
      <OverlaysSection />
      <div className="grid grid-cols-1 items-stretch gap-4 lg:grid-cols-2">
        <FieldsSection />
        <div className="flex flex-col gap-4">
          <ChipsSection />
          <IndicatorsSection />
        </div>
      </div>
      <RowsSection />
    </>
  );
}
