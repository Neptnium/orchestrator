import { budgetUsagePath, DEFAULT_BUDGET_SOFT_PERCENT } from '@app/protocol';
import { addBudgetUsage } from '../src/budgets/budget-accounting.js';
import type { Db } from '../src/db/database.js';
import type { ApiClient } from './harness.js';

/**
 * Exhausts a project's budget so subsequent prompts are refused.
 * @param api - Signed-in organization administrator.
 * @param db - Test database.
 * @param projectId - Project to exhaust.
 * @returns A cleanup function that clears the limit.
 */
export async function exhaustProjectBudget(
  api: ApiClient,
  db: Db,
  projectId: string,
): Promise<() => Promise<void>> {
  const { organization_id: organizationId, owner_id: userId } = await db
    .selectFrom('projects')
    .select(['organization_id', 'owner_id'])
    .where('id', '=', projectId)
    .executeTakeFirstOrThrow();
  const path = `${budgetUsagePath(organizationId)}/limits/project/${projectId}`;
  const setLimit = async (monthlyTokens: number | null) => {
    await api.json(
      'PUT',
      path,
      {
        monthlyTokens,
        monthlyUsd: null,
        softPercent: DEFAULT_BUDGET_SOFT_PERCENT,
        concurrentSessions: null,
        concurrentSandboxes: null,
      },
      [204],
    );
  };
  await db.transaction().execute((tx) =>
    addBudgetUsage(
      tx,
      { organizationId, projectId, userId },
      {
        inputTokens: '1',
        outputTokens: '0',
        turns: 0,
        requests: 1,
      },
    ),
  );
  await setLimit(1);
  return () => setLimit(null);
}
