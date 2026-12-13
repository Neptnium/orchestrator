import { Inject, Injectable } from '@nestjs/common';
import { IdSchema, PreviewPortSchema } from '@app/protocol';
import { getDomain } from 'tldts';
import { APP_CONFIG, type AppConfig } from '../config/config.js';

/** Identity encoded in a preview hostname. */
export interface PreviewAddress {
  /** Browser-facing preview origin. */
  origin: string;
  /** Session owning this origin. */
  sessionId: string;
  /** Port the runner can dial. */
  port: number;
}

/** Maps each session and port to a distinct cookie host and browser origin. */
@Injectable()
export class PreviewOrigin {
  private publicPort: number | null;
  private readonly domain: string;

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {
    this.domain = config.preview.host ?? 'localhost';
    this.publicPort = config.preview.publicPort;
  }

  /** Updates the local development origin once its listener has bound.
   * @param port - Actual bound preview listener port.
   */
  listening(port: number): void {
    this.publicPort ??= this.config.preview.host === null ? port : 443;
  }

  /** CSP source the main application can use for its preview frames. */
  get frameSource(): string {
    return `${this.scheme}://*.${this.domain}${this.portSuffix}`;
  }

  /** Finds the origin assigned to a session and port.
   * @param sessionId - Session UUID.
   * @param port - Numeric sandbox port.
   * @returns The preview origin and target.
   */
  address(sessionId: string, port: number): PreviewAddress {
    return {
      origin: `${this.scheme}://p${port}-${sessionId}.${this.domain}${this.portSuffix}`,
      sessionId,
      port,
    };
  }

  /** Parses a canonical preview Host, ignoring all forwarded host headers.
   * @param host - Raw Host header.
   * @returns The target, or null for a different host.
   */
  parse(host: string | undefined): PreviewAddress | null {
    if (host === undefined) return null;
    const match = /^p([1-9]\d{0,4})-([a-f0-9-]{36})\./.exec(host.toLowerCase());
    const sessionId = match?.[2];
    const port = Number(match?.[1]);
    if (
      sessionId === undefined ||
      !IdSchema.safeParse(sessionId).success ||
      !PreviewPortSchema.safeParse(port).success
    )
      return null;
    const address = this.address(sessionId, port);
    return new URL(address.origin).host === host.toLowerCase() ? address : null;
  }

  /** Checks whether the app can safely embed a preview on a separate cookie site.
   * @param appOrigin - Direct or configured app origin.
   * @param address - Preview target and origin.
   * @returns Whether granting access would preserve origin isolation.
   */
  permits(appOrigin: string, address: PreviewAddress): boolean {
    const app = new URL(appOrigin);
    if (this.config.preview.host === null) {
      return ['localhost', '127.0.0.1', '[::1]'].includes(app.hostname);
    }
    const preview = new URL(address.origin);
    const site = (host: string): string => getDomain(host, { allowPrivateDomains: true }) ?? host;
    return (
      app.protocol === 'https:' &&
      site(app.hostname) !== site(preview.hostname) &&
      // A suffix that is itself a public suffix would not be an installer's domain.
      getDomain(this.domain, { allowPrivateDomains: true }) !== null
    );
  }

  private get scheme(): 'http' | 'https' {
    return this.config.preview.host === null ? 'http' : 'https';
  }

  private get portSuffix(): string {
    const defaultPort = this.scheme === 'https' ? 443 : 80;
    return this.publicPort === null || this.publicPort === defaultPort ? '' : `:${this.publicPort}`;
  }
}
