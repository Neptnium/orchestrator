/**
 * Pinned image of the Docker socket proxy the server talks to.
 *
 * @remarks
 * Pinned to an exact version (owner requirement): the allowlist below was
 * verified against this version's matching rules (patterns anchored with `^`
 * and `$`, matched against the URL path without the query string, API version
 * prefix included as sent by the client). See docs/docker.md.
 */
export const SOCKET_PROXY_IMAGE = 'wollomatic/socket-proxy:1.14.0';

/**
 * Optional Docker API version prefix (`/v1.47`) accepted in front of every
 * allowed path. dockerode sends unversioned paths unless `version` is set;
 * accepting both keeps the allowlist valid if the provider pins a version.
 */
const V = '(/v1\\.[0-9]+)?';

/**
 * Path segment of a sandbox container name: `orch-sbx-` plus a UUID.
 *
 * @remarks
 * The character class has neither `/` nor `.`, so a matched name cannot be
 * followed by a sub-resource such as `/exec` or `/attach`, nor contain `..`.
 */
const SBX = 'orch-sbx-[0-9a-fA-F-]{36}';

/**
 * Path segment of an agent account's credential volume: `orch-home-` plus
 * the account's UUID (docs/protocol.md, "Agent accounts"). Same character
 * class as {@link SBX}: nothing can follow it.
 */
const HOME = 'orch-home-[0-9a-fA-F-]{36}';

/**
 * Request allowlist of the socket proxy, one flag per allowed method + path.
 *
 * @remarks
 * Exactly the endpoints `DockerSandboxProvider` calls, plus `/_ping` and
 * `/version` for health checks. Everything else is refused by the proxy
 * (HTTP 405 for a method without any rule, 403 for a path without a match), in
 * particular container exec (`/containers/…/exec`, `/exec/…`), attach, logs,
 * archive reads or writes (file copy), networks and events. Each line
 * is a separate argument (repeated flags are supported since 1.12).
 * docs/docker.md explains each rule; a unit test keeps the two in sync.
 */
export const SOCKET_PROXY_ALLOW_FLAGS: readonly string[] = [
  `-allowGET=${V}/(_ping|version)`,
  `-allowGET=${V}/info`,
  `-allowHEAD=${V}/_ping`,
  `-allowHEAD=${V}/containers/${SBX}/archive`,
  `-allowGET=${V}/images/[a-zA-Z0-9][a-zA-Z0-9_.:@-]*(/[a-zA-Z0-9][a-zA-Z0-9_.:@-]*)*/json`,
  `-allowPOST=${V}/(images/create|build)`,
  `-allowGET=${V}/containers/json`,
  `-allowGET=${V}/containers/${SBX}/json`,
  `-allowPOST=${V}/containers/create`,
  `-allowPOST=${V}/containers/${SBX}/(start|stop|update)`,
  `-allowDELETE=${V}/containers/${SBX}`,
  `-allowGET=${V}/volumes/${SBX}-data`,
  `-allowPOST=${V}/volumes/create`,
  `-allowDELETE=${V}/volumes/${SBX}-data`,
  `-allowGET=${V}/volumes/${HOME}`,
  `-allowDELETE=${V}/volumes/${HOME}`,
  // Read-only inspect of one named network (no `/`, so no sub-resource): the
  // provider checks the restricted network before creating a sandbox on it.
  `-allowGET=${V}/networks/[0-9A-Za-z][0-9A-Za-z_.-]*`,
];

/**
 * Host directory that bind mounts are restricted to.
 *
 * @remarks
 * The provider never uses bind mounts, so the proxy's create-body check
 * (`-allowbindmountfrom`) is pointed at a directory that does not exist: every
 * container or volume create that asks for a host bind mount is refused. This
 * does not stop privileged mode, host namespaces, capabilities or devices; see
 * docs/docker.md, "Remaining risk".
 */
export const SOCKET_PROXY_BIND_MOUNT_DIR = '/nonexistent/orch-bind-mounts-denied';

/**
 * Every flag of the socket proxy except `-allowfrom`, which depends on the
 * deployment (the server's hostname in compose, any address in tests).
 *
 * @remarks
 * `-listenip=0.0.0.0` because the proxy runs in its own container and is
 * reached over a Docker network; who may connect is restricted by
 * `-allowfrom` and by keeping the proxy on an internal network without
 * published ports.
 */
export const SOCKET_PROXY_BASE_FLAGS: readonly string[] = [
  '-loglevel=INFO',
  '-listenip=0.0.0.0',
  '-proxyport=2375',
  '-shutdowngracetime=5',
  '-watchdoginterval=300',
  '-stoponwatchdog',
  '-allowhealthcheck',
  `-allowbindmountfrom=${SOCKET_PROXY_BIND_MOUNT_DIR}`,
  ...SOCKET_PROXY_ALLOW_FLAGS,
];
