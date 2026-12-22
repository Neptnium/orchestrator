import { AllowedHostRuleTextSchema } from '@app/protocol';

/** Validates one rule: `safeParse` of a rule text schema. */
export interface RuleTextSchema {
  /** Tells whether the text is a rule. */
  safeParse(text: string): { success: boolean };
}

/** A list of host rules as typed: the rules, and the entries that are not one. */
export interface ParsedRules {
  /** Every entry, trimmed, in order. */
  rules: string[];
  /** The entries the schema refuses. */
  invalid: string[];
}

/**
 * Reads host rules typed one per line (commas also separate them).
 *
 * @param text - The field's text.
 * @param schema - What a rule is; the allowed hosts' rules by default.
 * @returns The entries and the invalid ones.
 */
export function parseRulesText(
  text: string,
  schema: RuleTextSchema = AllowedHostRuleTextSchema,
): ParsedRules {
  const rules = text
    .split(/[\n,]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
  return {
    rules,
    invalid: rules.filter((rule) => !schema.safeParse(rule).success),
  };
}

/**
 * Says which entries are not rules, naming the first three.
 *
 * @param invalid - The refused entries.
 * @returns The message, or null when every entry is a rule.
 */
export function invalidRulesMessage(invalid: readonly string[]): string | null {
  if (invalid.length === 0) return null;
  const named = invalid
    .slice(0, 3)
    .map((entry) => `“${entry.slice(0, 80)}”`)
    .join(', ');
  const more = invalid.length > 3 ? ` and ${String(invalid.length - 3)} more` : '';
  return `Not a host rule: ${named}${more}. Write a host name, *.domain or an IP address, with an optional :port.`;
}
