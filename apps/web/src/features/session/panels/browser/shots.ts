import { readFileSync } from 'node:fs';
import {
  browserState,
  browserStreamPath,
  encodeBrowserFrame,
  type BrowserErrorCode,
} from '@app/protocol';
import type { Shot, ShotGroup } from '../../../../../scripts/shots.ts';
import {
  BROWSER_STREAM_ID,
  browserFixture,
  browserReady,
  browserViewerError,
  type BrowserScenario,
} from '../../../../../test/fixtures/v2/session/panels/browser/fixtures.ts';

const browserPanel = { 'shell.sidePanelTab': '"browser"', 'shell.sidePanelOpen': 'true' };
const challengePicture = readFileSync(
  new URL('../../../../../test/fixtures/v2/session/panels/browser/challenge.png', import.meta.url),
);

function browserShot(
  name: string,
  selector: string,
  scenario: BrowserScenario,
  viewer: 'live' | 'connecting' | 'empty' | BrowserErrorCode,
): Shot {
  const { status, events } = browserFixture(scenario);
  const path = browserStreamPath(status.id);
  const ready = JSON.stringify(browserReady(status.id));
  let messages: (string | Uint8Array)[];
  if (viewer === 'connecting') messages = [];
  else if (viewer === 'empty') messages = [ready];
  else if (viewer === 'live') {
    const { url, title } = browserState(events);
    messages = [
      ready,
      encodeBrowserFrame(
        {
          sessionId: status.id,
          streamId: BROWSER_STREAM_ID,
          seq: 1,
          ts: status.updatedAt,
          format: 'png',
          size: challengePicture.byteLength,
          viewport: { width: 588, height: 783 },
          url: url ?? '',
          title: title ?? '',
        },
        challengePicture,
      ),
    ];
  } else messages = [JSON.stringify(browserViewerError(viewer))];
  return {
    name,
    route: `/sessions/${status.id}`,
    viewports: ['desktop'],
    fullPage: false,
    storage: browserPanel,
    waitForAfter: selector,
    webSockets: [
      { path, messages, close: viewer !== 'live' && viewer !== 'connecting' && viewer !== 'empty' },
    ],
  };
}

const livePicture = 'canvas[aria-hidden="false"]';

export default [
  {
    order: 70,
    shots: [
      {
        ...browserShot('worker-browser', livePicture, 'open', 'live'),
        mockup: 'V2WorkerBrowser.html',
      },
      browserShot(
        'worker-browser-connecting',
        'text=Connecting to the browser…',
        'open',
        'connecting',
      ),
      browserShot('worker-browser-empty', 'text=No browser open yet.', 'empty', 'empty'),
      browserShot('worker-browser-closed', 'text=No browser open yet.', 'closed', 'empty'),
      {
        ...browserShot('worker-browser-paused', 'text=Browser viewer paused.', 'open', 'live'),
        initScript: () => {
          Object.defineProperty(document, 'hidden', { value: true });
        },
      },
      browserShot(
        'worker-browser-viewer-limit',
        'text=Browser viewer limit reached.',
        'open',
        'too_many_viewers',
      ),
      browserShot(
        'worker-browser-disconnected',
        'text=Runner disconnected.',
        'disconnected',
        'runner_unavailable',
      ),
      browserShot(
        'worker-browser-ended',
        'text=Session ended. The last frame was not kept.',
        'ended',
        'empty',
      ),
      browserShot(
        'worker-browser-instance',
        'text=This server instance cannot serve the live browser.',
        'open',
        'runner_unavailable',
      ),
      browserShot(
        'worker-browser-unsupported',
        'text=This runner does not support the live browser.',
        'open',
        'unsupported',
      ),
      browserShot('worker-browser-long', livePicture, 'long', 'live'),
    ],
  },
  {
    order: 110,
    shots: [
      {
        ...browserShot('mobile-browser', livePicture, 'open', 'live'),
        mockup: 'V2MobilePanel.html',
        viewports: ['mobile'],
        clicks: ['button[aria-label="Show the session panel"]'],
      },
    ],
  },
] satisfies readonly ShotGroup[];
