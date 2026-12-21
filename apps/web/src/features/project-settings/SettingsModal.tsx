import type { AuthorizationAction, Project } from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { useLocation } from '@tanstack/react-router';
import { useEffect, useId, useLayoutEffect, useRef, type MouseEvent, type ReactNode } from 'react';
import { ApiRequestError, errorMessage } from '../../lib/http';
import { MAIN_CONTENT_ID } from '../../shell/focus-targets';
import { Button } from '../../ui/Button';
import { cx } from '../../ui/cx';
import { focusFirst, trapTab } from '../../ui/focus';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { ModalSurface } from '../../ui/ModalSurface';
import { LAYER_ATTRIBUTE, Portal } from '../../ui/Portal';
import { Spinner } from '../../ui/Spinner';
import { useDismiss } from '../../ui/use-dismiss';
import { useFocusReturn } from '../../ui/use-focus-return';
import { ChatSettings } from '../notifications/ChatSettings';
import { ProjectMemoryTab } from '../memory/ProjectMemoryTab';
import { SectionTitle, TabScroll } from './layout';
import { projectQuery, useProjectAccess } from '../projects/queries';
import { ProjectAvatar } from '../projects/ProjectAvatar';
import { SettingsIcon } from './SettingsIcon';
import { SETTINGS_TAB_LABELS, SETTINGS_TABS, type SettingsTab } from './settings-url';
import { AgentsTab } from './tabs/AgentsTab';
import { AccessTab } from './tabs/AccessTab';
import { CuesTab } from './tabs/CuesTab';
import { EnvironmentTab } from './tabs/EnvironmentTab';
import { McpTab } from './tabs/McpTab';
import { GeneralTab } from './tabs/GeneralTab';
import { RepositoriesTab } from './tabs/RepositoriesTab';
import { BranchAndPullRequestSections } from './tabs/BranchAndPullRequestSections';
import { SandboxTab } from './tabs/SandboxTab';
import { IssueTrackerTab } from './tabs/IssueTrackerTab';
import { WebhooksTab } from './tabs/WebhooksTab';

/** Icon of each tab in the navigation, as the mockups draw them. */
const TAB_ICONS: Readonly<Record<SettingsTab, ReactNode>> = {
  general: <Icon name="gear" />,
  repositories: <Icon name="list" />,
  access: <Icon name="lock" />,
  agents: <SettingsIcon name="bot" />,
  sandbox: <Icon name="terminal" />,
  environment: <Icon name="key" />,
  memory: <Icon name="pin" />,
  integrations: <Icon name="globe" />,
};

/** Parts of the Integrations tab, each with its own read permission. */
const INTEGRATION_PARTS = ['issue-tracker', 'notifications', 'webhooks'] as const;

/** A part of the Integrations tab. */
type IntegrationPart = (typeof INTEGRATION_PARTS)[number];

/** Read permission of each part of the Integrations tab. */
const INTEGRATION_PART_PERMISSIONS: Readonly<Record<IntegrationPart, AuthorizationAction>> = {
  'issue-tracker': 'project.integration.read',
  notifications: 'project.integration.read',
  webhooks: 'project.webhooks.read',
};

/** Tabs whose underlying data has a separate read permission. */
const INTEGRATION_PERMISSIONS: Partial<Record<SettingsTab, AuthorizationAction>> = {
  environment: 'project.environment.read',
  memory: 'project.memory.read',
};

/** Props of {@link SettingsModal}. */
export interface SettingsModalProps {
  /** Project whose settings are shown. */
  projectId: string;
  /** Tab shown; null shows the navigation alone (phones). */
  tab: SettingsTab | null;
  /** Phone layout: a full-screen page, the navigation as its first screen. */
  mobile: boolean;
  /** URL of a tab, for the navigation's links. */
  tabHref: (tab: SettingsTab | null) => string;
  /** Shows a tab (null: back to the navigation on phones). */
  onSelectTab: (tab: SettingsTab | null) => void;
  /** Closes the settings (the close button, Escape, the veil). */
  onClose: () => void;
}

/**
 * Tells whether a click asks the browser for a new tab or window, which a
 * link should then be left to do.
 *
 * @param event - The click.
 * @returns True with a modifier key or another button than the main one.
 */
function opensElsewhere(event: MouseEvent): boolean {
  return event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
}

/**
 * The project settings modal of SPEC.md ("Modal (project settings)"): over
 * the content pane, with the navigation on the
 * left and the tab on the right (title, close button, scrolling
 * content). On phones it is a full-screen page whose first screen is the
 * navigation. Focus is trapped inside, Escape and the close button close it,
 * and focus goes back to the element that opened it.
 *
 * @param props - Project, tab, layout and navigation handlers.
 * @returns The modal.
 */
export function SettingsModal({
  projectId,
  tab,
  mobile,
  tabHref,
  onSelectTab,
  onClose,
}: SettingsModalProps) {
  const surfaceRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const navLinks = useRef(new Map<SettingsTab, HTMLAnchorElement>());
  const shownTab = useRef(tab);
  const descriptionId = useId();
  const pathname = useLocation({ select: (location) => location.pathname });
  const projectState = useQuery(projectQuery(projectId));
  const project = projectState.data;
  const access = useProjectAccess(projectId);
  const readableParts = INTEGRATION_PARTS.filter(
    (part) => access(INTEGRATION_PART_PERMISSIONS[part]) === null,
  );
  const integrationReason = (entry: SettingsTab) => {
    if (entry === 'integrations') {
      // Shown when any of its parts can be read; each part checks its own.
      return readableParts.length > 0 ? null : access('project.integration.read');
    }
    const action = INTEGRATION_PERMISSIONS[entry];
    return action === undefined ? null : access(action);
  };
  const editReason =
    // These tabs gate their body on their own read permission and their edits inside.
    tab === 'environment' || tab === 'memory'
      ? integrationReason(tab)
      : ((tab === null ? null : integrationReason(tab)) ?? access('project.settings.edit'));

  // Declared first: it records where focus was before the modal takes it.
  useFocusReturn(true, surfaceRef);
  useDismiss({ open: true, onDismiss: onClose, floatingRef: surfaceRef, outsidePress: false });

  useLayoutEffect(() => {
    const pane = document.getElementById(MAIN_CONTENT_ID);
    const surface = surfaceRef.current;
    if (mobile || pane === null || surface === null) return;
    // The settings host is outside the shell, so size its portal to the live pane.
    const align = () => {
      const { top, right, bottom, left } = pane.getBoundingClientRect();
      Object.assign(surface.style, {
        top: `${top}px`,
        right: `${window.innerWidth - right}px`,
        bottom: `${window.innerHeight - bottom}px`,
        left: `${left}px`,
      });
    };
    align();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(align);
    observer?.observe(pane);
    window.addEventListener('resize', align);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', align);
      surface.removeAttribute('style');
    };
  }, [mobile, pathname]);

  useEffect(() => {
    const surface = surfaceRef.current;
    if (surface === null) return;
    // The current tab's entry, else the first entry (the phone's navigation
    // screen), else the first control (a phone tab: its back button).
    const entry =
      surface.querySelector<HTMLElement>('nav [aria-current="page"]') ??
      surface.querySelector<HTMLElement>('nav a');
    if (entry === null) focusFirst(surface);
    else entry.focus();
    // Focus that lands on the page behind comes back in; overlays opened from
    // the modal (menus, the confirmation) live in their own layer and keep it.
    const onFocusIn = (event: FocusEvent): void => {
      const target = event.target;
      if (!(target instanceof Element) || surface.contains(target)) return;
      const layer = target.closest(`[${LAYER_ATTRIBUTE}]`);
      if (layer !== null && !layer.contains(surface)) return;
      focusFirst(surface);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      trapTab(event, surface);
    };
    document.addEventListener('focusin', onFocusIn);
    surface.addEventListener('keydown', onKeyDown);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('focusin', onFocusIn);
      surface.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = overflow;
      // Archiving can remove the project menu that opened this dialog.
      requestAnimationFrame(() => {
        if (!surface.isConnected && document.activeElement === document.body) {
          document.getElementById(MAIN_CONTENT_ID)?.focus();
        }
      });
    };
  }, []);

  // On phones one screen replaces the other: focus follows to the tab's
  // title, or back to the navigation entry of the tab that was shown.
  useEffect(() => {
    const previous = shownTab.current;
    shownTab.current = tab;
    if (!mobile || previous === tab) return;
    if (tab !== null) titleRef.current?.focus();
    else if (previous !== null) navLinks.current.get(previous)?.focus();
  }, [tab, mobile]);

  const showNav = !mobile || tab === null;
  const showTab = tab !== null;

  return (
    <Portal>
      <div className="fixed inset-0 z-50">
        <div aria-hidden="true" className="veil absolute inset-0 bg-veil" onClick={onClose} />
        <ModalSurface
          ref={surfaceRef}
          role="dialog"
          aria-modal="true"
          aria-label="Project settings"
          aria-describedby={descriptionId}
          tabIndex={-1}
          className="absolute inset-0 flex overflow-hidden rounded-panel! border-line! bg-panel! shadow-panel! outline-none mobile:rounded-none! mobile:border-0"
        >
          <p id={descriptionId} className="v2-sr-only">
            {project?.name ?? 'Loading project'}
          </p>
          {showNav && (
            <nav
              aria-label="Project settings sections"
              className="flex w-[230px] flex-none flex-col gap-0.5 border-r border-line bg-white/2 px-2.5 py-3.5 mobile:w-full mobile:border-r-0 mobile:bg-transparent mobile:px-2 mobile:py-2"
            >
              {mobile ? (
                <div className="flex items-center gap-1 pb-3">
                  <div className="flex min-w-0 flex-1 flex-col px-2">
                    <h2 className="m-0 text-[20px]/7 font-semibold">Project settings</h2>
                    {project !== undefined && (
                      <span className="clip text-secondary text-ink-3">{project.name}</span>
                    )}
                  </div>
                  <IconButton
                    icon="x"
                    label="Close settings"
                    className="size-11! flex-none"
                    onClick={onClose}
                  />
                </div>
              ) : (
                <div className="px-2.5 pt-0.5 pb-2 text-meta text-ink-3">Project settings</div>
              )}
              {SETTINGS_TABS.filter((entry) => integrationReason(entry) === null).map((entry) => {
                const selected = entry === tab;
                return (
                  <a
                    key={entry}
                    ref={(node) => {
                      if (node === null) navLinks.current.delete(entry);
                      else navLinks.current.set(entry, node);
                    }}
                    href={tabHref(entry)}
                    aria-current={selected ? 'page' : undefined}
                    onClick={(event) => {
                      if (opensElsewhere(event)) return;
                      event.preventDefault();
                      if (!selected) onSelectTab(entry);
                    }}
                    className={cx(
                      'hov flex h-[34px] w-full items-center gap-2.5 rounded-nav px-2.5 text-ui no-underline mobile:h-11',
                      selected ? 'bg-selected text-ink' : 'text-ink-2 hover:text-ink-2',
                    )}
                  >
                    {TAB_ICONS[entry]}
                    <span className="flex-1">{SETTINGS_TAB_LABELS[entry]}</span>
                    {mobile && <Icon name="chevron-right" size={14} className="text-ink-3" />}
                  </a>
                );
              })}
            </nav>
          )}
          {showTab && (
            <div className="relative flex min-w-0 flex-1 flex-col">
              <div className="flex flex-none items-center gap-1 pt-[22px] pr-[22px] pb-1.5 pl-7 mobile:gap-2 mobile:px-2 mobile:pt-2 mobile:pb-1">
                {mobile && (
                  <IconButton
                    icon="arrow-left"
                    label="All settings"
                    className="size-11! flex-none"
                    onClick={() => {
                      onSelectTab(null);
                    }}
                  />
                )}
                <h2
                  ref={titleRef}
                  tabIndex={-1}
                  className="m-0 min-w-0 flex-1 text-title outline-none"
                >
                  {SETTINGS_TAB_LABELS[tab]}
                </h2>
                <IconButton
                  icon="x"
                  label="Close settings"
                  className="flex-none mobile:size-11!"
                  onClick={onClose}
                />
              </div>
              {project === undefined ? (
                <ProjectState
                  error={projectState.error}
                  retrying={projectState.isFetching}
                  onRetry={() => {
                    void projectState.refetch();
                  }}
                />
              ) : tab === 'repositories' ? (
                <TabScroll>
                  <RepositoriesTab
                    key={project.id}
                    project={project}
                    canManage={editReason === null}
                  />
                  {editReason === null && <BranchAndPullRequestSections project={project} />}
                </TabScroll>
              ) : editReason === null || tab === 'access' ? (
                tab === 'environment' ? (
                  <EnvironmentTab
                    project={project}
                    canManage={access('project.environment.manage') === null}
                  />
                ) : tab === 'integrations' ? (
                  <IntegrationsTab project={project} parts={readableParts} />
                ) : (
                  <TabContent tab={tab} project={project} />
                )
              ) : (
                <div className="px-7 pb-5 mobile:px-4">
                  <p className="m-0 flex items-center gap-1 font-medium">
                    <ProjectAvatar project={project} />
                    {project.name}
                  </p>
                  <p className="m-0 text-ink-2 [overflow-wrap:anywhere]">{project.repoUrl}</p>
                  <p className="mt-2 text-secondary text-ink-3">{editReason}</p>
                </div>
              )}
            </div>
          )}
        </ModalSurface>
      </div>
    </Portal>
  );
}

/** Props of {@link TabContent}. */
interface TabContentProps {
  /** The tab. */
  tab: Exclude<SettingsTab, 'environment' | 'repositories' | 'integrations'>;
  /** The project, loaded. */
  project: Project;
}

/**
 * A part of a merged tab under its own heading (MCP servers and Cues on
 * Agents, the parts of Integrations).
 *
 * @param props - Heading and content.
 * @returns The section.
 */
function TabPart({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="flex flex-col">
      <SectionTitle>{title}</SectionTitle>
      {children}
    </section>
  );
}

/**
 * The content of a tab.
 *
 * @param props - Tab and project.
 * @returns The tab's component.
 */
function TabContent({ tab, project }: TabContentProps) {
  switch (tab) {
    case 'general':
      return <GeneralTab project={project} />;
    case 'access':
      return <AccessTab key={project.id} project={project} />;
    case 'agents':
      return (
        <TabScroll>
          <AgentsTab project={project} />
          <TabPart title="MCP servers">
            <McpTab key={project.id} project={project} />
          </TabPart>
          <TabPart title="Cues">
            <CuesTab project={project} />
          </TabPart>
        </TabScroll>
      );
    case 'sandbox':
      return <SandboxTab project={project} />;
    case 'memory':
      return (
        <TabScroll>
          <ProjectMemoryTab projectId={project.id} />
        </TabScroll>
      );
  }
}

/** Props of {@link IntegrationsTab}. */
interface IntegrationsTabProps {
  /** The project, loaded. */
  project: Project;
  /** The parts the caller may read, in order. */
  parts: readonly IntegrationPart[];
}

/**
 * The Integrations tab: issue tracker, chat notifications and webhooks, each
 * shown only to those who may read it.
 *
 * @param props - Project and readable parts.
 * @returns The tab's content.
 */
function IntegrationsTab({ project, parts }: IntegrationsTabProps) {
  return (
    <TabScroll>
      {parts.map((part) => {
        switch (part) {
          case 'issue-tracker':
            return (
              <TabPart key={part} title="Issue tracker">
                <IssueTrackerTab projectId={project.id} />
              </TabPart>
            );
          case 'notifications':
            return (
              <TabPart key={part} title="Chat notifications">
                <ChatSettings projectId={project.id} />
              </TabPart>
            );
          case 'webhooks':
            return (
              // Its own "Outgoing webhooks" heading names it.
              <div key={part} className="pt-3">
                <WebhooksTab key={project.id} projectId={project.id} />
              </div>
            );
        }
      })}
    </TabScroll>
  );
}

/** Props of {@link ProjectState}. */
interface ProjectStateProps {
  /** Why the project could not be loaded, or null while it loads. */
  error: Error | null;
  /** Whether a new attempt runs. */
  retrying: boolean;
  /** Loads it again. */
  onRetry: () => void;
}

/**
 * What a tab shows before its project is loaded: a spinner, or why it
 * could not be (with Retry, unless the project does not exist).
 *
 * @param props - Error, retry state and handler.
 * @returns The state.
 */
function ProjectState({ error, retrying, onRetry }: ProjectStateProps) {
  if (error === null) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <Spinner size={18} tone="idle" label="Loading project" />
      </div>
    );
  }
  const missing = error instanceof ApiRequestError && error.status === 404;
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 px-7 text-center">
      <p role="alert" className="m-0 text-ink-2">
        {missing
          ? 'This project does not exist.'
          : `Could not load the project: ${errorMessage(error)}`}
      </p>
      {!missing && (
        <Button onClick={onRetry} disabled={retrying} icon="refresh">
          {retrying ? 'Retrying…' : 'Retry'}
        </Button>
      )}
    </div>
  );
}
