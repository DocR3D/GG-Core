import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import * as bodyParser from 'body-parser';
import { json, urlencoded, static as serveStatic } from 'express';
import type { NextFunction, Request, Response } from 'express';
import type { NestExpressApplication } from '@nestjs/platform-express';
import * as path from 'path';
import { AuthMiddleware } from './adapters/http/auth/auth.middleware';
import { parseTrustProxy } from './trust-proxy';
import { installAuthBodyParsers } from './adapters/http/auth/auth-body-parsers';
import { mountApiDocs } from './adapters/http/docs/api-docs';
import { applyGlobalPrefix } from './global-prefix';
import { createValidationPipe } from './adapters/http/validation/validation-pipe';
import { assertStartupAllowed } from './startup-checks';
import { modeGate } from './adapters/http/mode-gate';

async function bootstrap() {
  // refuses to start with a setting the mode does not allow (the authentication switched off outside dev)
  assertStartupAllowed();

  const app = await NestFactory.create<NestExpressApplication>(AppModule, { logger: ['log','error','warn','debug','verbose'] });

  // Only explicitly trusted proxies may supply the client address used by auth throttling.
  app.set('trust proxy', parseTrustProxy(process.env.TRUST_PROXY));

  // What the mode closes (the Sandbox in prod), before any parser or access rule sees the request
  app.use(modeGate());

  // ✅ 1) TEXTE brut UNIQUEMENT pour /cs2/logs (d’abord)
  app.use('/cs2/logs', bodyParser.text({ type: () => true, limit: '2mb' }));

  // ❗ 2) Parsers globaux pour /api et /sandbox
  app.use('/api', json({ limit: '1mb' }));
  app.use('/api', urlencoded({ extended: true }));
  app.use('/sandbox', json({ limit: '15mb' }));
  app.use('/sandbox', urlencoded({ extended: true, limit: '15mb' }));
  installAuthBodyParsers(app);
  app.use('/veto', json({ limit: '16kb' }));
  app.use('/veto', urlencoded({ extended: false, limit: '16kb' })); // veto forms

  // Stylesheets and font of the server-rendered pages, served locally: no CDN (LAN-first). Our own CSS is
  // revalidated on every load (no maxAge) so a design change shows up on refresh.
  app.use('/assets', serveStatic(path.join(process.cwd(), 'node_modules/@picocss/pico/css'), { index: false, maxAge: '1d' }));
  app.use('/assets/css', serveStatic(path.join(process.cwd(), 'public/css'), { index: false }));
  app.use('/assets/fonts', serveStatic(path.join(process.cwd(), 'node_modules/@fontsource/poppins/files'), { index: false, maxAge: '30d' }));
  app.use('/uploads', serveStatic(path.join(process.cwd(), 'public/uploads'), { index: false, maxAge: '7d' }));

  // Access rules for EVERY request, at the Express level: a Nest module middleware would only cover the
  // /api-prefixed routes, not /sandbox, /view, /login, /auth (excluded from the prefix below)
  const access = app.get(AuthMiddleware);
  app.use((req: Request, res: Response, next: NextFunction) => access.use(req, res, next));

  // 3) Prefix global /api en excluant /cs2/logs et /sandbox (shared with the OpenAPI export)
  applyGlobalPrefix(app);

  // Inputs of the routes that have a described class (DTO with class-validator rules): GG_VALIDATION = tolerant (default,
  // logs what it would refuse; the default in dev), strict (400; the default in rec and prod) or off
  const validation = createValidationPipe();
  if (validation) app.useGlobalPipes(validation);

  // API documentation (Swagger UI), outside the prod mode, admins only: after the prefix, the document lists the real paths
  if (mountApiDocs(app)) console.log('[docs] API documentation on /api/docs (admins only)');

  // CORS REST : origines autorisées via CORS_ORIGIN (liste séparée par des virgules). Le front React est servi par
  // ce même serveur (même origine) : utile seulement pour un client externe.
  const corsOrigins = (process.env.CORS_ORIGIN || 'http://localhost:3000')
    .split(',').map((o) => o.trim()).filter(Boolean);
  app.enableCors({ origin: corsOrigins, credentials: true });
  await app.listen(8081);
}

bootstrap().catch((e) => {
  console.error('backend failed to start', e);
  process.exit(1);
});
