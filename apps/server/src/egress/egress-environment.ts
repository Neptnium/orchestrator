/**
 * Environment that sends a restricted sandbox's traffic through the egress
 * proxy.
 *
 * @remarks
 * Both spellings, since tools disagree on which one they read (curl reads
 * `http_proxy` only in lowercase, many others the uppercase ones).
 * `NO_PROXY` keeps the sandbox's own loopback and the server (the runner's
 * WebSocket and routes) off the proxy: the server checks the runner's
 * direct address, so a runner must never reach it through the proxy.
 * `NODE_USE_ENV_PROXY=1` makes Node's own `fetch` and `http` honour these
 * variables (Node 24), as curl, git, npm and pip already do. None of these
 * values is a secret.
 *
 * @param proxyUrl - The proxy's URL (`ORCH_EGRESS_PROXY_URL`).
 * @param runnerServerUrl - URL runners dial the server at (`ORCH_RUNNER_SERVER_URL`).
 * @returns The variables to add to the sandbox's environment.
 */
export function egressProxyEnvironment(
  proxyUrl: string,
  runnerServerUrl: string,
): Record<string, string> {
  const serverHost = URL.parse(runnerServerUrl)?.hostname.replace(/^\[|\]$/g, '') ?? '';
  const noProxy = ['localhost', '127.0.0.1', '::1', serverHost]
    .filter((host, index, all) => host !== '' && all.indexOf(host) === index)
    .join(',');
  return {
    ORCH_RESTRICTED_EGRESS: '1',
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    https_proxy: proxyUrl,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
    NODE_USE_ENV_PROXY: '1',
  };
}
