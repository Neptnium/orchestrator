/*
 * The message of the end-to-end test's policy step (scripts/e2e/ui.mjs),
 * kept here so that the same text is drawn before any end-to-end run: by a
 * unit test, and by the screenshot harness under the deployed server's
 * headers (the shot `document-issue-policy`). Plain constants only: the
 * end-to-end script loads this file with Node, without a build.
 */

/** Address the hostile diagram asks for; its frame's policy must refuse it. */
export const POLICY_LEAK_URL = 'https://diagram-leak.invalid/shape.png';

/** First line of the message: how the tests find it. */
export const POLICY_MESSAGE_TITLE = 'Draw this under the policy';

/** Text of the alert, checked once drawn. */
export const POLICY_ALERT_TEXT = 'Checked by the end-to-end test.';

/**
 * An alert, a formula, a diagram that must be drawn, a diagram that asks for
 * a remote image (its request must be refused, and since Mermaid cannot draw
 * a diagram whose image did not load, its source must stay), and an image.
 * Two diagrams on purpose: one diagram cannot both be drawn and be refused.
 */
export const POLICY_MESSAGE = [
  POLICY_MESSAGE_TITLE,
  '',
  '> [!NOTE]',
  `> ${POLICY_ALERT_TEXT}`,
  '',
  'Formula: $E = mc^2$',
  '',
  '```mermaid',
  'flowchart LR',
  '  A[Start] --> B[Drawn]',
  '```',
  '',
  '```mermaid',
  'flowchart LR',
  `  A[Start] --> B@{ img: "${POLICY_LEAK_URL}", label: "shape", w: 40, h: 40 }`,
  '```',
  '',
  '![Picture](https://example.invalid/picture.png)',
].join('\n');
