import { readFile, readdir, readlink } from 'node:fs/promises';
import { PREVIEW_MAX_PORTS } from '@app/protocol';

const POLL_MS = 2000;

/** Reads the inode and port of each IPv4 listener reachable on 127.0.0.1.
 * @param table - Contents of Linux /proc/net/tcp or /proc/net/tcp6.
 * @param ipv6 - Whether to read IPv6 wildcard and mapped IPv4 listeners.
 * @returns Port and inode for each entry.
 */
export function parseListeners(table: string, ipv6 = false): [number, string][] {
  const local = ipv6
    ? new Set(['00000000000000000000000000000000', '0000000000000000FFFF00000100007F'])
    : new Set(['00000000', '0100007F']);
  const listeners: [number, string][] = [];
  for (const line of table.split('\n')) {
    const [, address, , state, , , , , , inode] = line.trim().split(/\s+/);
    const [host, rawPort] = address?.split(':') ?? [];
    if (
      state !== '0A' ||
      host === undefined ||
      !local.has(host) ||
      rawPort === undefined ||
      !/^[0-9A-F]{4}$/.test(rawPort) ||
      inode === undefined
    )
      continue;
    const port = Number.parseInt(rawPort, 16);
    if (port > 0) listeners.push([port, inode]);
  }
  return listeners;
}

/** Reads the sandbox's network namespace and excludes sockets owned by the runner.
 * @returns Sorted local listeners outside the runner process.
 */
export async function readListeningPorts(): Promise<number[]> {
  const [tcp, tcp6, fds] = await Promise.all([
    readFile('/proc/net/tcp', 'utf8'),
    readFile('/proc/net/tcp6', 'utf8').catch(() => ''),
    readdir('/proc/self/fd'),
  ]);
  const owned = new Set(
    (await Promise.all(fds.map((fd) => readlink(`/proc/self/fd/${fd}`).catch(() => '')))).map(
      (link) => /^socket:\[(\d+)\]$/.exec(link)?.[1],
    ),
  );
  const ports = new Set(
    [...parseListeners(tcp), ...parseListeners(tcp6, true)]
      .filter(([, inode]) => !owned.has(inode))
      .map(([port]) => port),
  );
  return [...ports].sort((a, b) => a - b);
}

/** Sends a fresh snapshot on connection and when a local listener opens or closes. */
export class PortWatcher {
  private timer: NodeJS.Timeout | null = null;
  private generation = 0;
  private reported: number[] | null = null;

  /** Creates an inactive watcher.
   * @param excluded - Ports of runner-managed browsers, or null during Chromium starts.
   * @param publish - Sends the snapshot on the active runner channel.
   * @param read - Reads the local listening table.
   */
  constructor(
    private readonly excluded: () => ReadonlySet<number> | null,
    private readonly publish: (ports: number[]) => boolean,
    private readonly read = readListeningPorts,
  ) {}

  /** Reports the initial snapshot and begins polling on the welcomed connection. */
  start(): void {
    this.stop();
    void this.poll(this.generation);
  }

  /** Stops the poll and invalidates any in-flight read. */
  stop(): void {
    this.generation++;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.reported = null;
  }

  /** Rechecks an advertised port immediately before dialing it.
   * @param port - Candidate loopback port.
   * @returns True if present in the last published and the current snapshot.
   */
  async allows(port: number): Promise<boolean> {
    const current = this.generation;
    if (!this.reported?.includes(port)) return false;
    const ports = await this.snapshot();
    return (
      current === this.generation &&
      ports !== null &&
      ports.includes(port) &&
      this.reported.includes(port)
    );
  }

  private async snapshot(): Promise<number[] | null> {
    const before = this.excluded();
    if (before === null) return null;
    const ports = await this.read().catch(() => []);
    const after = this.excluded();
    if (after === null) return null;
    return ports
      .filter((port) => !before.has(port) && !after.has(port))
      .slice(0, PREVIEW_MAX_PORTS);
  }

  private async poll(generation: number): Promise<void> {
    const ports = await this.snapshot();
    if (generation !== this.generation) return;
    const prior = this.reported;
    if (
      ports !== null &&
      (prior === null ||
        prior.length !== ports.length ||
        prior.some((port, i) => port !== ports[i]))
    ) {
      if (this.publish(ports)) this.reported = ports;
    }
    this.timer = setTimeout(() => {
      void this.poll(generation);
    }, POLL_MS);
    this.timer.unref();
  }
}
