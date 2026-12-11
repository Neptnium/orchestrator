/** A class name part: falsy parts are dropped. */
export type ClassPart = string | false | null | undefined;

/**
 * Joins class names, skipping empty and falsy parts.
 *
 * @param parts - Class names or falsy values (from `cond && 'class'`).
 * @returns The class string.
 */
export function cx(...parts: ClassPart[]): string {
  return parts.filter((part): part is string => typeof part === 'string' && part !== '').join(' ');
}
