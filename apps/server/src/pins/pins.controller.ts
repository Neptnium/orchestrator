import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Patch,
  Put,
  Query,
} from '@nestjs/common';
import {
  type Me,
  OrganizationFilterQuerySchema,
  PinResourceSchema,
  ReorderPinsSchema,
  type SidebarPins,
} from '@app/protocol';
import { BodylessMutation, CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { EVENT_BUS, type EventBus } from '../bus/event-bus.js';
import { organizationError, selectedOrganization } from '../organizations/organization-access.js';
import { PinsService } from './pins.service.js';

function scope(user: Me, query: unknown): string {
  const id = selectedOrganization(
    user,
    parseInput(OrganizationFilterQuerySchema, query).organizationId,
  );
  if (id === null) throw organizationError('not_found');
  return id;
}

/** Organization-scoped personal sidebar pins. */
@Controller('api/pins')
export class PinsController {
  constructor(
    @Inject(PinsService) private readonly pins: PinsService,
    @Inject(EVENT_BUS) private readonly bus: EventBus,
  ) {}

  /**
   * Lists the caller's visible personal pins.
   *
   * @param user - Authenticated caller.
   * @param query - Organization filter.
   * @returns Personal pins and their session summaries.
   */
  @Get()
  @Header('Cache-Control', 'private, no-store')
  list(@CurrentUser() user: Me, @Query() query: unknown): Promise<SidebarPins> {
    return this.pins.list(user.id, scope(user, query));
  }

  /**
   * Pins a visible resource for this caller.
   *
   * @param user - Authenticated caller.
   * @param query - Organization filter.
   * @param params - Resource kind and id.
   * @returns When the pin has been saved.
   */
  @Put(':kind/:id')
  @BodylessMutation()
  @HttpCode(204)
  pin(@CurrentUser() user: Me, @Query() query: unknown, @Param() params: unknown): Promise<void> {
    return this.set(user, query, params, true);
  }

  /**
   * Clears the caller's pin on a visible resource.
   *
   * @param user - Authenticated caller.
   * @param query - Organization filter.
   * @param params - Resource kind and id.
   * @returns When the pin has been removed.
   */
  @Delete(':kind/:id')
  @BodylessMutation()
  @HttpCode(204)
  unpin(@CurrentUser() user: Me, @Query() query: unknown, @Param() params: unknown): Promise<void> {
    return this.set(user, query, params, false);
  }

  /**
   * Reorders the caller's pinned rows in one group.
   *
   * @param user - Authenticated caller.
   * @param query - Organization filter.
   * @param body - Ordered ids and sidebar group.
   * @returns When the order has been saved.
   */
  @Patch('order')
  @HttpCode(204)
  reorder(@CurrentUser() user: Me, @Query() query: unknown, @Body() body: unknown): Promise<void> {
    return this.pins.reorder(user.id, scope(user, query), parseInput(ReorderPinsSchema, body));
  }

  private async set(user: Me, query: unknown, params: unknown, pinned: boolean): Promise<void> {
    const organizationId = scope(user, query);
    const { id, kind } = parseInput(PinResourceSchema, params);
    await this.pins.write(user.id, (tx) =>
      this.pins.setIn(tx, user.id, organizationId, kind, id, pinned),
    );
    if (kind === 'session') this.bus.publish('session.changed', { sessionId: id.toLowerCase() });
  }
}
