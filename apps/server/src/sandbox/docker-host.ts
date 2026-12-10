import type Docker from 'dockerode';

/**
 * Turns a Docker endpoint URL into dockerode connection options.
 *
 * @remarks
 * The server reaches Docker only through the socket proxy over plain HTTP
 * (`tcp://socket-proxy:2375`, on an internal Docker network); tests may also
 * talk to a local socket (`unix:///var/run/docker.sock`). The value is parsed
 * explicitly instead of letting dockerode read `DOCKER_HOST`, so the endpoint
 * is always the configured one and TLS or SSH transports are never selected
 * by accident (dockerode switches to HTTPS when the port is 2376).
 *
 * @param dockerHost - `tcp://host:port` or `unix:///absolute/path`.
 * @returns Options for the dockerode constructor.
 * @throws Error when the URL is malformed, uses another scheme, or lacks a
 * host, port or socket path.
 */
export function parseDockerHost(dockerHost: string): Docker.DockerOptions {
  const url = URL.parse(dockerHost);
  if (url === null) {
    throw new Error(`Invalid Docker host URL: ${dockerHost}`);
  }
  if (url.protocol === 'unix:') {
    if (url.host !== '' || !url.pathname.startsWith('/') || url.pathname === '/') {
      throw new Error(`Invalid Docker unix socket URL (expected unix:///path): ${dockerHost}`);
    }
    return { socketPath: decodeURIComponent(url.pathname) };
  }
  if (url.protocol === 'tcp:') {
    if (url.hostname === '' || url.port === '') {
      throw new Error(`Invalid Docker TCP URL (expected tcp://host:port): ${dockerHost}`);
    }
    if (
      url.username !== '' ||
      url.password !== '' ||
      (url.pathname !== '' && url.pathname !== '/')
    ) {
      // The URL is not echoed: it may contain a password.
      throw new Error('Docker TCP URL must not contain credentials or a path');
    }
    // IPv6 literals come back bracketed from URL; Node's http wants them bare.
    const host = url.hostname.replace(/^\[(.*)\]$/, '$1');
    return { protocol: 'http', host, port: Number(url.port) };
  }
  throw new Error(`Unsupported Docker host scheme ${url.protocol} (use tcp:// or unix://)`);
}
