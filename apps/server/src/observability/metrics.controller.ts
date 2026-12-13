import {
  Controller,
  Get,
  Headers,
  Inject,
  NotFoundException,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import type { Response } from 'express';
import { Public } from '../auth/auth.guard.js';
import { MetricsEndpoint } from './metrics-endpoint.js';

/**
 * `GET /api/metrics`: the Prometheus metrics on the main listener, for a
 * scraper holding `ORCH_METRICS_TOKEN`.
 *
 * @remarks
 * Public to the login guard (a scraper has no login), protected by the
 * bearer token instead. Without a token configured the route answers 404,
 * as if it did not exist: metrics are never public by default.
 */
@Controller('api/metrics')
export class MetricsController {
  constructor(@Inject(MetricsEndpoint) private readonly endpoint: MetricsEndpoint) {}

  /**
   * Serves the metrics.
   *
   * @param authorization - The `Authorization` header.
   * @param response - Express response, for the Prometheus content type.
   * @returns The metrics text.
   * @throws NotFoundException when no token is configured.
   * @throws UnauthorizedException when the token is missing or wrong.
   */
  @Public()
  @Get()
  async metrics(
    @Headers('authorization') authorization: string | undefined,
    @Res({ passthrough: true }) response: Response,
  ): Promise<string> {
    if (!this.endpoint.servedOnMainListener()) throw new NotFoundException();
    if (!this.endpoint.authorized(authorization)) {
      response.setHeader('WWW-Authenticate', 'Bearer');
      throw new UnauthorizedException();
    }
    const { contentType, body } = await this.endpoint.render();
    response.setHeader('Content-Type', contentType);
    response.setHeader('Cache-Control', 'no-store');
    return body;
  }
}
