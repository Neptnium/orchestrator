// @vitest-environment jsdom
import type { Me, ResourceRequest } from '@app/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { waitFor } from '../../../../test/app';
import { button, cleanup, click, render } from '../../../../test/dom';
import { organizationAccount } from '../../../../test/fixtures/v2/organizations/data';
import {
  deniedResourceRequest,
  legacyResourceRequest,
} from '../../../../test/fixtures/v2/sandbox-resources/data';
import { authKeys } from '../../auth/queries';
import { ResourceRequestCard } from './ResourceRequestCard';

const sessionId = '00000000-0000-4000-8000-000000000001';
const request = {
  id: '00000000-0000-4000-8000-000000000002',
  limits: { cpus: 4, memoryBytes: 4 * 1024 ** 3 },
  tiers: {
    autoApproveMax: { cpus: 2, memoryBytes: 2 * 1024 ** 3 },
    approvalMax: { cpus: 8, memoryBytes: 16 * 1024 ** 3 },
  },
  state: 'pending',
  reason: 'Compile large dependency',
  message: null,
  afterSeq: 12,
  createdAt: '2026-12-13T20:00:00.000Z',
  expiresAt: '2026-12-13T20:05:00.000Z',
} satisfies ResourceRequest;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function show(value: ResourceRequest, canAnswer: boolean, me?: Me) {
  const client = new QueryClient();
  if (me !== undefined) client.setQueryData(authKeys.me, me);
  return render(
    <QueryClientProvider client={client}>
      <ResourceRequestCard sessionId={sessionId} request={value} canAnswer={canAnswer} />
    </QueryClientProvider>,
  );
}

it.each([
  ['Approve', 'approve', 'applying', 'Applying resource limits'],
  ['Deny', 'deny', 'denied', 'Resource request denied'],
] as const)(
  'lets the owner choose %s and shows the returned state',
  async (label, decision, state, result) => {
    const fetch = vi.fn<(path: string, init: RequestInit) => Promise<Response>>(() =>
      Promise.resolve(Response.json({ ...request, state })),
    );
    vi.stubGlobal('fetch', fetch);
    const { container } = show(request, true);
    expect(container.textContent).toContain('4 vCPU · 4 GiB');
    expect(container.textContent).toContain(
      'Granted automatically up to 2 vCPU · 2 GiB; up to 8 vCPU · 16 GiB with approval.',
    );
    expect(container.textContent).toContain(request.reason);
    expect(container.querySelector('time')?.dateTime).toBe(request.expiresAt);
    click(button(label));
    await waitFor(() => container.textContent.includes(result));
    expect(fetch).toHaveBeenCalledWith(
      `/api/sessions/${sessionId}/resource-requests/${request.id}`,
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ decision }) }),
    );
  },
);

it('displays the request to viewers without offering a decision', () => {
  const { container } = show(request, false);
  expect(container.textContent).toContain(
    'Waiting for the session owner or an organization admin.',
  );
  expect(container.querySelector('button')).toBeNull();
});

it.each([
  ['admin', true],
  ['member', false],
] as const)('offers the decision to an organization %s: %s', (role, offered) => {
  const { container } = show(request, false, organizationAccount(role));
  expect(container.querySelector('button') !== null).toBe(offered);
});

it('states the tiers under a denial and omits them for older requests', () => {
  const denied = show(deniedResourceRequest, true);
  expect(denied.container.textContent).toContain('12 vCPU · 24 GiB');
  expect(denied.container.textContent).toContain(
    'exceeds the approval maximum of 8 vCPU · 16 GiB, set by the instance policy.',
  );
  expect(denied.container.textContent).toContain('Granted automatically up to 4 vCPU · 8 GiB');
  cleanup();
  const legacy = show(legacyResourceRequest, true);
  expect(legacy.container.textContent).toContain('6 vCPU · 12 GiB');
  expect(legacy.container.textContent).not.toContain('Granted automatically');
});

it('shows expiry without an answer action', () => {
  const { container } = show(
    { ...request, state: 'expired', message: 'The approval window expired.' },
    true,
  );
  expect(container.textContent).toContain('Resource request expired');
  expect(container.querySelector('button')).toBeNull();
});
