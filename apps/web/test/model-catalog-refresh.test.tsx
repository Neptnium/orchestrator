// @vitest-environment jsdom
import { AgentCatalogRefreshSchema, DriverInfoSchema } from '@app/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModelRefreshButton } from '../src/features/agent-accounts/ModelRefreshButton';
import { agentChoices } from '../src/features/session/composer/catalog';
import { ModelPicker } from '../src/features/session/composer/ModelPicker';
import { typeInto } from './app';
import { button, cleanup, click, press, render } from './dom';
import { fixtureId } from './fixtures/v2/shared/ids';

const accountId = fixtureId(95, 1);
const drivers = DriverInfoSchema.array().parse([
  {
    id: 'claude-code',
    available: true,
    reason: null,
    models: [
      { id: 'default', label: 'Default', isDefault: true, featured: true },
      { id: 'older', label: 'Older model', featured: false },
      { id: 'newer', label: 'Newer model', featured: true },
      { id: 'established', label: 'Established model', featured: true },
    ],
    newModelExpirations: {
      newer: '2099-01-03T00:00:00.000Z',
      established: '2000-01-03T00:00:00.000Z',
    },
    modelRefreshTargets: [{ accountId, label: 'Test account', organizationId: null }],
  },
]);

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('model catalog refresh', () => {
  it('updates the account timestamp after polling the refresh and shows errors inline', async () => {
    // The label's clock is rounded down to the minute (`useNow(60_000)`), and
    // the polled `fetchedAt` is the current time: on the wall clock, a run in
    // the last half-second of a minute read "in 1 minute". `Date` is frozen
    // ten seconds into a minute; the timers stay real for the polling.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-06-01T10:00:10.000Z'));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const fetchedAt = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
    const refresh = AgentCatalogRefreshSchema.parse({
      state: 'refreshing',
      fetchedAt,
      error: null,
    });
    let refused = false;
    const fetch = vi.fn((_path: string, init?: RequestInit) => {
      if (init?.method === 'POST' && refused)
        return Promise.resolve(
          Response.json(
            {
              message: 'Sign in again to refresh this account’s models.',
            },
            { status: 409 },
          ),
        );
      return Promise.resolve(
        Response.json(
          init?.method === 'POST'
            ? refresh
            : {
                state: 'idle',
                fetchedAt: new Date().toISOString(),
                error: null,
              },
        ),
      );
    });
    vi.stubGlobal('fetch', fetch);
    const { container } = render(
      <QueryClientProvider client={client}>
        <ModelRefreshButton accountId={accountId} label="Test account" fetchedAt={fetchedAt} />
      </QueryClientProvider>,
    );
    expect(container.textContent).toMatch(/Updated [23] hours ago/);
    const action = button('Refresh models for Test account');
    click(action);
    await vi.waitFor(() => {
      expect(container.textContent).toContain('Updated just now');
      expect(action.getAttribute('aria-busy')).toBe('false');
    });
    expect(fetch.mock.calls.map(([, request]) => request?.method)).toEqual(['POST', 'GET']);
    refused = true;
    click(action);
    await vi.waitFor(() => {
      expect(container.querySelector('[role=alert]')?.textContent).toContain('Sign in again');
    });
  });

  it('shows a provider failure after the picker refresh starts', async () => {
    const client = new QueryClient();
    vi.stubGlobal(
      'fetch',
      vi.fn((_path: string, init?: RequestInit) =>
        Promise.resolve(
          Response.json(
            init?.method === 'POST'
              ? { state: 'refreshing', fetchedAt: null, error: null }
              : {
                  state: 'failed',
                  fetchedAt: null,
                  error: 'The model provider could not be reached.',
                },
          ),
        ),
      ),
    );
    render(
      <QueryClientProvider client={client}>
        <ModelPicker
          agents={agentChoices({ catalog: { drivers, failed: false } })}
          value={{ driver: 'claude-code', model: null, effort: null }}
          onChange={vi.fn()}
          defaultOpen
        />
      </QueryClientProvider>,
    );
    const refresh = button('Refresh models for Test account');
    click(refresh);
    await vi.waitFor(() => {
      expect(document.querySelector('[role=alert]')?.textContent).toBe(
        'The model provider could not be reached.',
      );
      expect(refresh.getAttribute('aria-busy')).toBe('false');
    });
  });

  it('disables refresh for a shared sign-in and explains the reason', () => {
    const client = new QueryClient();
    const reason = 'Only the account owner or an organization admin can refresh this sign-in.';
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    render(
      <QueryClientProvider client={client}>
        <ModelRefreshButton
          accountId={accountId}
          label="Shared sign-in"
          iconOnly
          disabledReason={reason}
        />
      </QueryClientProvider>,
    );
    const refresh = button('Refresh models for Shared sign-in');
    expect(refresh.getAttribute('aria-disabled')).toBe('true');
    expect(refresh.getAttribute('aria-description')).toBe(reason);
    click(refresh);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('discloses secondary models, remembers the setting, and searches the collapsed group', () => {
    const onChange = vi.fn();
    const client = new QueryClient();
    const picker = () => (
      <QueryClientProvider client={client}>
        <ModelPicker
          agents={agentChoices({ catalog: { drivers, failed: false } })}
          value={{ driver: 'claude-code', model: null, effort: null }}
          onChange={onChange}
          defaultOpen
        />
      </QueryClientProvider>
    );
    render(picker());
    const option = (id: string) =>
      Array.from(document.querySelectorAll('[role=option]')).find((el) =>
        el.textContent.includes(id),
      );
    expect(button('Refresh models for Test account')).toBeInstanceOf(HTMLButtonElement);
    expect(option('Older model')).toBeUndefined();
    expect(option('Newer model')?.textContent).toBe('Newer modelNew');
    expect(option('Established model')?.textContent).toBe('Established model');
    const more = button('More models');
    expect(more.getAttribute('aria-expanded')).toBe('false');
    click(more);
    expect(option('Older model')).toBeDefined();
    cleanup();
    render(picker());
    expect(button('More models').getAttribute('aria-expanded')).toBe('true');
    click(button('More models'));
    const search = document.querySelector<HTMLInputElement>('[role=combobox]');
    if (search === null) throw new Error('Missing model search');
    typeInto(search, 'older');
    expect(option('Older model')).toBeDefined();
    press(search, 'ArrowDown');
    press(search, 'Enter');
    expect(onChange).toHaveBeenCalledWith({ driver: 'claude-code', model: 'older', effort: null });
  });
});
