import type { UsageInsights } from '@app/protocol';
import { useMemo } from 'react';
import { chartColumns, formatTokens, formatUsd, niceMax, stackLabel } from './model';

/** Colours of the stacks in legend order; `other` is always muted. */
const STACK_COLORS = [
  'var(--color-blue)',
  'var(--color-violet)',
  'var(--color-green)',
  'var(--color-orange)',
  'var(--color-pink)',
  'var(--color-red)',
  'var(--color-ink-2)',
] as const;

/**
 * Picks the colour of a stack.
 * @param key - Stack key.
 * @param index - Position in the legend.
 * @returns A CSS colour.
 */
export function stackColor(key: string, index: number): string {
  return key === 'other'
    ? 'var(--color-ink-4)'
    : (STACK_COLORS[index % STACK_COLORS.length] ?? 'var(--color-blue)');
}

/** Props of {@link UsageChart}. */
export interface UsageChartProps {
  insights: Pick<UsageInsights, 'buckets' | 'stacks' | 'series' | 'granularity' | 'stackBy'>;
  metric: 'tokens' | 'usd';
}

const HEIGHT = 160;

/**
 * Stacked columns of usage per hour or day, in plain SVG.
 *
 * @remarks
 * Each column carries a native tooltip; a visually hidden table gives
 * screen readers the same numbers.
 *
 * @param props - The series and the plotted metric.
 * @returns The chart with its legend and axis.
 */
export function UsageChart({ insights, metric }: UsageChartProps) {
  const { columns, max } = useMemo(() => chartColumns(insights, metric), [insights, metric]);
  const top = niceMax(max);
  const format = (value: number) => (metric === 'usd' ? formatUsd(value) : formatTokens(value));
  const labels = new Map(
    insights.stacks.map(({ key, label }) => [key, stackLabel(insights.stackBy, key, label)]),
  );
  const colors = new Map(insights.stacks.map(({ key }, index) => [key, stackColor(key, index)]));
  const every = Math.max(1, Math.ceil(columns.length / 8));
  const width = Math.max(columns.length, 1) * 10;

  return (
    <figure className="m-0 flex flex-col gap-3">
      {insights.stacks.length > 0 && (
        <ul className="m-0 flex list-none flex-wrap gap-x-4 gap-y-1 p-0 text-meta text-ink-2">
          {insights.stacks.map(({ key }) => (
            <li key={key} className="flex min-w-0 items-center gap-1.5">
              <span
                aria-hidden="true"
                className="size-2 shrink-0 rounded-[2px]"
                style={{ background: colors.get(key) }}
              />
              <span className="clip max-w-48">{labels.get(key)}</span>
            </li>
          ))}
        </ul>
      )}
      <div className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2">
        <div
          aria-hidden="true"
          className="flex flex-col justify-between text-right text-meta text-ink-4 tabular-nums"
          style={{ height: HEIGHT }}
        >
          <span>{format(top)}</span>
          <span>{format(top / 2)}</span>
          <span>0</span>
        </div>
        <div className="relative" style={{ height: HEIGHT }}>
          <div aria-hidden="true" className="absolute inset-0 flex flex-col justify-between">
            <span className="border-t border-line" />
            <span className="border-t border-dashed border-line" />
            <span className="border-t border-line-strong" />
          </div>
          <svg
            role="img"
            aria-label={`Usage per ${insights.granularity}, stacked by ${insights.stackBy}`}
            viewBox={`0 0 ${String(width)} ${String(HEIGHT)}`}
            preserveAspectRatio="none"
            className="absolute inset-0 size-full overflow-visible"
          >
            {columns.map((column, index) => {
              let y = HEIGHT;
              return (
                <g key={column.bucket}>
                  <title>
                    {`${column.label}: ${format(column.total)}${column.segments
                      .filter(({ value }) => value > 0)
                      .map(({ key, value }) => `\n${labels.get(key) ?? key}: ${format(value)}`)
                      .join('')}`}
                  </title>
                  <rect
                    x={index * 10}
                    y={0}
                    width={10}
                    height={HEIGHT}
                    fill="transparent"
                    className="hover:fill-white/4"
                  />
                  {column.segments.map(({ key, value }) => {
                    if (value <= 0) return null;
                    const height = (value / top) * HEIGHT;
                    y -= height;
                    return (
                      <rect
                        key={key}
                        x={index * 10 + 1.5}
                        y={y}
                        width={7}
                        height={Math.max(height, 0.5)}
                        fill={colors.get(key)}
                      />
                    );
                  })}
                </g>
              );
            })}
          </svg>
        </div>
        <span />
        <div aria-hidden="true" className="flex text-meta text-ink-4">
          {columns.map((column, index) => (
            <span key={column.bucket} className="min-w-0 flex-1 overflow-visible text-center">
              {index % every === 0 ? (
                <span className="whitespace-nowrap">{column.label}</span>
              ) : null}
            </span>
          ))}
        </div>
      </div>
      <table className="v2-sr-only">
        <caption>Usage per {insights.granularity}</caption>
        <thead>
          <tr>
            <th scope="col">Period</th>
            {insights.stacks.map(({ key }) => (
              <th key={key} scope="col">
                {labels.get(key)}
              </th>
            ))}
            <th scope="col">Total</th>
          </tr>
        </thead>
        <tbody>
          {columns
            .filter(({ total }) => total > 0)
            .map((column) => (
              <tr key={column.bucket}>
                <th scope="row">{column.label}</th>
                {column.segments.map(({ key, value }) => (
                  <td key={key}>{format(value)}</td>
                ))}
                <td>{format(column.total)}</td>
              </tr>
            ))}
        </tbody>
      </table>
    </figure>
  );
}
