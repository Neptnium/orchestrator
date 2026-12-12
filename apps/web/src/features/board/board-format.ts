import { formatAge } from '../../lib/format';

/**
 * Formats a card's last activity the way V2Board.html does ("just now",
 * "4m ago", "1h ago").
 *
 * @param iso - ISO 8601 timestamp.
 * @param now - Current time in milliseconds.
 * @returns The phrase, or "" for an invalid date.
 */
export function formatCardAge(iso: string, now: number): string {
  const age = formatAge(iso, now);
  if (age === '') return '';
  return age === 'now' ? 'just now' : `${age} ago`;
}

/**
 * Shortens a worker branch for its card: `ao/elf-run/root` shows as
 * `elf-run`, as the mockups and SPEC's sample table write it. Other branches
 * are shown whole.
 *
 * @param branch - The branch.
 * @param prefix - The project's branch prefix (`ao`), or null when unknown.
 * @returns The short name, or the branch itself.
 */
export function shortBranchName(branch: string, prefix: string | null): string {
  if (prefix === null) return branch;
  const head = `${prefix}/`;
  const tail = '/root';
  if (!branch.startsWith(head) || !branch.endsWith(tail)) return branch;
  const slug = branch.slice(head.length, branch.length - tail.length);
  return slug === '' || slug.includes('/') ? branch : slug;
}
