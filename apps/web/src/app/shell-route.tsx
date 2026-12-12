import { createRoute } from '@tanstack/react-router';
import { requireLogin } from '../features/auth/require-login';
import { ProjectDialogs } from '../features/projects/project-dialogs';
import { NewTaskDialog } from '../features/session/NewTaskButton';
import { rootRoute } from '../routes/root';
import { AppShell } from '../shell/AppShell';

/**
 * Layout of the signed-in pages: the screen shell, plus the dialogs any
 * entry point opens, mounted once here so they outlive the buttons that open
 * them (the "New task", "New project" and project "+ Task" dialogs keep a
 * creation in progress when a layout change removes the phone drawer).
 *
 * @returns The layout.
 */
function SignedInLayout() {
  return (
    <>
      <AppShell />
      <NewTaskDialog />
      <ProjectDialogs />
    </>
  );
}

/**
 * Pathless layout route of every signed-in page: checks the login, then
 * renders the screen shell around the matched page. Pages register as its
 * children in `registry.ts` (`shellRoutes`).
 */
export const shellRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: 'shell',
  beforeLoad: requireLogin,
  component: SignedInLayout,
});
