import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  jsonBodyLimit,
  rejectRequest,
  requestLimits,
  requestPath,
  uploadPath,
} from './request-limits';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import helmet from 'helmet';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { appleConfigured } from './community/better-auth';
import { Billing } from './community/billing';
import { AuthService, type SessionRequest } from './community/auth.service';
import { logRequest, SafeHttpErrors } from './request-logging';
import { setupSwagger } from './docs/swagger';

/** Shared by production startup and HTTP integration tests. */
export function configureApp(app: INestApplication): void {
  const config = app.get(ConfigService);
  const origin = config.getOrThrow<string>('FRONTEND_ORIGIN');
  app.use(logRequest);
  app.useGlobalFilters(new SafeHttpErrors(app.getHttpAdapter()));
  app.use(helmet());
  if (
    config.get('NODE_ENV') !== 'production' &&
    config.get<boolean>('SWAGGER_ENABLED')
  )
    setupSwagger(app, origin);
  const express = app as NestExpressApplication;
  const proxies = config
    .get<string>('TRUST_PROXY')
    ?.split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  if (proxies?.length) express.set('trust proxy', proxies);
  app.enableCors({ origin });
  app.use(requestLimits(app.getHttpServer() as Server));
  const billing = app.get(Billing);
  app.use(
    async (
      req: IncomingMessage,
      res: ServerResponse,
      next: (err?: unknown) => void,
    ) => {
      if (req.method !== 'POST' || req.url !== '/api/billing/webhook')
        return next();
      try {
        const chunks: Buffer[] = [];
        let length = 0;
        for await (const chunk of req) {
          length += chunk.length;
          if (length > jsonBodyLimit)
            return rejectRequest(res, 413, 'Payload too large.');
          chunks.push(chunk);
        }
        await billing.webhook(
          Buffer.concat(chunks),
          String(req.headers['x-razorpay-signature'] ?? ''),
        );
        res.writeHead(204).end();
      } catch (error) {
        next(error);
      }
    },
  );
  // Non-simple requests plus CORS and Fetch Metadata reject cross-site form submissions.
  app.use(
    (
      request: {
        url?: string;
        method: string;
        headers: Record<string, string | string[] | undefined>;
      },
      response: {
        setHeader: ServerResponse['setHeader'];
        status: (code: number) => { json: (body: object) => void };
      },
      next: () => void,
    ) => {
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader(
        'Permissions-Policy',
        'camera=(self), microphone=(), geolocation=(self)',
      );
      // Apple returns a cross-site form. Better Auth redirects it to a GET
      // and validates the state cookie before exchanging any authorization code.
      if (
        appleConfigured() &&
        request.method === 'POST' &&
        request.url === '/api/auth/callback/apple' &&
        request.headers.origin === 'https://appleid.apple.com' &&
        /^application\/x-www-form-urlencoded(?:;|$)/i.test(
          String(request.headers['content-type']),
        )
      ) {
        next();
        return;
      }
      if (
        ['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method) &&
        (request.headers['x-earth-client'] !== 'web' ||
          request.headers['sec-fetch-site'] === 'cross-site' ||
          (request.headers.origin !== undefined &&
            request.headers.origin !== origin))
      ) {
        response.status(403).json({
          message: 'This request must come from the application.',
          statusCode: 403,
        });
        return;
      }
      next();
    },
  );

  const auth = app.get(AuthService);
  let activeUploads = 0;
  // Registered before Nest's JSON parser: Better Auth owns its request stream.
  app.use(
    async (
      request: IncomingMessage & SessionRequest & { ip?: string },
      response: ServerResponse,
      next: (error?: unknown) => void,
    ) => {
      try {
        request.headers['x-earth-client-ip'] =
          request.ip || request.socket.remoteAddress;
        const path = requestPath(request.url);
        const normalizedPath = path.toLowerCase().replace(/\/$/, '');
        if (
          ['/api/health', '/api/health/live', '/api/health/ready'].includes(
            normalizedPath,
          )
        ) {
          next();
          return;
        }
        if (normalizedPath.startsWith('/api/auth/')) {
          const native =
            (normalizedPath === '/api/auth/sign-in/social' &&
              request.method === 'POST') ||
            (appleConfigured() &&
              normalizedPath === '/api/auth/callback/apple' &&
              (request.method === 'POST' || request.method === 'GET')) ||
            (normalizedPath === '/api/auth/callback/google' &&
              request.method === 'GET');
          if (native) {
            await auth.initialize();
            await auth.handler(request, response);
            return;
          }
          if (
            ![
              'register',
              'signup/verify',
              'login',
              'login/code',
              'code',
              'recover',
              'config',
              'me',
              'logout',
              'location',
              'google/config',
              'social/config',
              'social/challenge',
              'social/ios',
            ].includes(normalizedPath.slice('/api/auth/'.length))
          ) {
            rejectRequest(response, 404, 'Auth endpoint not found.');
            return;
          }
        }
        await auth.resolve(request);
        if (request.method === 'POST' && uploadPath.test(path)) {
          if (!request.authUser) {
            rejectRequest(response, 401, 'Sign in to upload a photo.');
            return;
          }
          if (activeUploads >= 4) {
            response.setHeader('Retry-After', '3');
            rejectRequest(
              response,
              503,
              'Photo processing is busy. Try again shortly.',
            );
            return;
          }
          ++activeUploads;
          const release = () => {
            --activeUploads;
            response.off('finish', release);
            response.off('close', release);
          };
          response.once('finish', release);
          response.once('close', release);
        }
        next();
      } catch (error) {
        next(error);
      }
    },
  );
  express.useBodyParser('json', { limit: jsonBodyLimit, inflate: false });
  express.useBodyParser('urlencoded', {
    limit: jsonBodyLimit,
    inflate: false,
    extended: false,
    parameterLimit: 32,
  });
  app.setGlobalPrefix('api');
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  app.enableShutdownHooks();
}
