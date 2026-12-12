import { SESSION_ROLE_LABELS } from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { Link, useMatchRoute } from '@tanstack/react-router';
import type { CSSProperties } from 'react';
import type { TopBarActionProps } from '../../shell/extensions';
import { cx } from '../../ui/cx';
import { Icon } from '../../ui/Icon';
import { StatusDot } from '../../ui/StatusDot';
import { sessionQuery } from '../session/queries';
import { ACTIVE_ORCHESTRATOR_ACTIVITIES, useOrchestratorActive } from './use-orchestrator-activity';

/** The orchestrator's name (a role, not the product). */
const LABEL = SESSION_ROLE_LABELS.orchestrator;

/** Dot ring of the button: the ground the top bar sits on. */
const ON_GROUND = { '--v2-dot-ring': 'var(--color-ground)' } as CSSProperties;

/** Props of {@link OrchestratorButton}. */
interface OrchestratorButtonProps {
  /** The project whose orchestrator it opens. */
  projectId: string;
  /** The page is the orchestrator's: icon only, in the active look. */
  current: boolean;
  /** The orchestrator is starting, working or waiting for the user. */
  active: boolean;
}

/**
 * The top bar's link to the project's orchestrator (SPEC.md "Top bar"): the
 * "Orchestrator" text ghost button with the tree icon on the project's other
 * pages and sessions, the tree icon alone in the active look on the
 * orchestrator's own page (V2OrchestratorHome.html, V2OrchestratorChat.html),
 * with the 6px violet dot while the orchestrator works.
 *
 * @param props - Project, current page and activity.
 * @returns The link.
 */
function OrchestratorButton({ projectId, current, active }: OrchestratorButtonProps) {
  return (
    <Link
      to="/projects/$projectId/orchestrator"
      params={{ projectId }}
      aria-label={active ? `${LABEL}, active` : LABEL}
      aria-current={current ? 'page' : undefined}
      style={ON_GROUND}
      className={cx(
        'hov inline-flex h-[34px] flex-none items-center gap-2 rounded-control text-ui whitespace-nowrap no-underline',
        current ? 'w-[34px] justify-center bg-surface-2 text-ink' : 'px-2.5 text-ink-2',
      )}
    >
      <span className="relative inline-flex">
        <Icon name="orchestrator" />
        {active && (
          <StatusDot
            tone="violet"
            size={6}
            className="absolute -top-0.5 -right-[3px] shadow-[0_0_0_2px_var(--v2-dot-ring,var(--color-panel))]"
          />
        )}
      </span>
      {!current && <span aria-hidden="true">{LABEL}</span>}
    </Link>
  );
}

/**
 * The orchestrator button of a session's top bar: for a session of a
 * project; the orchestrator's own session gets the active look.
 *
 * @param props - The session.
 * @returns The button, or nothing for a session outside a project.
 */
function SessionOrchestratorButton({ sessionId }: { sessionId: string }) {
  // The session page already loaded it: read from the cache.
  const { data: session } = useQuery(sessionQuery(sessionId));
  const projectId = session?.projectId ?? null;
  const own = session?.role === 'orchestrator';
  const polledActive = useOrchestratorActive(own ? null : projectId, false);
  if (projectId === null) return null;
  const active = own ? ACTIVE_ORCHESTRATOR_ACTIVITIES.includes(session.activity) : polledActive;
  return <OrchestratorButton projectId={projectId} current={own} active={active} />;
}

/**
 * The orchestrator button of a project page (its sessions, its board, the
 * orchestrator's home).
 *
 * @param props - The project.
 * @returns The button.
 */
function ProjectOrchestratorButton({ projectId }: { projectId: string }) {
  const matchRoute = useMatchRoute();
  const current =
    matchRoute({ to: '/projects/$projectId/orchestrator', params: { projectId } }) !== false;
  const active = useOrchestratorActive(projectId, !current);
  return <OrchestratorButton projectId={projectId} current={current} active={active} />;
}

/**
 * Top-bar action: the link to the project's orchestrator, on the project's
 * pages and its sessions (desktop; on phones the drawer's project row has
 * it, as in the mobile mockups).
 *
 * @param props - The page the top bar belongs to, and whether it is the phone bar.
 * @returns The button, or nothing.
 */
export function OrchestratorAction({ page, compact }: TopBarActionProps) {
  if (compact || page.kind === 'page') return null;
  if (page.kind === 'project') return <ProjectOrchestratorButton projectId={page.projectId} />;
  return <SessionOrchestratorButton sessionId={page.sessionId} />;
}
