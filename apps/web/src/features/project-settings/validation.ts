/*
 * Validation messages of the settings forms, from the protocol's schemas:
 * the schema decides what is valid (no rule is written again here), and
 * this turns its first issue into a sentence. Custom messages of the
 * protocol ("Lowercase letters, digits and inner "-" only") are kept as
 * written; length and range issues get a readable form.
 */

/** The fields of a schema issue the messages use (a zod issue). */
export interface SchemaIssue {
  /** Issue code (`too_small`, `too_big`, `invalid_format`, `custom`...). */
  code: string;
  /** The schema's message. */
  message: string;
  /** Where the issue is, from the parsed value. */
  path: readonly PropertyKey[];
  /** What was measured (`string`, `number`, `array`) for size issues. */
  origin?: string;
  /** Smallest allowed size, for `too_small`. */
  minimum?: number | bigint;
  /** Largest allowed size, for `too_big`. */
  maximum?: number | bigint;
}

/** Result of a schema's `safeParse`. */
export type SchemaCheck<T> =
  { success: true; data: T } | { success: false; error: { issues: readonly SchemaIssue[] } };

/** A schema that can check a value (a protocol zod schema). */
export interface CheckingSchema<T> {
  /** Parses without throwing. */
  safeParse(value: unknown): SchemaCheck<T>;
}

/** Number formatter for limits ("4,000"). */
const COUNT = new Intl.NumberFormat('en');

/**
 * Turns a schema issue into a message for the field it concerns.
 *
 * @param issue - The issue.
 * @param noun - What the field holds ("a name", "a command"), for "Enter …".
 * @returns The message.
 */
export function issueMessage(issue: SchemaIssue, noun: string): string {
  const limit = Number(issue.code === 'too_big' ? issue.maximum : issue.minimum);
  if (issue.code === 'too_small') {
    if (issue.origin === 'string')
      return limit <= 1 ? `Enter ${noun}` : `At least ${COUNT.format(limit)} characters`;
    return `At least ${COUNT.format(limit)}`;
  }
  if (issue.code === 'too_big') {
    if (issue.origin === 'string') return `At most ${COUNT.format(limit)} characters`;
    return `At most ${COUNT.format(limit)}`;
  }
  return issue.message;
}

/**
 * Checks a value with a protocol schema.
 *
 * @param schema - The schema.
 * @param value - The value typed.
 * @param noun - What the field holds, for "Enter …".
 * @returns The message of the first issue, or null when the value is valid.
 */
export function schemaError<T>(
  schema: CheckingSchema<T>,
  value: unknown,
  noun: string,
): string | null {
  const result = schema.safeParse(value);
  if (result.success) return null;
  const [issue] = result.error.issues;
  return issue === undefined ? 'Invalid value' : issueMessage(issue, noun);
}

/**
 * Formats a count with thousands separators ("4,000").
 *
 * @param value - The count.
 * @returns The text.
 */
export function formatCount(value: number): string {
  return COUNT.format(value);
}
