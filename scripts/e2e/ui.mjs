// Browser smoke scenario for scripts/e2e.sh --ui, using the deployed SPA and API.

// The policy recorder and the image probe run inside the page.
/* global window, document, Image */
import { writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import {
  POLICY_ALERT_TEXT,
  POLICY_LEAK_URL,
  POLICY_MESSAGE,
} from '../../apps/web/test/fixtures/v2/session/documents/policy-message.ts';

const requireWeb = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const {
  E2E_BASE_URL: baseUrl,
  E2E_UI_DIAGNOSTICS: diagnostics,
  ORCH_ADMIN_EMAIL: email,
  ORCH_ADMIN_PASSWORD: password,
} = process.env;
const desktopPrompt = 'Inspect the workspace';
const mobilePrompt = 'Send a message from mobile';
const summary = /^Summary: I listed the files.*nothing in the repository was changed\.$/;
const consoleLines = [];
let currentStep = 'launch Chromium';
let browser;
let page;
let expect;

function step(name) {
  currentStep = name;
  console.log(`e2e ui: ${name}`);
}

function button(scope, name) {
  return scope.getByRole('button', { name, exact: true });
}

function text(scope, value) {
  return scope.getByText(value, { exact: true });
}

async function openPage(viewport, mobile = false) {
  page = await browser.newPage({
    viewport,
    isMobile: mobile,
    hasTouch: mobile,
    reducedMotion: 'reduce',
  });
  page.on('console', (message) => {
    consoleLines.push(`[${currentStep}] ${message.type()}: ${message.text()}`);
  });
  page.on('pageerror', (error) => {
    consoleLines.push(`[${currentStep}] pageerror: ${error.stack ?? error}`);
  });
  // Every refusal of the Content-Security-Policy the server sends, per page load.
  await page.addInitScript(() => {
    window.__policyViolations = [];
    document.addEventListener('securitypolicyviolation', (event) => {
      window.__policyViolations.push(`${event.effectiveDirective} ${event.blockedURI}`);
    });
  });
  await page.goto(baseUrl);
  return page;
}

async function login(page, suppliedPassword) {
  await page.getByRole('textbox', { name: 'Email' }).fill(email);
  // Password inputs have no implicit ARIA role.
  await page.getByLabel('Password', { exact: true }).fill(suppliedPassword);
  await button(page, 'Log in').click();
}

async function startChat(page, entryPoint, message) {
  await entryPoint.click();
  await expect(page).toHaveURL(new URL('/chat/new', baseUrl).href);
  const main = page.getByRole('main');
  await expect(main.getByRole('button', { name: /^Model: Fake agent,/ })).toBeVisible();
  await prompt(main, message);
  await expect(page).toHaveURL(/\/sessions\/[^/]+$/);
  await expect(main.getByRole('heading', { name: message, exact: true })).toBeVisible();
}

async function prompt(main, message, control = 'Send') {
  await main.getByRole('textbox', { name: 'Message', exact: true }).fill(message);
  await button(main, control).click();
}

function userBubble(scope, message) {
  return text(scope.getByRole('article', { name: 'Your message', exact: true }), message);
}

function permission(main) {
  return main.getByRole('region', { name: /^Permission request:/ });
}

function sessionLink(scope, title) {
  return scope.getByRole('link', { name: new RegExp(`^${title}\\b`) });
}

/**
 * Sends a message with an alert, a formula, two diagrams and an image, and
 * checks what the deployed Content-Security-Policy does with each, on the
 * real server. The message is shared with the web fixtures
 * (`policy-message.ts`), where a unit test and a harness shot draw it first.
 *
 * @param main - The session page's main region.
 * @param row - The session's row in the sidebar.
 */
async function richContentUnderThePolicy(main, row) {
  step('a message with an alert, a formula, two diagrams and an image draws under the policy');
  const blocked = [];
  const reached = [];
  const onFailed = (request) => {
    if (request.url() === POLICY_LEAK_URL) blocked.push(request.failure()?.errorText ?? '');
  };
  const onResponse = (response) => {
    if (response.url() === POLICY_LEAK_URL) reached.push(response.status());
  };
  page.on('requestfailed', onFailed);
  page.on('response', onResponse);
  const before = await page.evaluate(() => window.__policyViolations.length);
  await prompt(main, POLICY_MESSAGE);
  const bubble = main.getByRole('article', { name: 'Your message', exact: true }).last();
  await expect(bubble.getByRole('note', { name: 'Note' })).toContainText(POLICY_ALERT_TEXT);
  // The formula library is a lazy chunk with its own style sheet and fonts.
  await expect(bubble.locator('.katex').first()).toBeVisible({ timeout: 30_000 });

  // The first diagram is drawn in its frame: a page without origin or network.
  const diagrams = bubble.locator('[data-rich]');
  await expect(diagrams).toHaveCount(2);
  const drawn = diagrams.nth(0);
  await expect(drawn).toHaveAttribute('data-rich', 'ready', { timeout: 60_000 });
  const frame = drawn.locator('iframe[title="Diagram"]');
  await expect(frame).toHaveAttribute('sandbox', 'allow-scripts');
  await expect(drawn.frameLocator('iframe[title="Diagram"]').locator('#diagram svg')).toBeVisible();
  await expect(drawn.getByRole('button', { name: 'Show source', exact: true })).toBeVisible();
  const frameBox = await frame.boundingBox();
  if (frameBox === null || frameBox.height < 20) throw new Error('The diagram has no height');

  // The second one asks for a remote image: its frame's policy refuses the
  // request, nothing is sent, and the diagram falls back to its source.
  const refusedDiagram = diagrams.nth(1);
  await expect(refusedDiagram).toHaveAttribute('data-rich', 'failed', { timeout: 60_000 });
  await expect(refusedDiagram.locator('pre')).toContainText(POLICY_LEAK_URL);
  await expect(refusedDiagram).toContainText(
    'The diagram could not be drawn: its source is shown.',
  );
  await expect(refusedDiagram.locator('iframe')).toHaveCount(0);
  await expect.poll(() => blocked.length, { timeout: 15_000 }).toBeGreaterThan(0);
  if (blocked.some((reason) => reason !== 'csp') || reached.length !== 0) {
    throw new Error(
      `The diagram's request was not stopped by the frame's policy: ${JSON.stringify({ blocked, reached })}`,
    );
  }
  page.off('requestfailed', onFailed);
  page.off('response', onResponse);

  // In a message an image is never loaded: it is a link.
  await expect(bubble.getByRole('link', { name: 'Picture', exact: true })).toBeVisible();
  await expect(bubble.locator('img')).toHaveCount(0);

  // Nothing the application drew was refused by its own policy.
  const refused = await page.evaluate((from) => window.__policyViolations.slice(from), before);
  if (refused.length !== 0) {
    throw new Error(`Content-Security-Policy violations: ${refused.join(' | ')}`);
  }

  // The policy is in force, and lets an image of a provider document through
  // (GitHub's image proxy) while refusing any other host. Answered here: no
  // request leaves the machine.
  const proxied = 'https://camo.githubusercontent.com/e2e/68747470733a2f2f6578616d706c65';
  await page.route(proxied, (route) =>
    route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>',
    }),
  );
  const images = await page.evaluate(
    async ([allowed, other]) => {
      const load = (src) =>
        new Promise((resolve) => {
          const image = new Image();
          image.onload = () => resolve('loaded');
          image.onerror = () => resolve('refused');
          image.referrerPolicy = 'no-referrer';
          image.src = src;
        });
      const count = window.__policyViolations.length;
      const results = [await load(allowed), await load(other)];
      return { results, violations: window.__policyViolations.slice(count) };
    },
    [proxied, 'https://example.invalid/blocked.png'],
  );
  await page.unroute(proxied);
  if (
    images.results[0] !== 'loaded' ||
    images.results[1] !== 'refused' ||
    images.violations.length !== 1 ||
    !images.violations[0].startsWith('img-src https://example.invalid')
  ) {
    throw new Error(`The image policy is not the expected one: ${JSON.stringify(images)}`);
  }

  // The turn ends as the others do.
  await button(permission(main), 'Allow').click();
  await expect(main.getByText(summary)).toHaveCount(5);
  await expect(row).toHaveAccessibleName(/\bIdle\b/);
}

async function desktop() {
  step('desktop login rejects an incorrect password');
  const page = await openPage({ width: 1440, height: 940 });
  await login(page, 'incorrect-browser-smoke-password');
  await expect(page.getByRole('alert')).toHaveText('Invalid email or password');

  step('desktop login and home page');
  await login(page, password);
  const main = page.getByRole('main');
  const nav = page.getByRole('navigation', { name: 'Main', exact: true });
  const sessions = nav.locator('section').filter({
    has: page.getByRole('heading', { name: 'Sessions', exact: true }),
  });
  const newSession = main.getByRole('link', { name: 'New session', exact: true });
  const row = sessionLink(sessions, desktopPrompt);
  await expect(main.getByRole('heading', { name: 'Get started', exact: true })).toBeVisible();
  await expect(newSession).toBeVisible();
  await expect(button(sessions, 'New session')).toBeVisible();
  await expect(text(sessions, 'Loading sessions…')).toBeHidden();
  await expect(sessions.getByRole('alert')).toHaveCount(0);
  await expect(row).toHaveCount(0);

  step('register and activate the production push worker');
  await page.evaluate(async () => {
    await navigator.serviceWorker.register('/push-worker.js', { type: 'module', scope: '/' });
  });
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const registration = await navigator.serviceWorker.getRegistration('/');
        return registration?.active?.scriptURL;
      }),
    )
    .toBe(new URL('/push-worker.js', baseUrl).href);

  step('send the first prompt and see the new session start');
  await startChat(page, newSession, desktopPrompt);
  const sessionUrl = page.url();
  await expect(row).toBeVisible();
  const lifecycle = main.getByRole('listitem').filter({ hasText: /Session created|Agent ready/ });
  await expect(lifecycle).toHaveText(['Session created (driver fake)', /^Agent ready/], {
    timeout: 180_000,
  });

  step('see the first prompt and its reply, and expand tool output');
  await expect(userBubble(main, desktopPrompt)).toHaveCount(1);
  await expect(
    text(main, `You asked: ${desktopPrompt}. I'll look at the workspace first.`),
  ).toBeVisible();
  const listing = main.getByRole('button', { name: /List files in the workspace/ });
  await expect(listing).toHaveAttribute('aria-expanded', 'false');
  await listing.click();
  await expect(main.getByLabel('Output', { exact: true })).toHaveText('(empty)');
  await listing.click();

  step('allow the permission and finish the first turn');
  await button(permission(main), 'Allow').click();
  await expect(text(main, 'The command succeeded.')).toBeVisible();
  await expect(main.getByText(summary)).toHaveCount(1);
  await expect(row).toHaveAccessibleName(/\bIdle\b/);

  step('see streaming text, queue a prompt during the second turn and deny its permission');
  // The sidebar polls independently of the timeline stream.
  await Promise.all([
    expect(row).toHaveAccessibleName(/\bWorking\b/),
    expect(main.getByText(/^You asked: Try the denied path(?!.*workspace first\.$)/)).toBeVisible(),
    prompt(main, 'Try the denied path'),
  ]);
  await expect(button(permission(main), 'Deny')).toBeEnabled();
  const queued = 'Run this after the second turn';
  await prompt(main, queued, 'Queue message');
  const queuedBubble = main
    .getByRole('listitem')
    .filter({ hasText: queued })
    .filter({ has: page.getByText(/^Queued(?:,|$)/) });
  await expect(queuedBubble).toBeVisible();
  // Reload clears the optimistic send. The queue marker must come from persisted events.
  await page.reload();
  await expect(queuedBubble).toBeVisible();
  await expect(userBubble(main, queued)).toHaveCount(0);
  await button(permission(main), 'Deny').click();
  await expect(text(main, 'Permission denied by the user')).toBeVisible();
  await expect(text(main, 'Okay, I skipped running the command.')).toBeVisible();
  await expect(main.getByText(summary)).toHaveCount(2);

  step('the queued prompt starts after the denied turn and finishes');
  await expect(userBubble(main, queued)).toBeVisible();
  await expect(queuedBubble).toHaveCount(0);
  const reply = `You asked: ${queued}. I'll look at the workspace first.`;
  const turnOrder = main
    .getByRole('button', { name: /^Worked for/ })
    .or(userBubble(main, queued))
    .or(text(main, reply));
  await expect(turnOrder).toHaveText([/^Worked for/, /^Worked for/, queued, reply]);
  await button(permission(main), 'Allow').click();
  await expect(main.getByText(summary)).toHaveCount(3);
  await expect(row).toHaveAccessibleName(/\bIdle\b/);

  step('stop an active turn');
  await prompt(main, 'Cancel this turn');
  await expect(button(permission(main), 'Allow')).toBeVisible();
  await button(main, 'Stop').click();
  await expect(
    main.getByRole('button', { name: /^Worked for .+ · cancelled\b/, expanded: false }),
  ).toBeVisible();
  await expect(permission(main)).toHaveCount(0);
  await expect(row).toHaveAccessibleName(/\bIdle\b/);

  step('reload mid-turn, restore history and see new streamed output');
  const reloadPrompt = 'Finish this after reload';
  await prompt(main, reloadPrompt);
  await expect(button(permission(main), 'Allow')).toBeEnabled();
  await page.reload();
  await expect(userBubble(main, desktopPrompt)).toHaveCount(1);
  await expect(userBubble(main, reloadPrompt)).toHaveCount(1);
  await expect(main.getByText(summary)).toHaveCount(3);
  await button(permission(main), 'Allow').click();
  await expect(main.getByText(summary)).toHaveCount(4);
  await expect(row).toHaveAccessibleName(/\bIdle\b/);

  await richContentUnderThePolicy(main, row);

  step('open Info, stop and delete the session without reloading');
  const infoSwitch = button(page.getByRole('group', { name: 'Side panel view' }), 'Info');
  const info = page.getByRole('complementary', { name: 'Info' });
  if ((await infoSwitch.getAttribute('aria-pressed')) === 'true') await infoSwitch.click();
  await infoSwitch.click();
  await expect(info).toBeVisible();
  // The session's facts: Activity also names the state ("Idle" first in its timeline).
  const facts = info.getByRole('region', { name: 'Session', exact: true });
  await expect(text(facts, 'Idle')).toBeVisible();
  const documents = [];
  page.on('request', (request) => {
    if (request.resourceType() === 'document') documents.push(request.url());
  });
  const stop = button(info, 'Stop session');
  const remove = button(info, 'Delete session');
  await expect(remove).toBeDisabled();
  await stop.click();
  await button(page.getByRole('dialog', { name: 'Stop this session?' }), 'Stop session').click();
  await expect(text(facts, 'Stopped').first()).toBeVisible({ timeout: 90_000 });
  await expect(row).toHaveAccessibleName(/\bStopped\b/);
  await expect(stop).toBeDisabled();
  await remove.click();
  await button(
    page.getByRole('dialog', { name: 'Delete this session?' }),
    'Delete session',
  ).click();
  await expect(row).toHaveCount(0);
  await expect(page).toHaveURL(new URL('/', baseUrl).href);
  await expect(newSession).toBeVisible();
  if (documents.length !== 0) throw new Error('Stopping or deleting reloaded the page');

  step('create a project from the Projects sidebar');
  const projectName = 'Browser smoke project';
  await expect(button(nav, 'Projects')).toHaveAttribute('aria-expanded', 'true');
  await button(nav, 'Add project').click();
  const projectDialog = page.getByRole('dialog', { name: 'New project', exact: true });
  await projectDialog.getByRole('textbox', { name: 'Name', exact: true }).fill(projectName);
  await projectDialog
    .getByRole('textbox', { name: 'Repository', exact: true })
    .fill('https://github.com/octocat/Hello-World.git');
  await projectDialog.getByRole('textbox', { name: /^Default branch/ }).fill('master');
  await button(projectDialog, 'Create project').click();
  await expect(nav.getByRole('link', { name: projectName, exact: true })).toBeVisible();
  await expect(projectDialog).toBeHidden();

  step('open the source control settings page');
  const entryUrl = page.url();
  await button(nav, 'Settings').click();
  const settingsNav = page.getByRole('navigation', { name: 'Settings sections' });
  await settingsNav
    .getByRole('group', { name: 'Instance', exact: true })
    .getByRole('link', { name: 'Source control', exact: true })
    .click();
  await expect(page).toHaveURL(new URL('/settings/source-control', baseUrl).href);
  // Every settings page keeps the settings navigation in place of the main sidebar.
  await expect(nav).toBeHidden();
  await expect(
    settingsNav.getByRole('link', { name: 'Source control', exact: true }),
  ).toHaveAttribute('aria-current', 'page');
  await expect(
    page.getByRole('heading', { level: 1, name: 'Settings', exact: true }),
  ).toBeVisible();
  const settingsMain = page.getByRole('main');
  await expect(
    settingsMain.getByRole('heading', { name: 'Source control', exact: true }),
  ).toBeVisible();
  await expect(
    settingsMain
      .getByText('This server does not manage source control connections yet.', { exact: true })
      .or(button(settingsMain, 'Connect GitHub')),
  ).toBeVisible();

  step('open the audit log beside it and find this login');
  await settingsNav
    .getByRole('group', { name: 'Organization', exact: true })
    .getByRole('link', { name: 'Audit log', exact: true })
    .click();
  await expect(page).toHaveURL(new URL('/settings/audit-log', baseUrl).href);
  // No layout change between two sections of different groups.
  await expect(nav).toBeHidden();
  await expect(settingsNav.getByRole('link', { name: 'Audit log', exact: true })).toHaveAttribute(
    'aria-current',
    'page',
  );
  await expect(
    page.getByRole('heading', { level: 1, name: 'Settings', exact: true }),
  ).toBeVisible();
  await expect(settingsMain.getByRole('heading', { name: 'Audit log', exact: true })).toBeVisible();
  await expect(
    settingsMain.getByRole('cell', { name: 'Login', exact: true }).first(),
  ).toBeVisible();

  step('open People, switch to its Teams tab, and find a former page name');
  await settingsNav
    .getByRole('group', { name: 'Organization', exact: true })
    .getByRole('link', { name: 'People', exact: true })
    .click();
  await expect(page).toHaveURL(new URL('/settings/organization/members', baseUrl).href);
  await expect(settingsMain.getByRole('heading', { name: 'People', exact: true })).toBeVisible();
  // Members, Teams and Invitations are tabs of one section.
  const peopleTabs = settingsMain.getByRole('navigation', { name: 'People tabs', exact: true });
  await expect(peopleTabs.getByRole('link', { name: 'Members', exact: true })).toHaveAttribute(
    'aria-current',
    'page',
  );
  await peopleTabs.getByRole('link', { name: 'Teams', exact: true }).click();
  await expect(page).toHaveURL(new URL('/settings/organization/teams', baseUrl).href);
  await expect(settingsNav.getByRole('link', { name: 'People', exact: true })).toHaveAttribute(
    'aria-current',
    'page',
  );
  // A former page name still finds its settings, now on Agents and models.
  await settingsNav
    .getByRole('searchbox', { name: 'Search settings', exact: true })
    .fill('model routing');
  await settingsMain.getByRole('link', { name: /^Model routing/ }).click();
  await expect(page).toHaveURL(new URL('/settings/agents', baseUrl).href);
  await expect(
    settingsNav.getByRole('link', { name: 'Agents and models', exact: true }),
  ).toHaveAttribute('aria-current', 'page');

  step('log out and visit a protected URL');
  await button(settingsNav, 'Back').click();
  // Back leaves Settings for the page it was opened from.
  await expect(page).toHaveURL(entryUrl);
  await nav.getByRole('button', { name: /^Account: / }).click();
  await button(page.getByRole('dialog', { name: 'Account', exact: true }), 'Log out').click();
  const loginHeading = page.getByRole('heading', { name: 'Log in', exact: true });
  await expect(loginHeading).toBeVisible();
  await page.goto(sessionUrl);
  await expect(page).toHaveURL(/\/login\?redirect=/);
  await expect(loginHeading).toBeVisible();
  await page.close();
}

async function mobile() {
  step('mobile login and start a chat with the first prompt');
  const page = await openPage({ width: 390, height: 844 }, true);
  await login(page, password);
  await expect(page.getByRole('heading', { name: 'Sessions', exact: true })).toBeVisible();
  await startChat(page, button(page.getByRole('banner'), 'New session'), mobilePrompt);
  const main = page.getByRole('main');
  await expect(main.getByText(/^Agent ready/)).toBeVisible({ timeout: 180_000 });
  await expect(userBubble(main, mobilePrompt)).toHaveCount(1);
  await page.getByRole('link', { name: 'Back to sessions' }).click();

  step('open the mobile drawer and select the session');
  await button(page, 'Open navigation').click();
  const drawer = page.getByRole('dialog', { name: 'Navigation' });
  await sessionLink(drawer, mobilePrompt).click();
  await expect(drawer).toBeHidden();
  await expect(main.getByRole('heading', { name: mobilePrompt, exact: true })).toBeVisible();
  await expect(userBubble(main, mobilePrompt)).toHaveCount(1);

  step('finish the first turn and open the mobile Info sheet');
  await button(permission(main), 'Allow').click();
  await expect(main.getByText(summary)).toHaveCount(1);
  await expect(button(main, 'Stop')).toBeHidden();
  await button(page, 'Show the session panel').click();
  const sheet = page.getByRole('dialog', { name: 'Session panel' });
  await sheet.getByRole('tab', { name: 'Info', exact: true }).click();
  // The status in the session's facts (Activity names the state too).
  const sheetFacts = sheet
    .getByRole('tabpanel', { name: 'Info', exact: true })
    .getByRole('region', { name: 'Session', exact: true });
  await expect(text(sheetFacts, 'Idle')).toBeVisible();
  await button(sheet, 'Close').click();
  await expect(sheet).toBeHidden();
}

try {
  if (!baseUrl || !diagnostics || !email || !password)
    throw new Error('Run via scripts/e2e.sh --ui');
  const { chromium } = requireWeb('playwright');
  expect = requireWeb('playwright/test').expect.configure({ timeout: 30_000 });
  browser = await chromium.launch();
  await desktop();
  await mobile();
  console.log('e2e ui: PASSED');
} catch (error) {
  const redact = (message) => (password ? message.replaceAll(password, '[redacted]') : message);
  const failure = redact(`Failed step: ${currentStep}\n${error.stack ?? error}\n`);
  console.error(failure);
  process.exitCode = 1;
  if (diagnostics) {
    if (page && !page.isClosed()) {
      try {
        await page.screenshot({ path: join(diagnostics, 'failure.png'), timeout: 5_000 });
      } catch (screenshotError) {
        consoleLines.push(`Screenshot failed: ${screenshotError.message}`);
      }
    }
    await writeFile(
      join(diagnostics, 'console.log'),
      failure + redact(consoleLines.join('\n')) + '\n',
    );
  }
} finally {
  await browser?.close();
}
