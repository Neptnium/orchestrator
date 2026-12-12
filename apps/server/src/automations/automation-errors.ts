import { HttpException, HttpStatus } from '@nestjs/common';
import {
  AUTOMATION_ERROR_HTTP_STATUS,
  type AutomationApiError,
  type AutomationErrorCode,
} from '@app/protocol';

const messages: Record<AutomationErrorCode, string> = {
  limit_reached: 'Project automation limit reached',
  run_in_progress: 'An automation run is already in progress',
  run_too_soon: 'The minimum interval since the last automation start has not elapsed',
  project_archived: 'Project is archived',
  invalid_schedule: 'The scheduler refused this schedule',
};

/**
 * Builds a protocol automation error response.
 * @param code - The reason and corresponding HTTP status.
 * @returns The matching HTTP exception.
 */
export function automationError(code: AutomationErrorCode): HttpException {
  const statusCode = AUTOMATION_ERROR_HTTP_STATUS[code];
  const body: AutomationApiError = {
    code,
    statusCode,
    error: HttpStatus[statusCode] ?? code,
    message: messages[code],
  };
  return new HttpException(body, statusCode);
}
