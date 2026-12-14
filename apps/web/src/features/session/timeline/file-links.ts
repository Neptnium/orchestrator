import { createContext } from 'react';
import type { OpenWorkspaceFile } from '../panels/files/use-open-in-files';

/** Opens a file reference from any message in this workspace's timeline. */
export const ChatFileLinks = createContext<OpenWorkspaceFile | null>(null);
