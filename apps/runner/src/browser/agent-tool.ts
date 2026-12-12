import { MAX_BROWSER_URL_LENGTH, normalizeBrowserUrlInput } from '@app/protocol';
import { setTimeout as delay } from 'node:timers/promises';
import { errorMessage } from '../log.js';
import { sliceText } from '../session/event-bounds.js';
import { CdpError } from './cdp.js';
import {
  BROWSER_KEYS,
  BrowserUnavailableError,
  PageScriptError,
  type NavigationOutcome,
  type SessionBrowser,
  type ShownPage,
} from './session-browser.js';

/** Arguments to an agent browser command. */
export interface AgentBrowserRequest {
  /** Subcommand, for example `open`. */
  command: string;
  /** Its arguments, in order. */
  args: string[];
}

/** Outcome of running an agent browser command. */
export interface AgentBrowserReply {
  /** Whether the command did what was asked. */
  ok: boolean;
  /** Text for the agent: printed on stdout when `ok`, on stderr otherwise. */
  output: string;
  /** A file the command produced (a screenshot), base64; the command writes it. */
  file?: string;
}

/** Most characters of page text or of a script's value one command prints. */
export const MAX_AGENT_OUTPUT_CHARS = 20_000;

/** Longest selector, script or text argument of a command, in characters. */
const MAX_ARGUMENT_CHARS = 20_000;

/** Largest screenshot a command returns, in bytes. */
const MAX_SCREENSHOT_BYTES = 24 * 1024 * 1024;

/** How long `wait` waits by default and at most, in seconds. */
const DEFAULT_WAIT_SECONDS = 10;
const MAX_WAIT_SECONDS = 60;

/** How long a click waits for the page it may have opened, in milliseconds. */
const CLICK_SETTLE_MS = 3000;

/**
 * Page script that finds the element a selector names: a CSS selector, or
 * `text=<label>` for the first link, button or similar control whose visible
 * text is the label (exactly, else containing it), whatever the case.
 */
const FIND = `(selector) => {
  if (!selector.startsWith('text=')) return document.querySelector(selector);
  const want = selector.slice(5).trim().toLowerCase();
  const label = (el) =>
    (el.innerText || el.value || el.getAttribute('aria-label') || '').trim().toLowerCase();
  const all = [...document.querySelectorAll(
    'a,button,input[type=submit],input[type=button],[role=button],[role=link],[role=tab],[role=menuitem],label,summary',
  )];
  return all.find((el) => label(el) === want) ?? all.find((el) => label(el).includes(want)) ?? null;
}`;

/** What the page answers about an element. */
interface Located {
  found: boolean;
  visible?: boolean;
  x?: number;
  y?: number;
  tag?: string;
  label?: string;
  editable?: boolean;
}

/** Thrown for a command the agent got wrong; its message is the command's answer. */
class AgentToolError extends Error {}

/**
 * Builds the page script that finds an element, scrolls it into view and
 * describes it.
 *
 * @param selector - Selector the agent gave.
 * @param focus - Also give it the focus and select its content, to type in it.
 * @returns A JavaScript expression that evaluates to a {@link Located}.
 */
function locate(selector: string, focus: boolean): string {
  return `(() => {
    const el = (${FIND})(${JSON.stringify(selector)});
    if (!el) return { found: false };
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const box = el.getBoundingClientRect();
    let editable = false;
    if (${String(focus)}) {
      el.focus();
      if (typeof el.select === 'function') { el.select(); editable = true; }
      else if (el.isContentEditable) { document.execCommand('selectAll', false); editable = true; }
    }
    const label = (el.innerText || el.value || el.getAttribute('aria-label') || '')
      .trim().replace(/\\s+/g, ' ').slice(0, 80);
    return {
      found: true,
      visible: box.width > 0 && box.height > 0,
      x: box.left + box.width / 2,
      y: box.top + box.height / 2,
      tag: el.tagName.toLowerCase(),
      label,
      editable,
    };
  })()`;
}

/**
 * Describes the page a command ended on, for the last line of its answer.
 *
 * @param page - The page shown, or null.
 * @returns `Page: <address> (<title>)`.
 */
function pageLine(page: ShownPage | null): string {
  if (page === null) return 'Page: (none)';
  return page.title === '' ? `Page: ${page.url}` : `Page: ${page.url} (${page.title})`;
}

/**
 * Cuts text to what one command prints.
 *
 * @param text - Text.
 * @returns The text, with a note when it was cut.
 */
function bounded(text: string): string {
  if (text.length <= MAX_AGENT_OUTPUT_CHARS) return text;
  return `${sliceText(text, MAX_AGENT_OUTPUT_CHARS)}\n[cut: ${text.length} characters in all]`;
}

/**
 * Returns a required argument.
 *
 * @param args - Arguments of the command.
 * @param index - Position.
 * @param name - Name of the argument, for the error.
 * @returns The argument.
 * @throws AgentToolError when it is missing, empty or too long.
 */
function argument(args: readonly string[], index: number, name: string): string {
  const value = args[index];
  if (value === undefined || value === '') throw new AgentToolError(`Missing ${name}`);
  if (value.length > MAX_ARGUMENT_CHARS) throw new AgentToolError(`The ${name} is too long`);
  return value;
}

/**
 * Finds an element in the page shown.
 *
 * @param browser - The session's browser.
 * @param selector - Selector the agent gave.
 * @param focus - Also focus it and select its content.
 * @returns What the page says about it.
 * @throws AgentToolError when no element matches.
 */
async function find(browser: SessionBrowser, selector: string, focus = false): Promise<Located> {
  const located = await browser.evaluate<Located>(locate(selector, focus));
  if (!located.found) throw new AgentToolError(`No element matches ${selector}`);
  return located;
}

/**
 * Turns the result of a navigation into a command's answer.
 *
 * @param browser - The session's browser.
 * @param outcome - What the navigation did.
 * @param done - What to say when it worked.
 * @param nothing - What to say when there was nowhere to go.
 * @returns The answer.
 */
async function navigated(
  browser: SessionBrowser,
  outcome: NavigationOutcome,
  done: string,
  nothing: string,
): Promise<AgentBrowserReply> {
  if (outcome.status === 'failed') return { ok: false, output: outcome.message };
  if (outcome.status === 'none') return { ok: false, output: nothing };
  const loaded = await browser.waitForLoad();
  const page = await browser.describe();
  return {
    ok: true,
    output: `${done}${loaded ? '' : ' (still loading)'}\n${pageLine(page)}`,
  };
}

/**
 * Runs one command of the agent's tool on a session's browser.
 *
 * @param browser - The session's browser.
 * @param command - Subcommand.
 * @param args - Its arguments.
 * @returns The answer.
 * @throws AgentToolError for a command the agent got wrong; BrowserUnavailableError,
 *   PageScriptError and CdpError as the browser raises them.
 */
async function run(
  browser: SessionBrowser,
  command: string,
  args: readonly string[],
): Promise<AgentBrowserReply> {
  switch (command) {
    case 'open': {
      const input = argument(args, 0, 'address');
      // Any scheme: the agent drives its own browser in its own sandbox. Only
      // a user's command is held to http and https (`isBrowserNavigateUrl`).
      const url =
        /^[a-z][a-z0-9+.-]*:/i.test(input) && !/^[^/]+:\d/.test(input)
          ? input
          : normalizeBrowserUrlInput(input);
      if (url === null || url.length > MAX_BROWSER_URL_LENGTH) {
        throw new AgentToolError(`Not an address: ${sliceText(input, 200)}`);
      }
      return browser.agentCall(async () =>
        navigated(browser, await browser.navigate(url, 'agent'), `Opened ${url}`, ''),
      );
    }
    case 'back':
    case 'forward':
      return browser.agentCall(async () =>
        navigated(
          browser,
          await browser.history(command === 'back' ? -1 : 1, 'agent'),
          command === 'back' ? 'Went back' : 'Went forward',
          command === 'back'
            ? 'There is no page to go back to'
            : 'There is no page to go forward to',
        ),
      );
    case 'reload':
      return browser.agentCall(async () =>
        navigated(browser, await browser.reload('agent'), 'Reloaded', ''),
      );
    case 'click': {
      const selector = argument(args, 0, 'selector');
      return browser.agentCall(async () => {
        const target = await find(browser, selector);
        if (target.visible !== true) throw new AgentToolError(`${selector} is not visible`);
        await browser.click(target.x ?? 0, target.y ?? 0);
        // A click may open another page: give it a moment to start, then to load.
        await delay(150);
        await browser.waitForLoad(CLICK_SETTLE_MS);
        const what =
          target.label === '' ? `<${target.tag ?? 'element'}>` : `"${target.label ?? ''}"`;
        return { ok: true, output: `Clicked ${what}\n${pageLine(await browser.describe())}` };
      });
    }
    case 'type': {
      const selector = argument(args, 0, 'selector');
      const text = args[1] ?? '';
      if (text.length > MAX_ARGUMENT_CHARS) throw new AgentToolError('The text is too long');
      return browser.agentCall(async () => {
        const target = await find(browser, selector, true);
        if (target.editable !== true) throw new AgentToolError(`${selector} does not take text`);
        if (text === '') await browser.pressKey('Delete');
        else await browser.insertText(text);
        return {
          ok: true,
          output: `Typed ${text.length} characters in ${selector}\n${pageLine(await browser.describe())}`,
        };
      });
    }
    case 'press': {
      const key = argument(args, 0, 'key');
      return browser.agentCall(async () => {
        if (!(await browser.pressKey(key))) {
          throw new AgentToolError(`Unknown key ${key}. Keys: ${BROWSER_KEYS.join(', ')}`);
        }
        await delay(150);
        await browser.waitForLoad(CLICK_SETTLE_MS);
        return { ok: true, output: `Pressed ${key}\n${pageLine(await browser.describe())}` };
      });
    }
    case 'text': {
      const selector = args[0];
      return browser.agentCall(async () => {
        const text = await browser.evaluate<string | null>(
          selector === undefined || selector === ''
            ? 'document.body ? document.body.innerText : ""'
            : `(() => { const el = (${FIND})(${JSON.stringify(selector)}); return el ? (el.innerText ?? el.value ?? '') : null; })()`,
        );
        if (text === null) throw new AgentToolError(`No element matches ${selector ?? ''}`);
        return { ok: true, output: `${bounded(text)}\n${pageLine(await browser.describe())}` };
      });
    }
    case 'wait': {
      const selector = argument(args, 0, 'selector');
      const seconds = args[1] === undefined ? DEFAULT_WAIT_SECONDS : Number(args[1]);
      if (!Number.isFinite(seconds) || seconds <= 0 || seconds > MAX_WAIT_SECONDS) {
        throw new AgentToolError(`The time must be a number of seconds up to ${MAX_WAIT_SECONDS}`);
      }
      return browser.agentCall(async () => {
        const deadline = performance.now() + seconds * 1000;
        const probe = `!!(${FIND})(${JSON.stringify(selector)})`;
        for (;;) {
          // Between two documents the script has nowhere to run: look again.
          const present = await browser.evaluate<boolean>(probe).catch((error: unknown) => {
            if (error instanceof AgentToolError || error instanceof BrowserUnavailableError)
              throw error;
            if (error instanceof PageScriptError) throw new AgentToolError(error.message);
            return false;
          });
          if (present) {
            return {
              ok: true,
              output: `${selector} is there\n${pageLine(await browser.describe())}`,
            };
          }
          if (performance.now() >= deadline) {
            return { ok: false, output: `${selector} did not appear within ${seconds} s` };
          }
          await delay(100);
        }
      });
    }
    case 'scroll': {
      const where = argument(args, 0, 'direction');
      const pixels = Number(where);
      const script =
        where === 'top'
          ? 'window.scrollTo(0, 0)'
          : where === 'bottom'
            ? 'window.scrollTo(0, document.documentElement.scrollHeight)'
            : where === 'down'
              ? 'window.scrollBy(0, Math.round(window.innerHeight * 0.8))'
              : where === 'up'
                ? 'window.scrollBy(0, -Math.round(window.innerHeight * 0.8))'
                : Number.isFinite(pixels)
                  ? `window.scrollBy(0, ${Math.round(pixels)})`
                  : null;
      if (script === null) {
        throw new AgentToolError('Scroll up, down, top, bottom, or by a number of pixels');
      }
      return browser.agentCall(async () => {
        const y = await browser.evaluate<number>(`(${script}, Math.round(window.scrollY))`);
        return { ok: true, output: `Scrolled to ${y} px\n${pageLine(await browser.describe())}` };
      });
    }
    case 'eval': {
      const expression = argument(args, 0, 'expression');
      return browser.agentCall(async () => {
        const value = await browser.evaluate<unknown>(expression);
        const text = value === undefined ? 'undefined' : JSON.stringify(value, null, 2);
        return { ok: true, output: bounded(text) };
      });
    }
    case 'screenshot':
      return browser.agentCall(async () => {
        const image = await browser.screenshot();
        if (image.byteLength > MAX_SCREENSHOT_BYTES) {
          throw new AgentToolError('The screenshot is too large');
        }
        const page = await browser.describe();
        return {
          ok: true,
          output: `Screenshot of ${page?.url ?? 'the page'} (${image.byteLength} bytes, PNG)`,
          file: image.toString('base64'),
        };
      });
    case 'status': {
      if (!browser.isOpen) {
        return { ok: true, output: 'No browser is open. Start one with: orch-browser open <url>' };
      }
      return browser.agentCall(
        async () => {
          const page = await browser.describe();
          const history =
            page === null
              ? ''
              : `\nBack: ${page.canGoBack ? 'yes' : 'no'}, forward: ${page.canGoForward ? 'yes' : 'no'}`;
          return { ok: true, output: `${pageLine(page)}${history}` };
        },
        { open: false },
      );
    }
    case 'close':
      // Not a tool call that shows "Agent is browsing": it ends the browsing.
      if (!browser.isOpen) return { ok: true, output: 'No browser was open' };
      await browser.close('agent');
      return { ok: true, output: 'Closed the browser' };
    default:
      throw new AgentToolError(
        `Unknown command ${sliceText(command, 40)}. Try: orch-browser --help`,
      );
  }
}

/**
 * Runs one request of the `orch-browser` command on a session's browser and
 * turns whatever happens into an answer for the agent.
 *
 * @param browser - The session's browser.
 * @param request - The request, as the command sent it.
 * @returns The answer; never throws.
 */
export async function runAgentCommand(
  browser: SessionBrowser,
  request: AgentBrowserRequest,
): Promise<AgentBrowserReply> {
  try {
    return await run(browser, request.command, request.args);
  } catch (error) {
    if (error instanceof AgentToolError) return { ok: false, output: error.message };
    if (error instanceof BrowserUnavailableError) {
      return { ok: false, output: `The browser is not available: ${error.message}` };
    }
    if (error instanceof PageScriptError) {
      return { ok: false, output: `The page reported an error: ${bounded(error.message)}` };
    }
    if (error instanceof CdpError) {
      return { ok: false, output: `The browser did not do it: ${error.message}` };
    }
    return { ok: false, output: `The command failed: ${errorMessage(error)}` };
  }
}
