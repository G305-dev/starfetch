import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import { investorBodyParsers } from './common/http/body-parsers';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { TransformResponseInterceptor } from './common/interceptors/transform-response.interceptor';
import { requestIdMiddleware } from './common/middleware/request-id.middleware';
import { adminRawBodyMiddleware } from './modules/admin/core/admin-request';

/**
 * Shared application wiring used by both src/main.ts (runtime) and
 * test/*.e2e-spec.ts so the foundation is exercised exactly as deployed.
 */
export function configureApp(app: INestApplication): void {
  const config = app.get(ConfigService);

  // Request/correlation ID for EVERY incoming request — registered at root
  // level, before the /api/v1 prefix, so "/" and unknown routes are covered.
  app.use(requestIdMiddleware);

  // Foundation HTTP security headers.
  app.use(helmet());

  // Admin paths only: keep the exact signed body bytes (64 KiB cap) and parse
  // JSON locally. Mounted before the investor parsers, which then skip these
  // requests; investor requests never reach this middleware.
  const apiPrefix = (config.get<string>('api.prefix') ?? 'api/v1').replace(/^\/+|\/+$/g, '');
  app.use(`/${apiPrefix}/admin`, adminRawBodyMiddleware);

  // Request body limits (JSON + urlencoded).
  // Parser errors become fixed 400/413/415 envelopes without echoing body content (F-DEP-01).
  for (const parser of investorBodyParsers()) app.use(parser);

  // Cookie parsing (refresh/CSRF cookies are set by the auth transport layer).
  app.use(cookieParser());

  // CORS — browser clients only; explicit allowlist, credentials enabled only
  // when an allowlist exists, and NEVER reflected as "*".
  const origins = config.get<string[]>('cors.origins') ?? [];
  app.enableCors({
    origin: origins.length > 0 ? origins : false,
    credentials: origins.length > 0,
    maxAge: 600,
  });

  // Versioned API prefix: /api/v1
  app.setGlobalPrefix(config.get<string>('api.prefix') ?? 'api/v1');

  // Global validation boundary: reject unexpected fields, transform DTO input.
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  // Centralized safe error envelope + request-ID propagation.
  app.useGlobalFilters(new AllExceptionsFilter());
  app.useGlobalInterceptors(new TransformResponseInterceptor());
}
