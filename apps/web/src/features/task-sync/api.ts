import {
  TaskSyncItemSchema,
  TaskSyncOverviewSchema,
  TaskSyncRuleSchema,
  taskSyncItemRetryPath,
  taskSyncPath,
  taskSyncRuleSyncPath,
  taskSyncRulesPath,
  type CreateTaskSyncRuleInput,
  type UpdateTaskSyncRuleInput,
} from '@app/protocol';
import { apiJson, apiVoid } from '../../lib/http';

/**
 * Query key of a project's Task Sync page.
 * @param projectId - Project id.
 * @returns The key.
 */
export function taskSyncKey(projectId: string) {
  return ['task-sync', projectId] as const;
}

/**
 * Reads a project's tracker, rules and latest synced issues.
 * @param projectId - Project id.
 * @returns The validated overview.
 */
export function fetchTaskSync(projectId: string) {
  return apiJson('GET', taskSyncPath(projectId), TaskSyncOverviewSchema);
}

/**
 * Creates a rule.
 * @param projectId - Project id.
 * @param input - The rule.
 * @returns The created rule.
 */
export function createTaskSyncRule(projectId: string, input: CreateTaskSyncRuleInput) {
  return apiJson('POST', taskSyncRulesPath(projectId), TaskSyncRuleSchema, input);
}

/**
 * Changes a rule.
 * @param projectId - Project id.
 * @param ruleId - Rule id.
 * @param input - Fields to change.
 * @returns The updated rule.
 */
export function updateTaskSyncRule(
  projectId: string,
  ruleId: string,
  input: UpdateTaskSyncRuleInput,
) {
  return apiJson('PATCH', taskSyncRulesPath(projectId, ruleId), TaskSyncRuleSchema, input);
}

/**
 * Deletes a rule; the sessions it started stay.
 * @param projectId - Project id.
 * @param ruleId - Rule id.
 * @returns When deleted.
 */
export function deleteTaskSyncRule(projectId: string, ruleId: string) {
  return apiVoid('DELETE', taskSyncRulesPath(projectId, ruleId));
}

/**
 * Polls a rule now.
 * @param projectId - Project id.
 * @param ruleId - Rule id.
 * @returns The rule after the poll.
 */
export function syncTaskSyncRule(projectId: string, ruleId: string) {
  return apiJson('POST', taskSyncRuleSyncPath(projectId, ruleId), TaskSyncRuleSchema);
}

/**
 * Retries a synced issue's session or write-back.
 * @param projectId - Project id.
 * @param itemId - Synced issue id.
 * @returns The synced issue after the retry.
 */
export function retryTaskSyncItem(projectId: string, itemId: string) {
  return apiJson('POST', taskSyncItemRetryPath(projectId, itemId), TaskSyncItemSchema);
}
