import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Patch,
  Post,
} from '@nestjs/common';
import {
  type CommandAccepted,
  IdSchema,
  type Me,
  RequestReviewRequestSchema,
  type ReviewRun,
  type SessionReviews,
  UpdateReviewRequestSchema,
} from '@app/protocol';
import { BodylessMutation, CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { ReviewsService } from './reviews.service.js';

/** Owner-scoped review lifecycle and history routes. */
@Controller('api')
export class ReviewsController {
  constructor(@Inject(ReviewsService) private readonly reviews: ReviewsService) {}

  /**
   * Requests a built-in review of the current head.
   * @param user - Authenticated user.
   * @param id - Session id.
   * @param body - Per-run request options.
   * @returns The stored review.
   */
  @Post('sessions/:id/reviews')
  request(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<ReviewRun> {
    return this.reviews.request(
      user,
      parseInput(IdSchema, id),
      parseInput(RequestReviewRequestSchema, body),
    );
  }

  /**
   * Lists the review history of a worker or reviewer.
   * @param user - Authenticated user.
   * @param id - Session id.
   * @returns Reviewer and recent run snapshots.
   */
  @Get('sessions/:id/reviews')
  async list(@CurrentUser() user: Me, @Param('id') id: string): Promise<SessionReviews> {
    const snapshot = await this.reviews.read(user, parseInput(IdSchema, id));
    if (snapshot === null) throw new NotFoundException('Session not found');
    return snapshot;
  }

  /**
   * Cancels an active review.
   * @param user - Authenticated user.
   * @param id - Review id.
   * @returns The cancelled review.
   */
  @Post('reviews/:id/cancel')
  @HttpCode(200)
  @BodylessMutation()
  cancel(@CurrentUser() user: Me, @Param('id') id: string): Promise<ReviewRun> {
    return this.reviews.cancel(user, parseInput(IdSchema, id));
  }

  /**
   * Queues the completed review's comments for the worker.
   * @param user - Authenticated user.
   * @param id - Review id.
   * @returns The accepted command receipt.
   */
  @Post('reviews/:id/deliver')
  @HttpCode(202)
  @BodylessMutation()
  deliver(@CurrentUser() user: Me, @Param('id') id: string): Promise<CommandAccepted> {
    return this.reviews.deliver(user, parseInput(IdSchema, id));
  }

  /**
   * Archives or restores a final review.
   * @param user - Authenticated user.
   * @param id - Review id.
   * @param body - Requested archive state.
   * @returns The updated run.
   */
  @Patch('reviews/:id')
  update(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<ReviewRun> {
    return this.reviews.update(
      user,
      parseInput(IdSchema, id),
      parseInput(UpdateReviewRequestSchema, body),
    );
  }
}
