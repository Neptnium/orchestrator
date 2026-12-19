import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  builtInAgentInstructions,
  splitOrganizationContext,
  splitProjectMemory,
  type SessionRole,
} from '@app/protocol';

/**
 * Renders the file shared by both agents.
 * @param role - Session role.
 * @param custom - Organization Markdown captured on first start, then
 *   optionally the organization context block and the project memory
 *   block, each rendered as its own section.
 * @param workerToolAvailable - Whether the sandbox has the worker command.
 * @param agentMerges - The project's "Agent merges" when not `off`.
 * @returns The built-in instructions, any organization rules, context, then project memory.
 */
export function agentInstructionsMarkdown(
  role: SessionRole,
  custom: string,
  workerToolAvailable: boolean,
  agentMerges?: 'ask' | 'auto',
): string {
  const builtIn = builtInAgentInstructions(role, workerToolAvailable, agentMerges);
  const { organization: rest, memory } = splitProjectMemory(custom);
  const { organization, context } = splitOrganizationContext(rest);
  const sections = [builtIn];
  if (organization !== '') sections.push(`## Organization instructions\n\n${organization}`);
  if (context !== '') sections.push(context);
  if (memory !== '') sections.push(memory);
  return `${sections.join('\n\n')}\n`;
}

/**
 * Writes both user-level files in one session's home, outside its checkout.
 * @param home - Private home for the agent process.
 * @param markdown - Complete role-aware Markdown.
 * @param claudeConfig - Existing per-session Claude directory, when it owns the conversation history.
 * @returns Resolves after both instruction files are installed.
 */
export async function writeAgentInstructions(
  home: string,
  markdown: string,
  claudeConfig?: string,
): Promise<void> {
  const claudeHome = join(home, '.claude');
  const codexHome = join(home, '.codex');
  const claudeDir = claudeConfig ?? claudeHome;
  await ensureInstructionsDirectory(home);
  await Promise.all([
    ensureInstructionsDirectory(claudeDir),
    ensureInstructionsDirectory(codexHome),
  ]);
  if (claudeConfig !== undefined) {
    try {
      await symlink(claudeConfig, claudeHome, 'dir');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if ((await readlink(claudeHome)) !== claudeConfig) throw error;
    }
  }
  await Promise.all([
    replaceInstructions(join(claudeDir, 'CLAUDE.md'), markdown),
    replaceInstructions(join(codexHome, 'AGENTS.md'), markdown),
  ]);
}

async function ensureInstructionsDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  if (!(await lstat(path)).isDirectory())
    throw new Error('Agent instructions directory is not a directory');
}

async function replaceInstructions(target: string, markdown: string): Promise<void> {
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, markdown, { flag: 'wx', mode: 0o600 });
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}
