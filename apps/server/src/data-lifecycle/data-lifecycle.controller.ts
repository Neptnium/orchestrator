import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  MethodNotAllowedException,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
  StreamableFile,
} from '@nestjs/common';
import {
  ConfirmDataDeletionSchema,
  DataRetentionSchema,
  type DataDownload,
  type DataExport,
  type DataSettings,
  type Me,
} from '@app/protocol';
import type { Request, Response } from 'express';
import { BodylessMutation, CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { resourceId } from '../organizations/organization-access.js';
import { DataDeletion } from './data-deletion.js';
import { DataExports } from './data-exports.js';
import { LifecycleSettings } from './data-settings.js';

/** Personal and organization lifecycle settings and archive downloads. */
@Controller('api')
export class DataLifecycleController {
  constructor(
    @Inject(LifecycleSettings) private readonly settings: LifecycleSettings,
    @Inject(DataDeletion) private readonly deletion: DataDeletion,
    @Inject(DataExports) private readonly exports: DataExports,
  ) {}

  /**
   * Reads the caller's data settings.
   * @param user - Authenticated account.
   * @returns The account data settings.
   */
  @Get('auth/me/data')
  personal(@CurrentUser() user: Me): Promise<DataSettings> {
    return this.settings.get(user, null);
  }

  /**
   * Reads an organization's data settings.
   * @param user - Authenticated account.
   * @param id - Target organization id.
   * @returns The organization data settings.
   */
  @Get('organizations/:id/data')
  organization(@CurrentUser() user: Me, @Param('id') id: string): Promise<DataSettings> {
    return this.settings.get(user, resourceId(id));
  }

  /**
   * Changes an organization's retention policy.
   * @param user - Authenticated account.
   * @param id - Target organization id.
   * @param body - Request body.
   * @returns A promise that resolves when the policy commits.
   */
  @Put('organizations/:id/data/retention')
  @HttpCode(204)
  retention(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<void> {
    return this.settings.update(user, resourceId(id), parseInput(DataRetentionSchema, body));
  }

  /**
   * Schedules deletion of the caller's account.
   * @param user - Authenticated account.
   * @param body - Request body.
   * @returns A promise that resolves when the deletion is scheduled.
   */
  @Put('auth/me/data/deletion')
  @HttpCode(204)
  deleteAccount(@CurrentUser() user: Me, @Body() body: unknown): Promise<void> {
    parseInput(ConfirmDataDeletionSchema, body);
    return this.deletion.set(user, null, true);
  }

  /**
   * Cancels scheduled account deletion.
   * @param user - Authenticated account.
   * @returns A promise that resolves when the deadline is cleared.
   */
  @Delete('auth/me/data/deletion')
  @BodylessMutation()
  @HttpCode(204)
  cancelAccount(@CurrentUser() user: Me): Promise<void> {
    return this.deletion.set(user, null, false);
  }

  /**
   * Schedules organization deletion.
   * @param user - Authenticated account.
   * @param id - Target organization id.
   * @param body - Request body.
   * @returns A promise that resolves when the deletion is scheduled.
   */
  @Put('organizations/:id/data/deletion')
  @HttpCode(204)
  deleteOrganization(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<void> {
    parseInput(ConfirmDataDeletionSchema, body);
    return this.deletion.set(user, resourceId(id), true);
  }

  /**
   * Cancels scheduled organization deletion.
   * @param user - Authenticated account.
   * @param id - Target organization id.
   * @returns A promise that resolves when the deadline is cleared.
   */
  @Delete('organizations/:id/data/deletion')
  @BodylessMutation()
  @HttpCode(204)
  cancelOrganization(@CurrentUser() user: Me, @Param('id') id: string): Promise<void> {
    return this.deletion.set(user, resourceId(id), false);
  }

  /**
   * Queues a personal archive.
   * @param user - Authenticated account.
   * @returns The account export status.
   */
  @Post('auth/me/data/exports')
  @BodylessMutation()
  @HttpCode(202)
  exportAccount(@CurrentUser() user: Me): Promise<DataExport> {
    return this.exports.request(user, null);
  }

  /**
   * Queues an organization archive.
   * @param user - Authenticated account.
   * @param id - Target organization id.
   * @returns The organization export status.
   */
  @Post('organizations/:id/data/exports')
  @BodylessMutation()
  @HttpCode(202)
  exportOrganization(@CurrentUser() user: Me, @Param('id') id: string): Promise<DataExport> {
    return this.exports.request(user, resourceId(id));
  }

  /**
   * Signs a link to the caller's personal archive.
   * @param user - Authenticated account.
   * @param exportId - Archive id.
   * @returns The signed link and its deadline.
   */
  @Post('auth/me/data/exports/:exportId/link')
  @BodylessMutation()
  @HttpCode(200)
  accountLink(@CurrentUser() user: Me, @Param('exportId') exportId: string): Promise<DataDownload> {
    return this.exports.link(user, null, resourceId(exportId));
  }

  /**
   * Signs a link to the caller's organization archive.
   * @param user - Authenticated account.
   * @param id - Target organization id.
   * @param exportId - Archive id.
   * @returns The signed link and its deadline.
   */
  @Post('organizations/:id/data/exports/:exportId/link')
  @BodylessMutation()
  @HttpCode(200)
  organizationLink(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('exportId') exportId: string,
  ): Promise<DataDownload> {
    return this.exports.link(user, resourceId(id), resourceId(exportId));
  }

  /**
   * Redeems one signed link and streams its archive to the authenticated requester.
   * @param user - Authenticated account.
   * @param exportId - Archive id.
   * @param until - Link expiration in epoch milliseconds.
   * @param signature - Signature supplied by the link.
   * @param request - HTTP request, to reject HEAD redemption.
   * @param response - Response receiving archive and cache headers.
   * @returns The compressed archive as an attachment.
   */
  @Get('auth/me/data/downloads/:exportId')
  async download(
    @CurrentUser() user: Me,
    @Param('exportId') exportId: string,
    @Query('until') until: unknown,
    @Query('signature') signature: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<StreamableFile> {
    if (request.method !== 'GET') throw new MethodNotAllowedException();
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Referrer-Policy', 'no-referrer');
    const archive = await this.exports.download(
      user,
      resourceId(exportId),
      typeof until === 'string' ? Number(until) : NaN,
      typeof signature === 'string' && /^[A-Za-z0-9_-]{43}$/.test(signature) ? signature : '',
    );
    response.once('close', () => archive.stream.destroy());
    archive.stream.once('error', () => response.destroy());
    return new StreamableFile(archive.stream, {
      type: 'application/gzip',
      disposition: 'attachment; filename="data-export.tar.gz"',
      length: archive.length,
    });
  }
}
