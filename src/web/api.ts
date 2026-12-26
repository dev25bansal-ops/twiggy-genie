// Browser API helpers for the Genie web app.

export interface UserProfile { diet: string; allergens: string[]; city: string; address: { line1?: string; city?: string; label?: string } | null; budget: number | null }
export interface User { id: string; email: string; name: string; profile: UserProfile }
export interface CartItem { dish_id: string; name: string; qty: number; unit_price: number; line_total: number; veg_type: string; spice_level: number; allergens: string[]; jain_friendly: boolean }
export interface Cart { user_id: string; restaurant_id: string | null; items: CartItem[]; subtotal: number; delivery_fee: number; total: number }
export interface OrderEvent { status: string; at: string; note?: string }
export interface Order {
  id: string; restaurant_id: string; restaurant_name: string; items: CartItem[]; subtotal: number; delivery_fee: number; total: number;
  status: string; eta_minutes: number; placed_at: string; updated_at: string; events: OrderEvent[]; next_transition_eta_minutes?: number | null;
}
export interface PendingInfo {
  confirmation_id: string; restaurant_name: string; total: number; eta_minutes: number;
  items: Array<{ name: string; qty: number; line_total: number }>; requires_extra_confirmation: boolean; extra_confirmed: boolean; expires_at: string;
}
export interface TraceItem { id: string; name: string; arguments: Record<string, unknown>; status: 'running' | 'done'; ok?: boolean; summary?: string }
export interface AssistantMessage { role: 'assistant'; content: string; trace: TraceItem[]; pending?: PendingInfo | null; error?: string }
export interface UserMessage { role: 'user'; content: string }
export type ChatMessage = UserMessage | AssistantMessage;

export interface GenieEvent {
  type: 'session' | 'tool_call' | 'tool_result' | 'token' | 'cart' | 'confirmation' | 'order' | 'error' | 'done';
  [k: string]: unknown;
}

export const getToken = (): string => localStorage.getItem('twiggy_token') ?? '';
export const setToken = (t: string): void => { if (t) localStorage.setItem('twiggy_token', t); else localStorage.removeItem('twiggy_token'); };

export async function api<T = Record<string, unknown>>(path: string, opts: RequestInit = {}): Promise<T> {
  const token = getToken();
  const res = await fetch(path, {
    ...opts,
    headers: {
      ...(opts.body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(opts.headers ?? {}),
    },
  });
  const j = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const err = new Error(String(j.message ?? `Request failed (${res.status})`)) as Error & { status?: number; code?: string };
    err.status = res.status; err.code = j.error_code as string | undefined;
    throw err;
  }
  return j as T;
}

/** POST /api/genie/chat with SSE streaming; invokes onEvent for every server-sent event. */
export async function streamChat(message: string, sessionId: string | null, onEvent: (ev: GenieEvent) => void): Promise<void> {
  const token = getToken();
  const res = await fetch('/api/genie/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ message, session_id: sessionId ?? undefined, stream: true }),
  });
  if (!res.ok || !res.body) {
    const j = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    throw new Error(String(j.message ?? `Chat failed (${res.status})`));
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      for (const line of block.split('\n')) {
        if (!line.startsWith('data:')) continue;
        try { onEvent(JSON.parse(line.slice(5).trim()) as GenieEvent); } catch { /* ignore malformed frames */ }
      }
    }
  }
}

export const inr = (n: number): string => `₹${Math.round(n).toLocaleString('en-IN')}`;
