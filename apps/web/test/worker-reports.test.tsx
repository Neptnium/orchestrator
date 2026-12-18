// @vitest-environment jsdom
import { parseSessionEvent } from '@app/protocol';
import { afterEach, expect, it } from 'vitest';
import { WorkerReportHistory } from '../src/features/session/panels/info/WorkerReport';
import { cleanup, render } from './dom';
import { reportFixtures } from './fixtures/v2/shared/worker-reports';

afterEach(cleanup);

it('shows reports newest first with direct PR links and one row per receipt', () => {
  const events = reportFixtures.map(({ createdAt: ts, ...payload }, index) =>
    parseSessionEvent({ seq: index + 1, ts, type: 'worker.report', payload }),
  );
  const duplicate = { ...events[0]!, seq: events.length + 1 };
  const { container } = render(<WorkerReportHistory events={[...events, duplicate]} />);
  const rows = [...container.querySelectorAll('li')];
  expect(rows).toHaveLength(reportFixtures.length);
  expect(rows[0]?.textContent).toContain('Done');
  expect(rows.at(-1)?.textContent).toContain('Checkpoint');
  expect(rows[0]?.querySelector('a')?.href).toBe(reportFixtures.at(-1)?.prUrl);
});

it('distinguishes reports loading from an empty history', () => {
  const { container, rerender } = render(<WorkerReportHistory events={null} />);
  expect(container.querySelector('[role="status"]')?.textContent).toContain('Loading');
  rerender(<WorkerReportHistory events={[]} />);
  expect(container.textContent).toContain('No reports yet');
  expect(container.querySelector('[role="status"]')).toBeNull();
});
