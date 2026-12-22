/** Bytes in one mebibyte. */
export const MIB = 1024 ** 2;

/** Bytes in one gibibyte. */
export const GIB = 1024 ** 3;

const NUMBER = new Intl.NumberFormat('en', { maximumFractionDigits: 2 });

/**
 * Writes a count with its unit, singular for one ("1 day", "30 days").
 * @param count - The count.
 * @param unit - The unit, singular.
 * @returns The text.
 */
function plural(count: number, unit: string): string {
  return `${NUMBER.format(count)} ${unit}${count === 1 ? '' : 's'}`;
}

/**
 * Writes a retention in days; zero or null keeps the data.
 * @param days - Days, or null.
 * @returns "no limit" or "30 days".
 */
export function formatDays(days: number | null): string {
  return days === null || days === 0 ? 'no limit' : plural(days, 'day');
}

/**
 * Writes a retention in hours, in days when it is whole days; zero keeps.
 * @param hours - Hours.
 * @returns "no limit", "7 days" or "36 hours".
 */
export function formatHours(hours: number): string {
  if (hours === 0) return 'no limit';
  return hours % 24 === 0 ? plural(hours / 24, 'day') : plural(hours, 'hour');
}

/**
 * Writes a size in the largest binary unit that keeps it at one or more.
 * @param bytes - Size in bytes.
 * @returns "64 MiB" or "8 GiB".
 */
export function formatSize(bytes: number): string {
  if (bytes >= GIB) return `${NUMBER.format(bytes / GIB)} GiB`;
  if (bytes >= MIB) return `${NUMBER.format(bytes / MIB)} MiB`;
  return `${NUMBER.format(bytes / 1024)} KiB`;
}

/**
 * Writes a value in a field's unit for editing, with at most two decimals.
 * @param value - The value in the setting's own unit (bytes, days, hours).
 * @param scale - How many of the setting's units make one of the field's.
 * @returns The text of the field.
 */
export function toFieldText(value: number, scale: number): string {
  return String(Math.round((value / scale) * 100) / 100);
}

/**
 * Reads a field back into the setting's unit.
 * @param text - What the field holds.
 * @param scale - How many of the setting's units make one of the field's.
 * @returns The value, or null when the text is not a number of zero or more.
 */
export function fromFieldText(text: string, scale: number): number | null {
  if (text.trim() === '') return null;
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0) return null;
  return Math.round(value * scale);
}
