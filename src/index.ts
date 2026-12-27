import Fastify from 'fastify';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import fs from 'node:fs';
import { config, assertConfig } from './config.js';
import { getDb } from './db/db.js';
import { seedCatalog } from './db/seed.js';
import { registerApiRoutes } from './api/routes.js';
import { registerGroupRoutes } from './api/group-routes.js';
import { registerMcpRoutes } from './mcp/server.js';
import { startSimulator } from './core/orders.js';
import { registerGenieRoutes } from './agent/routes.js';

export async function buildApp(opts: { dbPath?: string; startSim?: boolean } = {}) {
  assertConfig();
  const db = opts.dbPath && opts.dbPath !== config.dbPath ? (await import('./db/db.js')).useDb(opts.dbPath) : getDb();
  seedCatalog(db, config.dataDir);

  const app = Fastify({ logger: process.env.TWIGGY_LOG === 'silent' ? false : { level: process.env.TWIGGY_LOG_LEVEL ?? 'info' }, bodyLimit: 2 * 1024 * 1024 });
  await app.register(cors, { origin: true, credentials: true });

  // Minimal cookie parser (avoids an extra dependency)
  app.addHook('onRequest', async (req) => {
    const raw = req.headers.cookie;
    if (!raw) return;
    const cookies: Record<string, string> = {};
    for (const part of raw.split(';')) {
      const i = part.indexOf('=');
      if (i > 0) cookies[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    }
    (req as unknown as { cookies: Record<string, string> }).cookies = cookies;
  });

  registerApiRoutes(app, db);
  registerGroupRoutes(app, db);
  registerGenieRoutes(app, db);
  registerMcpRoutes(app, db);

  // Static SPA (built with Vite into dist/web) — when present
  if (fs.existsSync(config.publicDir)) {
    await app.register(fastifyStatic, { root: config.publicDir, prefix: '/' });
    app.setNotFoundHandler((req, reply) => {
      if (req.raw.url?.startsWith('/api/') || req.raw.url?.startsWith('/mcp')) return reply.code(404).send({ ok: false, error_code: 'NOT_FOUND', message: 'Not found' });
      return reply.type('text/html').send(fs.readFileSync(`${config.publicDir}/index.html`, 'utf8'));
    });
  } else {
    app.get('/', async () => ({ ok: true, service: 'twiggy', note: 'Web UI not built yet. Run `npm run build:web`.' }));
  }

  if (opts.startSim ?? config.simulator.autoStart) startSimulator(db);
  return { app, db };
}

// Only start a listener when run directly (tsx src/index.ts / node dist/server/index.js) — not
// when the module is bundled into a serverless function (e.g. /var/task/api/index.js on Vercel).
const entryArg = process.argv[1] ?? '';
const isMain = /(^|[\\/])(src[\\/]index\.ts|dist[\\/]server[\\/]index\.js)$/.test(entryArg);
if (isMain) {
  buildApp().then(({ app }) => app.listen({ port: config.port, host: config.host })).then((addr) => {
    console.log(`Twiggy listening on ${addr}  (MCP endpoint: ${addr}/mcp)`);
  }).catch((e) => { console.error(e); process.exit(1); });
}
