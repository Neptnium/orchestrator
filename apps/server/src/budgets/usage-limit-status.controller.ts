import { Controller, Get, Header, Inject, Param } from '@nestjs/common';
import type { Me, UsageLimitStatus } from '@app/protocol';
import { CurrentUser } from '../auth/auth.guard.js';
import { BudgetsService } from './budgets.service.js';

/** Usage limits that apply to a session's next turn, for the composer's warning. */
@Controller('api/sessions/:id/usage-limits')
export class UsageLimitStatusController {
  constructor(@Inject(BudgetsService) private readonly budgets: BudgetsService) {}

  /**
   * Lists the limits at or past their warning threshold for the session's next turn.
   * @param user - Authenticated session reader (checked by the route guard).
   * @param id - Session.
   * @returns Warned and exceeded limits, exceeded first.
   */
  @Get()
  @Header('Cache-Control', 'private, no-store')
  status(@CurrentUser() user: Me, @Param('id') id: string): Promise<UsageLimitStatus> {
    return this.budgets.limitStatus(user, id);
  }
}
