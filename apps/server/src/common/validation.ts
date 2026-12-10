import { BadRequestException } from '@nestjs/common';
import type { z } from 'zod';

/**
 * Validates a request value with a zod schema.
 *
 * @param schema - Schema from `@app/protocol`.
 * @param value - Untrusted input (body, params, query).
 * @returns The parsed value, with defaults and transforms applied.
 * @throws BadRequestException listing the invalid fields.
 */
export function parseInput<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const result = schema.safeParse(value);
  if (!result.success) {
    const message = result.error.issues
      .map((issue) =>
        issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message,
      )
      .join('; ');
    throw new BadRequestException(message);
  }
  return result.data;
}
