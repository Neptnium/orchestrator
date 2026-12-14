// @vitest-environment jsdom
import type { ResourceRequest } from '@app/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { waitFor } from '../../../../test/app';
import { button, cleanup, click, render } from '../../../../test/dom';
import { ResourceRequestCard } from './ResourceRequestCard';

const sessionId = '00000000-0000-4000-8000-000000000001';
const request = {
  id: '00000000-0000-4000-8000-000000000002',
  limits: { cpus: 4, memoryBytes: 4 * 1024 ** 3 },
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

function show(value: ResourceRequest, canAnswer: boolean) {
  const client = new QueryClient();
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
    expect(container.textContent).toContain('4 CPU · 4 GiB memory');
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
  expect(container.textContent).toContain('Waiting for the session owner.');
  expect(container.querySelector('button')).toBeNull();
});

it('shows expiry without an answer action', () => {
  const { container } = show(
    { ...request, state: 'expired', message: 'The approval window expired.' },
    true,
  );
  expect(container.textContent).toContain('Resource request expired');
  expect(container.querySelector('button')).toBeNull();
});
