import type { ReactNode } from 'react';
import { cx } from '../../ui/cx';
import { ENCRYPTION_KEY_DOCS } from './encryption-key';

/**
 * A command or a file name inside the steps.
 *
 * @param props - The text.
 * @returns The code element.
 */
function Code({ children }: { children: ReactNode }) {
  return <code className="mono break-words text-code text-ink">{children}</code>;
}

/** Props of {@link EncryptionKeyHelp}. */
export interface EncryptionKeyHelpProps {
  /** Extra classes. */
  className?: string;
}

/**
 * The steps that give the server its encryption key (`ORCH_ENVIRONMENT_KEY`)
 * with Docker Compose: generate it, put it in the secrets file (not the
 * compose `.env`, which never reaches the server), recreate the server (a
 * restart keeps the old environment), back it up; then where the details
 * are. Shown wherever the web app reports that the key is missing.
 *
 * @param props - Classes.
 * @returns The steps.
 */
export function EncryptionKeyHelp({ className }: EncryptionKeyHelpProps) {
  return (
    <div className={cx('flex flex-col gap-1', className)}>
      <span>To set it with Docker Compose:</span>
      <ol className="m-0 flex list-decimal flex-col gap-0.5 pl-5">
        <li>
          Generate a key: <Code>openssl rand -base64 32</Code>.
        </li>
        <li>
          Add <Code>ORCH_ENVIRONMENT_KEY=</Code> and the key to the secrets file:{' '}
          <Code>.env.secrets</Code> at the repository root, or the file{' '}
          <Code>ORCH_SECRETS_FILE</Code> names. A key in <Code>deploy/compose/.env</Code> never
          reaches the server.
        </li>
        <li>
          Recreate the server:{' '}
          <Code>docker compose -f deploy/compose/docker-compose.yml up -d</Code>. A restart keeps
          the old environment.
        </li>
        <li>Back the key up: what it encrypted cannot be read without it.</li>
      </ol>
      <span>Details: {ENCRYPTION_KEY_DOCS}.</span>
    </div>
  );
}
