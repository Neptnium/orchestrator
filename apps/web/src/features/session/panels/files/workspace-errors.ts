import { errorMessage } from '../../../../lib/http';
import { workspaceErrorCode } from './api';

/** What the panel says about a failed workspace request. */
export interface WorkspaceProblem {
  /** Short title ("No runner connected"). */
  title: string;
  /** One sentence for the user. */
  description: string;
  /** Whether trying again can help (a Retry button is offered). */
  retry: boolean;
}

/** What failed: the whole tree, one folder or one file. */
export type WorkspaceSubject = 'files' | 'folder' | 'file';

/** "the files", "this folder", "this file". */
const SUBJECT_TEXT: Record<WorkspaceSubject, string> = {
  files: 'the files',
  folder: 'this folder',
  file: 'this file',
};

/**
 * Describes a failed workspace request from its error code
 * (`WorkspaceApiError.code`, docs/protocol.md "Workspace RPC").
 *
 * @remarks
 * Codes with a known cause get a sentence of their own; the others (and
 * failures without a code: network, unknown session) show the API's message.
 *
 * @param error - The thrown value.
 * @param subject - What was being read.
 * @returns Title, description and whether to offer a retry.
 */
export function describeWorkspaceError(
  error: unknown,
  subject: WorkspaceSubject,
): WorkspaceProblem {
  switch (workspaceErrorCode(error)) {
    case 'runner_unavailable':
      return {
        title: 'No runner connected',
        description: "The session's runner is not connected. Files appear when it reconnects.",
        retry: true,
      };
    case 'workspace_unavailable':
      return {
        title: 'Workspace not ready',
        description: 'The workspace is still being prepared, or the agent is detached from it.',
        retry: true,
      };
    case 'unsupported':
      return {
        title: 'Files are not available',
        description:
          "This session's runner cannot list its files. Sessions started on a newer runner can.",
        retry: false,
      };
    case 'timeout':
      return {
        title: 'The runner did not answer',
        description: 'No answer came within 10 seconds. It may be busy: try again in a moment.',
        retry: true,
      };
    case 'busy':
      return {
        title: 'The runner is busy',
        description: 'Too many requests are waiting for it. Try again in a moment.',
        retry: true,
      };
    case 'not_found':
      return {
        title: subject === 'file' ? 'File not found' : 'Folder not found',
        description: `${subject === 'file' ? 'This file' : 'This folder'} no longer exists. The agent may have moved or deleted it.`,
        retry: true,
      };
    case 'outside_workspace':
      return {
        title: 'Outside the workspace',
        description: 'This is a symbolic link that leads out of the workspace, so it is not shown.',
        retry: false,
      };
    default:
      return {
        title: `Could not load ${SUBJECT_TEXT[subject]}`,
        description: errorMessage(error),
        retry: true,
      };
  }
}
