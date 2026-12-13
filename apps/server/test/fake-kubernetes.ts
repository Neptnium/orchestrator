import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { V1NetworkPolicy, V1PersistentVolumeClaim, V1Pod } from '@kubernetes/client-node';

type Kind = 'pods' | 'persistentvolumeclaims' | 'networkpolicies';
type Resource = V1Pod | V1PersistentVolumeClaim | V1NetworkPolicy;

interface Received {
  method: string | undefined;
  kind: Kind;
  name: string | undefined;
  subresource: string | undefined;
  namespace: string;
  query: URLSearchParams;
}

/** Loopback API for the provider's Pod, PVC and NetworkPolicy calls. */
export async function startFakeKubernetes() {
  const namespaces = new Map<string, Record<Kind, Map<string, Resource>>>();
  const calls: Received[] = [];
  let intercept: ((call: Received, response: ServerResponse) => boolean) | undefined;
  let delayPodDeletion = false;
  const dir = await mkdtemp(join(tmpdir(), 'orch-kube-test-'));
  const server = createServer((request, response) => {
    dispatch(request, response).catch(() => {
      send(response, 500, { message: 'Fake API failure' });
    });
  });

  function store(namespace: string) {
    let resources = namespaces.get(namespace);
    if (resources === undefined) {
      resources = {
        pods: new Map(),
        persistentvolumeclaims: new Map(),
        networkpolicies: new Map(),
      };
      namespaces.set(namespace, resources);
    }
    return resources;
  }

  async function dispatch(request: IncomingMessage, response: ServerResponse) {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const match =
      /^\/(?:api\/v1|apis\/networking.k8s.io\/v1)\/namespaces\/([^/]+)\/(pods|persistentvolumeclaims|networkpolicies)(?:\/([^/]+)(?:\/(resize))?)?$/.exec(
        url.pathname,
      );
    const [, namespace, kind, name, subresource] = match ?? [];
    if (
      namespace === undefined ||
      (kind !== 'pods' && kind !== 'persistentvolumeclaims' && kind !== 'networkpolicies')
    )
      return send(response, 404, {});
    const call: Received = {
      method: request.method,
      kind,
      name,
      subresource,
      namespace,
      query: url.searchParams,
    };
    calls.push(call);
    if (intercept?.(call, response)) return;

    const resources = store(namespace)[kind];
    if (request.method === 'POST' && name === undefined) {
      const body = (await readBody(request)) as Resource;
      const resourceName = body.metadata?.name;
      if (!resourceName) return send(response, 422, {});
      if (resources.has(resourceName)) return send(response, 409, {});
      body.metadata = {
        name: resourceName,
        labels: body.metadata?.labels,
        namespace,
        uid: randomUUID(),
        resourceVersion: '1',
      };
      resources.set(resourceName, body);
      return send(response, 201, body);
    }
    if (request.method === 'GET' && name === undefined && kind === 'pods') {
      // Return all pods so provider-side ownership checks are also exercised.
      const items = [...resources.values()];
      const offset = Number(url.searchParams.get('continue') ?? '0');
      return send(response, 200, {
        metadata: offset + 1 < items.length ? { continue: String(offset + 1) } : {},
        items: items.slice(offset, offset + 1),
      });
    }
    const resource = name === undefined ? undefined : resources.get(name);
    if (name === undefined || resource === undefined) return send(response, 404, {});
    if (request.method === 'GET') return send(response, 200, resource);
    if (request.method === 'DELETE') {
      const body = (await readBody(request)) as {
        preconditions?: { uid?: string };
        gracePeriodSeconds?: number;
      };
      if (!body.preconditions?.uid || body.preconditions.uid !== resource.metadata?.uid) {
        return send(response, 409, {});
      }
      if (kind === 'pods' && body.gracePeriodSeconds === undefined) return send(response, 422, {});
      if (kind === 'pods' && delayPodDeletion) {
        resource.metadata.deletionTimestamp = new Date();
      } else {
        resources.delete(name);
      }
      return send(response, 200, { kind: 'Status', status: 'Success' });
    }
    if (request.method === 'PATCH' && kind === 'pods') {
      const pod = resource as V1Pod;
      if (request.headers['content-type'] !== 'application/json-patch+json') {
        return send(response, 415, {});
      }
      if (subresource === 'resize') {
        const [uid, ...updates] = (await readBody(request)) as {
          op: string;
          path: string;
          value: string;
        }[];
        if (uid?.op !== 'test' || uid.path !== '/metadata/uid' || uid.value !== pod.metadata?.uid) {
          return send(response, 409, {});
        }
        for (const { op, path, value } of updates) {
          const field =
            /^\/spec\/containers\/(\d+)\/resources\/(requests|limits)\/(cpu|memory)$/.exec(path);
          const resources = pod.spec?.containers[Number(field?.[1])]?.resources;
          const values = field?.[2] === 'requests' ? resources?.requests : resources?.limits;
          if (
            op !== 'replace' ||
            values === undefined ||
            field?.[3] === undefined ||
            !(field[3] in values)
          ) {
            return send(response, 422, {});
          }
          values[field[3]] = value;
        }
        return send(response, 200, pod);
      }
      const [uid, version, gate] = (await readBody(request)) as {
        op: string;
        path: string;
        value?: string;
      }[];
      if (
        uid?.op !== 'test' ||
        uid.path !== '/metadata/uid' ||
        uid.value !== pod.metadata?.uid ||
        version?.op !== 'test' ||
        version.path !== '/metadata/resourceVersion' ||
        version.value !== pod.metadata?.resourceVersion
      ) {
        return send(response, 409, {});
      }
      const gates = pod.spec?.schedulingGates;
      const index = Number(gate?.path.split('/').at(-1));
      if (gate?.op !== 'remove' || gates?.[index] === undefined || pod.metadata === undefined) {
        return send(response, 422, {});
      }
      gates.splice(index, 1);
      pod.metadata.resourceVersion = '2';
      return send(response, 200, pod);
    }
    return send(response, 405, {});
  }

  const kubeconfigPath = join(dir, 'config.json');
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('No fake API address');
    await writeFile(
      kubeconfigPath,
      JSON.stringify({
        apiVersion: 'v1',
        kind: 'Config',
        'current-context': 'fake',
        clusters: [
          {
            name: 'fake',
            cluster: {
              server: `http://127.0.0.1:${String(address.port)}`,
              'insecure-skip-tls-verify': true,
            },
          },
        ],
        contexts: [{ name: 'fake', context: { cluster: 'fake', user: 'fake' } }],
        users: [{ name: 'fake', user: {} }],
      }),
    );
  } catch (error) {
    server.close();
    await rm(dir, { recursive: true, force: true });
    throw error;
  }

  return {
    kubeconfigPath,
    calls,
    store,
    intercept(callback: typeof intercept) {
      intercept = callback;
    },
    delayPodDeletion() {
      delayPodDeletion = true;
    },
    close: async () => {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
      await rm(dir, { recursive: true, force: true });
    },
  };
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString()) as unknown;
}

function send(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  return response.end(JSON.stringify(body));
}
