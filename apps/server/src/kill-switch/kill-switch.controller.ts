import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import {
  EngageKillSwitchRequestSchema,
  IdSchema,
  type KillSwitchImpact,
  type KillSwitchState,
  type Me,
} from '@app/protocol';
import type { Request } from 'express';
import { AuditService } from '../audit/audit.service.js';
import { BodylessMutation, CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { KillSwitchService } from './kill-switch.service.js';

/**
 * The organization kill switch. Every member reads it (the banner); owners,
 * admins and the instance admin engage and lift it (`ROUTE_ACCESS`).
 */
@Controller('api/organizations/:id/kill-switch')
export class KillSwitchController {
  constructor(
    @Inject(KillSwitchService) private readonly killSwitch: KillSwitchService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Reads the organization's kill switch.
   * @param id - Organization id.
   * @returns Its state.
   */
  @Get()
  @Header('Cache-Control', 'no-store')
  state(@Param('id') id: string): Promise<KillSwitchState> {
    return this.killSwitch.state(parseInput(IdSchema, id));
  }

  /**
   * Counts what engaging the kill switch would stop now.
   * @param id - Organization id.
   * @returns Running turns, live sandboxes and active automations.
   */
  @Get('impact')
  @Header('Cache-Control', 'no-store')
  impact(@Param('id') id: string): Promise<KillSwitchImpact> {
    return this.killSwitch.impact(parseInput(IdSchema, id));
  }

  /**
   * Engages the kill switch: every agent of the organization stops.
   * @param id - Organization id.
   * @param user - Admin engaging it.
   * @param body - Typed organization name and optional reason.
   * @param request - HTTP request, for the audit origin.
   * @returns The state after the change.
   * @throws HttpException 400 when the typed name does not match.
   */
  @Post()
  @HttpCode(200)
  engage(
    @Param('id') id: string,
    @CurrentUser() user: Me,
    @Body() body: unknown,
    @Req() request: Request,
  ): Promise<KillSwitchState> {
    return this.killSwitch.engage(
      user,
      parseInput(IdSchema, id),
      parseInput(EngageKillSwitchRequestSchema, body),
      this.audit.origin(request),
    );
  }

  /**
   * Lifts the kill switch: new turns are admitted again, nothing restarts.
   * @param id - Organization id.
   * @param user - Admin lifting it.
   * @param request - HTTP request, for the audit origin.
   * @returns The state after the change.
   */
  @Delete()
  @BodylessMutation()
  @HttpCode(200)
  lift(
    @Param('id') id: string,
    @CurrentUser() user: Me,
    @Req() request: Request,
  ): Promise<KillSwitchState> {
    return this.killSwitch.lift(user, parseInput(IdSchema, id), this.audit.origin(request));
  }
}
