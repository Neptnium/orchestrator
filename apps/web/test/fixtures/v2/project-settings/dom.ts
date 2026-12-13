import { click } from '../../../dom';

/*
 * DOM helpers of the settings modal's component tests.
 */

/**
 * The settings dialog.
 *
 * @returns The dialog, or null when closed.
 */
export function settingsDialog(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[role="dialog"][aria-label="Project settings"]');
}

/**
 * The title of the shown tab.
 *
 * @returns Its text, or "" when the dialog is closed.
 */
export function settingsTitle(): string {
  return settingsDialog()?.querySelector('h2')?.textContent ?? '';
}

/**
 * Finds a button of the dialog (or of an overlay above it) by its accessible name.
 *
 * @param name - `aria-label`, else the text.
 * @returns The button.
 * @throws When there is none.
 */
export function buttonNamed(name: string): HTMLButtonElement {
  const found = Array.from(document.querySelectorAll('button')).find(
    (candidate) => (candidate.getAttribute('aria-label') ?? candidate.textContent.trim()) === name,
  );
  if (found === undefined) throw new Error(`No button named "${name}"`);
  return found;
}

/**
 * Finds a button whose accessible name starts with a prefix (dropdown
 * triggers name their value: "Worker model: Opus 5.5").
 *
 * @param prefix - Start of the name.
 * @returns The button.
 * @throws When there is none.
 */
export function buttonStarting(prefix: string): HTMLButtonElement {
  const found = Array.from(document.querySelectorAll('button')).find((candidate) =>
    (candidate.getAttribute('aria-label') ?? '').startsWith(prefix),
  );
  if (found === undefined) throw new Error(`No button starting with "${prefix}"`);
  return found;
}

/**
 * Opens a dropdown and chooses an entry.
 *
 * @param trigger - Start of the trigger's name ("Worker model").
 * @param label - The entry's label.
 * @throws When the entry is missing.
 */
export function choose(trigger: string, label: string): void {
  click(buttonStarting(`${trigger}:`));
  const item = Array.from(
    document.querySelectorAll<HTMLElement>(
      `[role="menu"][aria-label="${trigger}"] [role^="menuitem"]`,
    ),
  ).find((candidate) => candidate.querySelector('.text-ui')?.textContent === label);
  if (item === undefined) throw new Error(`No entry "${label}" in ${trigger}`);
  click(item);
}

/**
 * The entries of an open menu.
 *
 * @param label - The menu's accessible name.
 * @returns Each entry's label and whether it is disabled.
 */
export function menuEntries(
  label: string,
): { label: string; disabled: boolean; description: string }[] {
  return Array.from(
    document.querySelectorAll<HTMLElement>(
      `[role="menu"][aria-label="${label}"] [role^="menuitem"]`,
    ),
  ).map((item) => ({
    label: item.querySelector('.text-ui')?.textContent ?? '',
    disabled: item.getAttribute('aria-disabled') === 'true',
    description: item.querySelector('.text-meta')?.textContent ?? '',
  }));
}

/**
 * What the encryption key steps (`EncryptionKeyHelp`) must say: to put back
 * the former key on an installation that stored data, how to make one for a
 * first setup, where it goes with Docker Compose, that the server must be
 * recreated, to back it up, and where the details are.
 */
const KEY_STEPS = [
  'To set it with Docker Compose:',
  'Use the key this server had before if it ever stored values or connections: a new key cannot read them.',
  'For a first setup, generate one: openssl rand -base64 32.',
  'Add ORCH_ENVIRONMENT_KEY= and the key to the secrets file: .env.secrets at the repository root, or the file ORCH_SECRETS_FILE names.',
  'A key in deploy/compose/.env never reaches the server.',
  'Recreate the server: docker compose -f deploy/compose/docker-compose.yml up -d.',
  'A restart keeps the old environment.',
  'Back the key up: what it encrypted cannot be read without it.',
  'Details: README.md, “Encryption key”.',
] as const;

/**
 * Lists the parts of the encryption key steps a part of the page lacks.
 *
 * @param root - Where the steps should be.
 * @returns The missing parts; empty when the steps are all there.
 */
export function missingKeySteps(root: ParentNode): string[] {
  const text = (root.textContent ?? '').replace(/\s+/g, ' ');
  return KEY_STEPS.filter((part) => !text.includes(part));
}
