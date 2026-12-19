import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {resolve} from 'node:path';
import express, {type ErrorRequestHandler} from 'express';
import helmet from 'helmet';
import pg from 'pg';
import {createApi} from './api.js';
import {Auth} from './auth.js';
import {loadConfig} from './config.js';
import {cleanExpiredData, migrate} from './database.js';
import {GameError} from './game.js';
import {HttpError, RequestLimits, notFound} from './http.js';
import {Realtime} from './realtime.js';
import {Rooms} from './rooms.js';

function logError(event: string, error: unknown): void {
  const name = error instanceof Error ? error.name : 'Error';
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  console.error(JSON.stringify({level: 'error', event, name, code}));
}

async function main() {
  const config = loadConfig(process.env);
  const pool = new pg.Pool({
    connectionString: config.DATABASE_URL,
    max: 20,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    statement_timeout: 10_000,
    application_name: 'cericuit',
  });
  pool.on('error', (error) => logError('postgres_pool', error));
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.TRUST_PROXY_HOPS);
  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        connectSrc: ["'self'", config.origin.replace(/^http/, 'ws')],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
        upgradeInsecureRequests: config.secureCookies ? [] : null,
      },
    },
    crossOriginEmbedderPolicy: false,
    referrerPolicy: {policy: 'no-referrer'},
    strictTransportSecurity: config.secureCookies ? {maxAge: 31_536_000} : false,
  }));

  const server = createServer({maxHeaderSize: 16_384, requestTimeout: 20_000, headersTimeout: 10_000}, app);
  const limits = new RequestLimits(pool, config.SESSION_SECRET);
  const auth = new Auth(pool, config, limits);
  const rooms = new Rooms(pool);
  const realtime = new Realtime(pool, server, {origin: config.origin, resolveIdentity: (req) => auth.resolveIdentity(req)});

  async function health(_req: express.Request, res: express.Response) {
    try {
      await pool.query('SELECT 1');
      res.set('Cache-Control', 'no-store').json({ok: true});
    } catch {
      res.set('Cache-Control', 'no-store').status(503).json({ok: false});
    }
  }
  app.get(['/healthz', '/api/health'], health);
  app.use('/api', (req, res, next) => {
    const requestId = randomUUID();
    res.locals.requestId = requestId;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Request-ID', requestId);
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      if ((req.headers.origin && req.headers.origin !== config.origin) || req.headers['sec-fetch-site'] === 'cross-site'
          || req.headers['sec-fetch-site'] === 'same-site') {
        next(new HttpError(403, 'ORIGIN_DENIED', 'Permintaan lintas situs ditolak.'));
        return;
      }
    }
    next();
  });
  app.use('/api', express.json({limit: '1mb'}), createApi({pool, auth, limits, realtime, rooms}));
  app.use('/api', () => notFound());

  let closeVite: (() => Promise<void>) | undefined;
  const dist = resolve('dist');
  if (config.NODE_ENV === 'development') {
    const {createServer: createVite} = await import('vite');
    const vite = await createVite({server: {middlewareMode: true, hmr: false}, appType: 'spa'});
    // Vite uses inline module bootstrapping for the React transform only during development.
    app.use((_req, res, next) => {
      res.removeHeader('Content-Security-Policy');
      next();
    });
    app.use(vite.middlewares);
    closeVite = () => vite.close();
  } else {
    app.use(express.static(dist, {
      index: false,
      setHeaders(res, path) {
        if (/[/\\]assets[/\\][^/\\]+-[\w-]{8,}\.[\w]+$/.test(path)) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
      },
    }));
    app.get('/{*splat}', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(resolve(dist, 'index.html'));
    });
  }

  const handleError: ErrorRequestHandler = (error: unknown, req, res, next) => {
    if (res.headersSent) {next(error); return;}
    if (error instanceof GameError || error instanceof HttpError) {
      res.status(error.status).json({error: error.message, code: error.code});
      return;
    }
    if (error && typeof error === 'object' && 'type' in error) {
      if (error.type === 'entity.too.large') {res.status(413).json({error: 'Data terlalu besar.', code: 'PAYLOAD_LIMIT'}); return;}
      if (error.type === 'entity.parse.failed') {res.status(400).json({error: 'Data JSON tidak valid.', code: 'BAD_JSON'}); return;}
      if (error.type === 'encoding.unsupported' || error.type === 'charset.unsupported') {
        res.status(415).json({error: 'Format kiriman tidak didukung.', code: 'UNSUPPORTED_FORMAT'});
        return;
      }
    }
    if (error instanceof URIError) {
      res.status(400).json({error: 'Alamat tidak valid.', code: 'BAD_URL'});
      return;
    }
    console.error(JSON.stringify({level: 'error', event: 'request_failed', requestId: res.locals.requestId,
      route: req.route?.path, method: req.method, code: error && typeof error === 'object' && 'code' in error ? error.code : undefined}));
    res.status(500).json({error: 'Ada masalah di server. Coba lagi.', code: 'SERVER_ERROR'});
  };
  app.use(handleError);

  await migrate(pool);
  await realtime.start();
  await cleanExpiredData(pool).catch((error) => logError('retention_cleanup', error));
  const cleanup = setInterval(() => void cleanExpiredData(pool).catch((error) => logError('retention_cleanup', error)), 3_600_000);
  cleanup.unref();
  await new Promise<void>((onReady, onFailed) => {
    server.once('error', onFailed);
    server.listen(config.PORT, config.HOST, () => {
      server.off('error', onFailed);
      onReady();
    });
  });
  console.info(JSON.stringify({level: 'info', event: 'server_ready', port: config.PORT}));
  let stopping = false;
  async function shutdown() {
    if (stopping) return;
    stopping = true;
    clearInterval(cleanup);
    const deadline = setTimeout(() => process.exit(1), 8_000);
    deadline.unref();
    const closed = new Promise<void>((onClosed) => server.close(() => onClosed()));
    try {
      await realtime.close();
      await closeVite?.();
      await closed;
      await pool.end();
      clearTimeout(deadline);
    } catch (error) {
      logError('shutdown_failed', error);
      process.exit(1);
    }
  }
  process.once('SIGTERM', () => void shutdown());
  process.once('SIGINT', () => void shutdown());
}

void main().catch((error: unknown) => {
  logError('startup_failed', error);
  if (error instanceof Error && ['ZodError', 'Error'].includes(error.name)
      && /^(Missing or invalid configuration|APP_ORIGIN|SESSION_SECRET|SMTP_USER|Cericuit already|Database migration|Applied migration)/.test(error.message)) {
    console.error(error.message);
  }
  process.exit(1);
});
