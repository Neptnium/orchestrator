import type { ContextScopeView } from '@app/protocol';

/**
 * A document's scope in words.
 *
 * @param scope - Scope as the caller sees it.
 * @returns "All projects", or the project names and how many are hidden.
 */
export function scopeText(scope: ContextScopeView): string {
  if (scope.kind === 'all') return 'All projects';
  const names = scope.projects.map((project) => project.name);
  if (scope.hiddenCount > 0) {
    names.push(`${String(scope.hiddenCount)} more you cannot see`);
  }
  return names.length === 0 ? 'No project' : names.join(', ');
}

/**
 * A size in KB, one decimal under 10 KB.
 *
 * @param bytes - Size in bytes.
 * @returns "0.4 KB", "12 KB".
 */
export function sizeText(bytes: number): string {
  const kb = bytes / 1024;
  return `${kb < 10 ? kb.toFixed(1) : String(Math.round(kb))} KB`;
}

/**
 * Tags typed as a comma-separated list.
 *
 * @param text - What the person typed.
 * @returns The trimmed, non-empty tags.
 */
export function parseTags(text: string): string[] {
  return text
    .split(',')
    .map((tag) => tag.trim())
    .filter((tag) => tag !== '');
}
