import type { ProjectSnapshot, SessionEvent } from '@app/protocol';
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router';
import { act } from 'react';
import { vi } from 'vitest';
import { shellExtensions } from '../src/app/registry';
import { createAppQueryClient, createAppRouter, type AppRouter } from '../src/router';
import { ShellExtensionsContext, type ShellExtensions } from '../src/shell/extensions';
import { render } from './dom';
import {
  eventStreams,
  mockApiResponse,
  projectStreams,
  sessionStreams,
  updateMockScenario,
  type MockApiOptions,
  type MockRequest,
  type MockResponse,
  type SessionStreamFixture,
} from './fixtures/v2';
import type { StreamFrame } from './fixtures/v2/contracts';

/*
 * Renders the whole app (real routes, shell and features) in jsdom against
 * the V2 fixtures' mock API: `fetch` is answered by `mockApiResponse`, and
 * `EventSource` by a stand-in that replays the fixture streams (session
 * streams, and the project streams' snapshots) and lets a test push live
 * frames.
 */

/** A request the app sent. */
export interface RecordedRequest {
  /** HTTP method. */
  method: string;
  /** URL path. */
  path: string;
  /** Decoded JSON body, if any. */
  body: unknown;
}

/** A stand-in `EventSource` opened by the app. */
export interface FakeStream {
  /** URL the app opened. */
  url: string;
  /** Sends a `session-event` frame. */
  emit: (event: SessionEvent) => void;
  /** Sends a frame of any event name (project stream frames: `session`, `project`...). */
  send: (event: string, data: unknown) => void;
  /** The browser gives up on the stream (a non-200 answer): closed, then an `error` event. */
  fail: () => void;
  /** Simulates a dropped connection that the browser will reconnect automatically. */
  disconnect: () => void;
  /** Whether the app closed it. */
  closed: () => boolean;
}

/** Options of {@link renderApp}. */
export interface RenderAppOptions {
  /** Path to open. */
  route: string;
  /** Whether the user starts logged in; true by default. */
  authenticated?: boolean;
  /** Initial state for feature-specific mock routes. */
  mock?: Partial<MockApiOptions>;
  /** Phone layout: a 390px wide window, unless `width` says otherwise. */
  mobile?: boolean;
  /** Window width the `matchMedia` stub answers width queries with; 1440 by default. */
  width?: number;
  /** Shell extensions; the app's registry by default. */
  extensions?: ShellExtensions;
  /**
   * Answers some requests before the mock API does (return undefined to fall
   * through); a promise holds the request until it settles.
   */
  respond?: (request: MockRequest) => MockResponse | undefined | Promise<MockResponse | undefined>;
  /** Streams replayed by `EventSource`, by session id; the fixtures' by default. */
  streams?: Record<string, SessionStreamFixture>;
  /** Project stream snapshots, by scope (project id or `none`); the fixtures' by default. */
  projectStreams?: Record<string, ProjectSnapshot>;
}

/** What {@link renderApp} returns. */
export interface RenderedApp {
  /** The app's router (current location in `router.state.location`). */
  router: AppRouter;
  /** Every API request sent, in order. */
  requests: RecordedRequest[];
  /** Every session stream (`/api/sessions/:id/stream`) opened, in order. */
  streams: FakeStream[];
  /** Every project stream (`/api/projects/:scope/stream`) opened, in order. */
  projectStreams: FakeStream[];
  /** Additional feature streams, keyed by pathname. */
  eventStreams: Record<string, FakeStream>;
  /** Changes the window width the `matchMedia` stub answers with, and notifies its listeners. */
  resize: (width: number) => void;
}

/**
 * Replaces `EventSource` with a stand-in replaying `fixtures`.
 *
 * @param fixtures - Status and events per session id.
 * @param snapshots - First frame of each project stream, by scope.
 * @param opened - Receives each opened session stream.
 * @param openedProjects - Receives each opened project stream.
 * @param events - Named feature streams and the corresponding opened streams.
 */
function installEventSource(
  fixtures: Record<string, SessionStreamFixture>,
  snapshots: Record<string, ProjectSnapshot>,
  opened: FakeStream[],
  openedProjects: FakeStream[],
  events: { fixtures: Record<string, readonly StreamFrame[]>; opened: Record<string, FakeStream> },
): void {
  class FakeEventSource extends EventTarget {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSED = 2;
    readyState = FakeEventSource.CONNECTING;
    readonly url: string;

    constructor(url: string) {
      super();
      this.url = url;
      const parsed = new URL(url, 'http://localhost');
      const id = /^\/api\/sessions\/([^/]+)\/stream$/.exec(parsed.pathname)?.[1];
      const fixture = id === undefined ? undefined : fixtures[decodeURIComponent(id)];
      const scope = /^\/api\/projects\/([^/]+)\/stream$/.exec(parsed.pathname)?.[1];
      const snapshot = scope === undefined ? undefined : snapshots[decodeURIComponent(scope)];
      const frames = events.fixtures[parsed.pathname];
      const after = Number(parsed.searchParams.get('after') ?? '0');
      const recorded: FakeStream = {
        url,
        emit: (event) => {
          this.dispatchEvent(
            new MessageEvent('session-event', {
              data: JSON.stringify(event),
              lastEventId: String(event.seq),
            }),
          );
        },
        send: (event, data) => {
          this.dispatchEvent(new MessageEvent(event, { data: JSON.stringify(data) }));
        },
        fail: () => {
          this.readyState = FakeEventSource.CLOSED;
          this.dispatchEvent(new Event('error'));
        },
        disconnect: () => {
          this.readyState = FakeEventSource.CONNECTING;
          this.dispatchEvent(new Event('error'));
        },
        closed: () => this.readyState === FakeEventSource.CLOSED,
      };
      if (frames !== undefined) events.opened[parsed.pathname] = recorded;
      else (scope === undefined ? opened : openedProjects).push(recorded);
      setTimeout(() => {
        if (this.readyState === FakeEventSource.CLOSED) return;
        if (frames !== undefined) {
          this.readyState = FakeEventSource.OPEN;
          this.dispatchEvent(new Event('open'));
          for (const { event, data } of frames) recorded.send(event, data);
          return;
        }
        if (scope !== undefined) {
          if (snapshot === undefined) {
            this.readyState = FakeEventSource.CLOSED;
            this.dispatchEvent(new Event('error'));
            return;
          }
          this.readyState = FakeEventSource.OPEN;
          this.dispatchEvent(new Event('open'));
          this.dispatchEvent(new MessageEvent('snapshot', { data: JSON.stringify(snapshot) }));
          return;
        }
        if (fixture === undefined) {
          this.readyState = FakeEventSource.CLOSED;
          this.dispatchEvent(new Event('error'));
          return;
        }
        this.readyState = FakeEventSource.OPEN;
        this.dispatchEvent(new Event('open'));
        this.dispatchEvent(new MessageEvent('status', { data: JSON.stringify(fixture.status) }));
        for (const event of fixture.events) {
          if (event.seq <= after) continue;
          this.dispatchEvent(
            new MessageEvent('session-event', {
              data: JSON.stringify(event),
              lastEventId: String(event.seq),
            }),
          );
        }
      }, 0);
    }

    close(): void {
      this.readyState = FakeEventSource.CLOSED;
    }
  }
  vi.stubGlobal('EventSource', FakeEventSource);
}

/**
 * Answers a media query for a window width: `(max-width: Npx)` and
 * `(min-width: Npx)`; anything else (pointer, colour scheme) does not match.
 *
 * @param query - Media query.
 * @param width - Window width in pixels.
 * @returns Whether it matches.
 */
function matchesWidth(query: string, width: number): boolean {
  const max = /\(max-width:\s*(\d+)px\)/.exec(query);
  if (max !== null) return width <= Number(max[1]);
  const min = /\(min-width:\s*(\d+)px\)/.exec(query);
  if (min !== null) return width >= Number(min[1]);
  return false;
}

/**
 * Renders the app at a route and waits for the first page to settle.
 *
 * @param options - Route, login state, layout and overrides.
 * @returns The router, the recorded requests and the opened streams.
 */
export async function renderApp(options: RenderAppOptions): Promise<RenderedApp> {
  const requests: RecordedRequest[] = [];
  const streams: FakeStream[] = [];
  const openedProjects: FakeStream[] = [];
  const openedEvents: Record<string, FakeStream> = {};
  let scenario: MockApiOptions = {
    ...options.mock,
    authenticated: options.authenticated ?? options.mock?.authenticated ?? true,
  };

  vi.stubGlobal(
    'fetch',
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
        'http://localhost',
      );
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
      requests.push({ method, path: url.pathname, body });
      const request: MockRequest = {
        method,
        pathname: url.pathname,
        origin: url.origin,
        searchParams: url.searchParams,
        body,
      };
      const answer = (await options.respond?.(request)) ?? mockApiResponse(request, scenario);
      scenario = updateMockScenario(request, answer, scenario);
      const empty = answer.status === 204 || answer.body === '';
      return new Response(empty ? null : answer.body, {
        status: answer.status,
        headers: { 'Content-Type': answer.contentType },
      });
    },
  );
  let width = options.width ?? (options.mobile === true ? 390 : 1440);
  const mediaListeners = new Set<() => void>();
  vi.stubGlobal('matchMedia', (query: string) => ({
    media: query,
    get matches() {
      return matchesWidth(query, width);
    },
    addEventListener: (_type: string, listener: () => void) => {
      mediaListeners.add(listener);
    },
    removeEventListener: (_type: string, listener: () => void) => {
      mediaListeners.delete(listener);
    },
  }));
  const resize = (next: number): void => {
    width = next;
    act(() => {
      for (const listener of mediaListeners) listener();
    });
  };
  installEventSource(
    options.streams ?? sessionStreams(),
    options.projectStreams ?? projectStreams(scenario),
    streams,
    openedProjects,
    { fixtures: eventStreams(scenario), opened: openedEvents },
  );
  // jsdom has no layout: the router's scroll reset would only log "not implemented".
  vi.stubGlobal('scrollTo', () => undefined);

  const queryClient = createAppQueryClient(() => router, false);
  const router: AppRouter = createAppRouter(queryClient, {
    history: createMemoryHistory({ initialEntries: [options.route] }),
    scrollRestoration: false,
  });
  render(
    <QueryClientProvider client={queryClient}>
      <ShellExtensionsContext value={{ ...shellExtensions, ...options.extensions }}>
        <RouterProvider router={router} />
      </ShellExtensionsContext>
    </QueryClientProvider>,
  );
  await waitFor(() => router.state.status === 'idle' && !router.state.isLoading);
  await settle();
  return {
    router,
    requests,
    streams,
    projectStreams: openedProjects,
    eventStreams: openedEvents,
    resize,
  };
}

/** Lets pending timers, fetches and renders run. */
export async function settle(): Promise<void> {
  for (let round = 0; round < 3; round += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
  }
}

/**
 * Waits until a check passes (returns a truthy value without throwing).
 *
 * @param check - The check.
 * @param timeout - Give up after this many milliseconds; 3000 by default.
 * @returns The check's value.
 * @throws The check's last error, or a timeout error.
 */
export async function waitFor<T>(
  check: () => T | null | undefined | false,
  timeout = 3000,
): Promise<T> {
  const start = Date.now();
  for (;;) {
    let error: unknown = null;
    try {
      const result = check();
      if (result !== null && result !== undefined && result !== false) return result;
    } catch (caught) {
      error = caught;
    }
    if (Date.now() - start > timeout) {
      throw error instanceof Error ? error : new Error('waitFor timed out');
    }
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

/**
 * Types into an input or textarea the way React notices.
 *
 * @param element - The field.
 * @param value - New value.
 */
export function typeInto(element: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const prototype = Object.getPrototypeOf(element) as object;
  // React tracks `value` on the element: only the prototype's setter makes it see a change.
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called below with the element as `this`.
  const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
  act(() => {
    setter?.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

/**
 * Finds the element whose accessible name (aria-label, else text) is `name`.
 *
 * @param selector - CSS selector of the candidates (`button`, `a`).
 * @param name - Accessible name.
 * @returns The element, or null.
 */
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller states what it selects, like querySelector<T>.
export function named<T extends HTMLElement = HTMLElement>(
  selector: string,
  name: string,
): T | null {
  return (
    Array.from(document.querySelectorAll<T>(selector)).find(
      (candidate) =>
        (candidate.getAttribute('aria-label') ?? candidate.textContent.trim()) === name,
    ) ?? null
  );
}

/**
 * Finds the input or textarea labelled `label` (by `<label for>`).
 *
 * @param label - Label text.
 * @returns The field, or null.
 */
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller states what it selects, like querySelector<T>.
export function field<T extends HTMLInputElement | HTMLTextAreaElement>(label: string): T | null {
  const element = Array.from(document.querySelectorAll('label')).find(
    (candidate) => candidate.textContent.trim() === label,
  );
  const id = element?.getAttribute('for');
  return id === null || id === undefined ? null : (document.getElementById(id) as T | null);
}

/**
 * Tells whether some element's text contains `text`.
 *
 * @param text - Text to look for.
 * @param root - Where to look; the document body by default.
 * @returns True when found.
 */
export function hasText(text: string, root: ParentNode = document.body): boolean {
  return (root.textContent ?? '').includes(text);
}
