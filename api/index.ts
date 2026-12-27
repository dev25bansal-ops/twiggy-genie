/**
 * Vercel serverless entry point — every route (/api/*, /mcp, SPA fallbacks) is rewritten to this
 * single Node function (see vercel.json). It drives the same Fastify app used everywhere else.
 *
 * Serverless has no durable disk and no background timers, so:
 *  - the SQLite database lives in a private Vercel Blob (`twiggy.db`). Each request: download the
 *    blob to /tmp, run the request against it, upload the updated file before the response ends.
 *  - the order-status simulator is advanced on demand (catch-up by elapsed real time) at the
 *    start of every request and once a second while an order-tracking SSE stream is open.
 *  - Genie chat sessions are stored in the database (genie_sessions), so multi-turn chat survives
 *    cold starts and instance switches.
 */
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { get as blobGet, put as blobPut } from '@vercel/blob';
import { buildApp } from '../src/index.js';
import { closeDb, getDb, useDb } from '../src/db/db.js';
import { seedCatalog } from '../src/db/seed.js';
import { tickSimulatorCatchUp } from '../src/core/orders.js';
import { config } from '../src/config.js';

const DB_FILE = process.env.TWIGGY_DB_PATH || '/tmp/twiggy.db';
const BLOB_PATH = 'twiggy.db';
const DOWNLOAD_TMP = `${DB_FILE}.download`;

async function hydrate(): Promise<void> {
  closeDb();
  // Always pull the latest snapshot: another instance may have written since our last request.
  try {
    const res = await blobGet(BLOB_PATH, { access: 'private', useCache: false });
    if (res && res.statusCode === 200 && res.stream) {
      const buf = Buffer.from(await new Response(res.stream).arrayBuffer());
      if (buf.length > 0) {
        fs.writeFileSync(DOWNLOAD_TMP, buf);
        fs.renameSync(DOWNLOAD_TMP, DB_FILE);
      }
    }
  } catch (e) {
    if (process.env.TWIGGY_LLM_DEBUG) console.error('[vercel] hydrate: no blob yet?', (e as Error).message.slice(0, 120));
  }
  const db = useDb(DB_FILE);
  const n = (db.prepare('SELECT COUNT(*) AS n FROM restaurants').get() as { n: number }).n;
  if (!n) seedCatalog(db, config.dataDir);
}

async function persist(): Promise<void> {
  const buf = fs.readFileSync(DB_FILE);
  await blobPut(BLOB_PATH, buf, { access: 'private', addRandomSuffix: false, allowOverwrite: true, contentType: 'application/octet-stream' });
}

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    await hydrate();
    const db = getDb();
    const ticked = tickSimulatorCatchUp(db);
    const app = (await buildApp({ startSim: false })).app;
    const method = (req.method || 'GET').toUpperCase();
    // Persist whenever this request may have changed the database (any mutation, any POST —
    // MCP uses POST for everything — or a simulator tick during a read).
    const shouldPersist = ticked > 0 || !['GET', 'HEAD', 'OPTIONS'].includes(method);
    let persistedOnce = false;
    const finish = (): Promise<void> => {
      if (!shouldPersist || persistedOnce) return Promise.resolve();
      persistedOnce = true;
      return persist().catch((e) => { console.error('[vercel] persist failed', e); });
    };
    // The function is frozen as soon as the response ends, so the upload must complete BEFORE
    // the response is flushed: delay res.end until persist() resolves.
    let ending = false;
    const origEnd = res.end.bind(res) as (...args: unknown[]) => ServerResponse;
    res.end = ((...args: unknown[]) => {
      if (ending) return res;
      ending = true;
      void finish().finally(() => { try { origEnd(...args); } catch { origEnd(); } });
      return res;
    }) as typeof res.end;
    res.on('close', () => { void finish(); });
    await app.ready();
    app.server.emit('request', req, res);
  } catch (e) {
    console.error('[vercel] handler error', e);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: false, error_code: 'INTERNAL', message: 'Internal error' }));
    }
  }
}
