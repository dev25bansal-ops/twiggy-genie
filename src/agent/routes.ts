import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { getDb } from '../db/db.js';
import { authenticate } from '../core/auth.js';
import { getOrder, tickSimulatorCatchUp, trackOrder } from '../core/orders.js';
import { DomainError, type User } from '../core/types.js';
import { createGenie, type GenieEvent } from './genie.js';

type Db = ReturnType<typeof getDb>;

function requestUser(db: Db, req: FastifyRequest): User | null {
  const auth = req.headers.authorization;
  const cookie = (req as unknown as { cookies?: Record<string, string> }).cookies?.twiggy_token;
  const q = (req.query as Record<string, string | undefined>).token;
  const token = auth ?? (cookie ? `Bearer ${cookie}` : q ? `Bearer ${q}` : undefined);
  return authenticate(db, token);
}

const SSE_HEADERS = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache, no-transform',
  connection: 'keep-alive',
  'x-accel-buffering': 'no',
};

export function registerGenieRoutes(app: FastifyInstance, db: Db): void {
  const genie = createGenie(db);

  app.post('/api/genie/sessions', async (req, reply) => {
    const user = requestUser(db, req);
    if (!user) return reply.code(401).send({ ok: false, error_code: 'UNAUTHENTICATED', message: 'Sign in or pass a bearer token.' });
    const s = genie.createSession(user.id);
    return { ok: true, session_id: s.id };
  });

  /**
   * Chat with Genie.
   *  - JSON mode (default): returns the final TurnResult (+ the event list).
   *  - SSE mode (Accept: text/event-stream or body.stream=true): streams tool_call / tool_result /
   *    token / cart / confirmation / order / done events for the live trace UI.
   */
  app.post('/api/genie/chat', async (req, reply: FastifyReply) => {
    const user = requestUser(db, req);
    if (!user) return reply.code(401).send({ ok: false, error_code: 'UNAUTHENTICATED', message: 'Sign in or pass a bearer token.' });
    const b = (req.body ?? {}) as Record<string, unknown>;
    const message = typeof b.message === 'string' ? b.message.trim() : '';
    if (!message) return reply.code(400).send({ ok: false, error_code: 'EMPTY_MESSAGE', message: 'message is required' });
    let session = typeof b.session_id === 'string' ? genie.getSession(b.session_id, user.id) : undefined;
    if (!session) session = genie.createSession(user.id);
    const wantsSse = String(req.headers.accept ?? '').includes('text/event-stream') || b.stream === true;

    if (!wantsSse) {
      const events: GenieEvent[] = [];
      const result = await genie.runTurn(session, user, message, (ev) => { events.push(ev); });
      return { ok: true, session_id: session.id, ...result, events };
    }

    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, SSE_HEADERS);
    const write = (ev: GenieEvent) => { try { raw.write(`data: ${JSON.stringify(ev)}\n\n`); } catch { /* client disconnected */ } };
    write({ type: 'session', session_id: session.id });
    try {
      await genie.runTurn(session, user, message, write);
    } catch (e) {
      write({ type: 'error', message: e instanceof Error ? e.message : String(e) });
    }
    try { raw.end(); } catch { /* ignore */ }
    return reply;
  });

  /** G3: live order tracking stream. Emits the order every time its status/events change. */
  app.get('/api/orders/:id/events', async (req, reply: FastifyReply) => {
    const user = requestUser(db, req);
    if (!user) return reply.code(401).send({ ok: false, error_code: 'UNAUTHENTICATED', message: 'Sign in or pass a bearer token.' });
    const { id } = req.params as { id: string };
    let initial;
    try { initial = trackOrder(db, user, id); } catch (e) {
      if (e instanceof DomainError) return reply.code(e.status).send({ ok: false, error_code: e.code, message: e.message });
      throw e;
    }
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, SSE_HEADERS);
    const send = (o: unknown) => { try { raw.write(`data: ${JSON.stringify(o)}\n\n`); } catch { /* ignore */ } };
    send({ type: 'order', order: initial });
    let lastKey = `${initial.status}:${initial.events.length}`;
    if (initial.status === 'DELIVERED' || initial.status === 'CANCELLED') { send({ type: 'end' }); try { raw.end(); } catch { /* ignore */ } return reply; }
    const timer = setInterval(() => {
      // no global ticker under serverless: advance due transitions while streaming
      try { tickSimulatorCatchUp(db); } catch { /* ignore */ }
      const o = getOrder(db, id);
      if (!o) return;
      const key = `${o.status}:${o.events.length}`;
      if (key !== lastKey) { lastKey = key; send({ type: 'order', order: o }); }
      if (o.status === 'DELIVERED' || o.status === 'CANCELLED') {
        clearInterval(timer);
        send({ type: 'end' });
        try { raw.end(); } catch { /* ignore */ }
      }
    }, 1000);
    req.raw.on('close', () => clearInterval(timer));
    return reply;
  });
}
