import { randomUUID } from 'node:crypto';
import {
  Catch,
  HttpException,
  InternalServerErrorException,
  Logger,
  type ArgumentsHost,
} from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { SessionRequest } from './community/auth.service';
import { requestPath } from './request-limits';

type Request = IncomingMessage & SessionRequest & { route?: { path?: string } };
const logger = new Logger('HTTP');
const nativeRoutes = new Set([
  '/api/billing/webhook',
  '/api/auth/sign-in/social',
  '/api/auth/callback/google',
]);

export function logRequest(
  request: Request,
  response: ServerResponse,
  next: () => void,
) {
  const requestId = randomUUID();
  request.requestId = requestId;
  response.setHeader('X-Request-ID', requestId);
  const start = performance.now();
  const path = requestPath(request.url);
  const log = (aborted: boolean) => {
    const route =
      request.route?.path || (nativeRoutes.has(path) ? path : 'unmatched');
    const status = aborted ? 499 : response.statusCode;
    if (status < 400 && path === '/api/health') return;
    const oauthFailed =
      route === '/api/auth/callback/google' &&
      String(response.getHeader('Location') ?? '').includes(
        'google_auth=failed',
      );
    const event = {
      event: 'http.request',
      requestId,
      method: request.method,
      route,
      status,
      ...(oauthFailed && { outcome: 'oauth_failed' }),
      durationMs: Math.round((performance.now() - start) * 10) / 10,
    };
    if (status >= 500) logger.error(event);
    else if (status >= 400 || oauthFailed) logger.warn(event);
    else logger.log(event);
  };
  response.once('finish', () => log(false));
  response.once('close', () => {
    if (!response.writableFinished) log(true);
  });
  next();
}

@Catch()
export class SafeHttpErrors extends BaseExceptionFilter {
  override catch(exception: unknown, host: ArgumentsHost) {
    if (exception instanceof HttpException) {
      super.catch(exception, host);
      return;
    }
    const status =
      exception && typeof exception === 'object' && 'statusCode' in exception
        ? exception.statusCode
        : undefined;
    if (
      typeof status === 'number' &&
      Number.isInteger(status) &&
      status >= 400 &&
      status < 500
    ) {
      super.catch(
        new HttpException('The request could not be processed.', status),
        host,
      );
      return;
    }
    const request = host.switchToHttp().getRequest<Request>();
    const code =
      exception && typeof exception === 'object' && 'code' in exception
        ? exception.code
        : undefined;
    logger.error({
      event: 'http.exception',
      requestId: request.requestId,
      code:
        typeof code === 'string' &&
        /^(?:ERR_|SQLITE_)[A-Z0-9_]{1,60}$/.test(code)
          ? code
          : undefined,
    });
    super.catch(new InternalServerErrorException(), host);
  }
}
