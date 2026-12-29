import express, { type NextFunction, type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';

import { AuthService } from './auth.js';
import type { Database } from './database.js';
import { SyncService } from './sync.js';

const credentials = z.object({
  email: z.string().trim().toLowerCase().max(254).pipe(z.email()),
  password: z.string().min(10).max(128),
});

const pullQuery = z.object({
  cursor: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

const pushBody = z.object({
  changes: z
    .array(
      z.object({
        id: z.uuid(),
        title: z.string().max(200),
        body: z.string().max(20_000),
        deleted: z.boolean().default(false),
        baseRevision: z.number().int().min(0),
      }),
    )
    .min(1)
    .max(100),
});

export interface AppOptions {
  authRequestsPerMinute?: number;
}

export function createApp(db: Database, { authRequestsPerMinute = 10 }: AppOptions = {}) {
  const auth = new AuthService(db);
  const sync = new SyncService(db);
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '3mb' }));

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  const authLimit = rateLimit({
    windowMs: 60_000,
    limit: authRequestsPerMinute,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'too_many_requests' },
  });

  app.post('/auth/register', authLimit, async (req, res) => {
    const { email, password } = credentials.parse(req.body);
    const token = await auth.register(email, password);
    if (token) res.status(201).json({ token });
    else res.status(409).json({ error: 'email_taken' });
  });

  app.post('/auth/login', authLimit, async (req, res) => {
    const { email, password } = credentials.parse(req.body);
    const token = await auth.login(email, password);
    if (token) res.json({ token });
    else res.status(401).json({ error: 'invalid_credentials' });
  });

  const requireUser = (req: Request, res: Response, next: NextFunction) => {
    const token = bearerToken(req);
    const userId = token ? auth.userIdFor(token) : null;
    if (userId === null) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    res.locals.userId = userId;
    next();
  };

  app.post('/auth/logout', requireUser, (req, res) => {
    auth.logout(bearerToken(req)!);
    res.status(204).end();
  });

  app.get('/sync', requireUser, (req, res) => {
    const { cursor, limit } = pullQuery.parse(req.query);
    res.json(sync.changesSince(res.locals.userId, cursor, limit));
  });

  app.post('/sync', requireUser, (req, res) => {
    const { changes } = pushBody.parse(req.body);
    res.json({ results: sync.apply(res.locals.userId, changes) });
  });

  app.use((_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof z.ZodError) {
      const issues = error.issues.map(({ path, message }) => ({ path: path.join('.'), message }));
      res.status(400).json({ error: 'invalid_request', issues });
      return;
    }
    const status = (error as { status?: unknown } | null)?.status;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      res.status(status).json({ error: status === 413 ? 'too_large' : 'invalid_request' });
      return;
    }
    console.error(error);
    res.status(500).json({ error: 'internal_error' });
  });

  return app;
}

function bearerToken(req: Request): string | null {
  return /^Bearer (\S+)$/.exec(req.get('authorization') ?? '')?.[1] ?? null;
}
