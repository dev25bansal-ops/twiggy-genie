import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api, getToken, inr, setToken, streamChat, type Cart, type ChatMessage, type GenieEvent, type Order, type TraceItem, type User } from './api';
import { GroupGuestPage, GroupPanel } from './Group';
import { speak, startDictation, stopDictation, voiceSupported } from './voice';

const ALLERGENS = ['peanut', 'dairy', 'gluten', 'soy', 'egg', 'shellfish', 'tree_nut'];
const DIETS = ['veg', 'jain', 'eggetarian', 'nonveg'];
const CITIES = ['Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Chennai', 'Pune'];
const SUGGESTIONS = [
  'Order something spicy under ₹300 that arrives in 30 minutes, no peanuts',
  'Order 10 paneer biryanis for the office',
  'Egg fried rice please',
  'Where is my order?',
];

const EMPTY_CART: Cart = { user_id: '', restaurant_id: null, items: [], subtotal: 0, delivery_fee: 0, total: 0 };

function SignIn({ onDone }: { onDone: (u: User) => void }) {
  const [mode, setMode] = useState<'login' | 'signup'>('signup');
  const [email, setEmail] = useState(''); const [password, setPassword] = useState(''); const [name, setName] = useState('');
  const [diet, setDiet] = useState('veg'); const [city, setCity] = useState('Bengaluru'); const [allergens, setAllergens] = useState<string[]>([]);
  const [budget, setBudget] = useState('500'); const [error, setError] = useState(''); const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setError('');
    try {
      const body = mode === 'signup'
        ? { email, password, name, diet, city, allergens, budget: budget ? Number(budget) : null, address: { line1: `${city} address`, city } }
        : { email, password };
      const j = await api<{ token: string; api_token?: string; user: User }>(`/api/auth/${mode}`, { method: 'POST', body: JSON.stringify(body) });
      // Prefer the opaque API token for REST calls (works for MCP too).
      setToken(j.api_token ?? j.token);
      onDone(j.user);
    } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  };

  return (
    <div className="auth-wrap">
      <form className="auth-card" onSubmit={submit}>
        <h1><span className="logo">🪄</span> Twiggy Genie</h1>
        <p className="muted">Chat your way to dinner. Diet and allergies are enforced by code.</p>
        <div className="tabs">
          <button type="button" className={mode === 'signup' ? 'active' : ''} onClick={() => setMode('signup')}>Sign up</button>
          <button type="button" className={mode === 'login' ? 'active' : ''} onClick={() => setMode('login')}>Log in</button>
        </div>
        {mode === 'signup' && <label>Name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="Your name" /></label>}
        <label>Email<input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" /></label>
        <label>Password<input type="password" required minLength={6} value={password} onChange={(e) => setPassword(e.target.value)} placeholder="At least 6 characters" /></label>
        {mode === 'signup' && (
          <>
            <div className="row2">
              <label>Diet<select value={diet} onChange={(e) => setDiet(e.target.value)}>{DIETS.map((d) => <option key={d}>{d}</option>)}</select></label>
              <label>City<select value={city} onChange={(e) => setCity(e.target.value)}>{CITIES.map((c) => <option key={c}>{c}</option>)}</select></label>
            </div>
            <label>Default budget (₹)<input type="number" value={budget} onChange={(e) => setBudget(e.target.value)} /></label>
            <div className="chips">
              {ALLERGENS.map((a) => (
                <button type="button" key={a} className={allergens.includes(a) ? 'chip on' : 'chip'}
                  onClick={() => setAllergens((cur) => cur.includes(a) ? cur.filter((x) => x !== a) : [...cur, a])}>{a.replace('_', ' ')}</button>
              ))}
            </div>
          </>
        )}
        {error && <div className="error">{error}</div>}
        <button className="primary" disabled={busy} type="submit">{busy ? 'Please wait…' : mode === 'signup' ? 'Create account' : 'Log in'}</button>
      </form>
    </div>
  );
}

function ProfilePanel({ user, onSaved, onClose }: { user: User; onSaved: (u: User) => void; onClose: () => void }) {
  const [diet, setDiet] = useState(user.profile.diet); const [city, setCity] = useState(user.profile.city);
  const [allergens, setAllergens] = useState<string[]>(user.profile.allergens); const [budget, setBudget] = useState(user.profile.budget != null ? String(user.profile.budget) : '');
  const [address, setAddress] = useState(user.profile.address?.line1 ?? ''); const [saved, setSaved] = useState(false); const [error, setError] = useState('');
  const save = async () => {
    try {
      const j = await api<{ user: User }>('/api/me/profile', { method: 'PATCH', body: JSON.stringify({ diet, city, allergens, budget: budget ? Number(budget) : null, address: { line1: address || `${city} address`, city } }) });
      onSaved(j.user); setSaved(true); setTimeout(() => setSaved(false), 1500);
    } catch (e) { setError((e as Error).message); }
  };
  return (
    <div className="modal-bg" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h3>Your profile <span className="muted">— hard constraints Genie can never break</span></h3>
        <div className="row2">
          <label>Diet<select value={diet} onChange={(e) => setDiet(e.target.value)}>{DIETS.map((d) => <option key={d}>{d}</option>)}</select></label>
          <label>City<select value={city} onChange={(e) => setCity(e.target.value)}>{CITIES.map((c) => <option key={c}>{c}</option>)}</select></label>
        </div>
        <label>Delivery address<input value={address} onChange={(e) => setAddress(e.target.value)} placeholder="Flat, street, area" /></label>
        <label>Default budget (₹)<input type="number" value={budget} onChange={(e) => setBudget(e.target.value)} /></label>
        <div className="chips">
          {ALLERGENS.map((a) => (
            <button type="button" key={a} className={allergens.includes(a) ? 'chip on' : 'chip'}
              onClick={() => setAllergens((cur) => cur.includes(a) ? cur.filter((x) => x !== a) : [...cur, a])}>{a.replace('_', ' ')}</button>
          ))}
        </div>
        {error && <div className="error">{error}</div>}
        <div className="modal-actions">
          <button className="primary" onClick={save}>{saved ? 'Saved ✓' : 'Save profile'}</button>
          <button className="ghost" onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  );
}

function TraceBlock({ trace }: { trace: TraceItem[] }) {
  const [open, setOpen] = useState(true);
  if (!trace.length) return null;
  return (
    <div className="trace">
      <button className="trace-head" onClick={() => setOpen((o) => !o)}>{open ? '▾' : '▸'} {trace.length} tool call{trace.length > 1 ? 's' : ''}</button>
      {open && (
        <ol>
          {trace.map((t) => (
            <li key={t.id} className={t.status === 'running' ? 'running' : t.ok ? 'ok' : 'fail'}>
              <code>{t.name}</code>
              {Object.keys(t.arguments ?? {}).length > 0 && <span className="args">{JSON.stringify(t.arguments)}</span>}
              <span className="summary">{t.status === 'running' ? '…' : t.summary}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

function CartPanel({ cart }: { cart: Cart }) {
  return (
    <div className="panel">
      <h3>Cart</h3>
      {cart.items.length === 0 ? <p className="muted">Your cart is empty. Ask Genie for something tasty.</p> : (
        <>
          <ul className="cart-items">
            {cart.items.map((i) => (
              <li key={i.dish_id}>
                <span className={`vegdot ${i.veg_type === 'veg' ? 'green' : i.veg_type === 'egg' ? 'amber' : 'red'}`} title={i.veg_type} />
                <span className="qty">{i.qty}×</span> <span className="nm">{i.name}</span>
                <span className="lt">{inr(i.line_total)}</span>
                {i.allergens.length > 0 && <span className="tags">{i.allergens.join(', ')}</span>}
              </li>
            ))}
          </ul>
          <div className="totals">
            <div><span>Subtotal</span><span>{inr(cart.subtotal)}</span></div>
            <div><span>Delivery</span><span>{cart.delivery_fee === 0 ? 'FREE' : inr(cart.delivery_fee)}</span></div>
            <div className="grand"><span>Total</span><span>{inr(cart.total)}</span></div>
          </div>
        </>
      )}
    </div>
  );
}

function OrderTracker({ order, onClose }: { order: Order; onClose: () => void }) {
  const stages = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];
  const idx = stages.indexOf(order.status);
  return (
    <div className="panel order-card">
      <div className="order-head"><h3>Order {order.id.slice(0, 10)}…</h3><button className="ghost small" onClick={onClose}>×</button></div>
      <p className="muted">{order.restaurant_name} · {inr(order.total)} · ETA {order.eta_minutes} min</p>
      <div className="timeline">
        {stages.map((s, i) => (
          <div key={s} className={`step ${order.status === 'CANCELLED' ? 'cancelled' : i < idx ? 'done' : i === idx ? 'current' : ''}`}>
            <span className="dot" /><span className="lbl">{s.replace(/_/g, ' ')}</span>
          </div>
        ))}
      </div>
      {order.status === 'CANCELLED' && <p className="error">Order cancelled</p>}
      {order.events.length > 0 && (
        <ul className="events">{order.events.slice().reverse().map((e, i) => <li key={i}><b>{e.status.replace(/_/g, ' ')}</b> · {new Date(e.at).toLocaleTimeString()} {e.note ? `— ${e.note}` : ''}</li>)}</ul>
      )}
    </div>
  );
}

export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [cart, setCart] = useState<Cart>(EMPTY_CART);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [activeOrders, setActiveOrders] = useState<Order[]>([]);
  const [showProfile, setShowProfile] = useState(false);
  const [listening, setListening] = useState(false);
  const [speakReplies, setSpeakReplies] = useState(() => localStorage.getItem('twiggy_speak') !== '0');
  const bottomRef = useRef<HTMLDivElement>(null);
  const esRefs = useRef<Record<string, EventSource>>({});

  const loadCart = useCallback(async () => {
    try { const j = await api<{ cart: Cart }>('/api/cart'); setCart(j.cart); } catch { /* ignore */ }
  }, []);

  useEffect(() => {
    (async () => {
      if (!getToken()) { setLoading(false); return; }
      try { const j = await api<{ user: User }>('/api/me'); setUser(j.user); await loadCart(); }
      catch { setToken(''); }
      setLoading(false);
    })();
  }, [loadCart]);

  useEffect(() => { bottomRef.current?.scrollIntoView({ behavior: 'smooth' }); }, [messages]);

  // G3: subscribe to live status updates for active orders
  useEffect(() => {
    for (const o of activeOrders) {
      if (esRefs.current[o.id]) continue;
      const es = new EventSource(`/api/orders/${o.id}/events?token=${encodeURIComponent(getToken())}`);
      esRefs.current[o.id] = es;
      es.onmessage = (ev) => {
        try {
          const data = JSON.parse(ev.data) as { type: string; order?: Order };
          if (data.type === 'order' && data.order) {
            setActiveOrders((cur) => cur.map((x) => x.id === data.order!.id ? data.order! : x));
            if (data.order.status === 'DELIVERED' || data.order.status === 'CANCELLED') {
              setMessages((m) => [...m, { role: 'assistant', content: data.order!.status === 'DELIVERED' ? `🛵 Your order from ${data.order!.restaurant_name} has been delivered. Enjoy!` : `Your order from ${data.order!.restaurant_name} was cancelled.`, trace: [], pending: null }]);
              es.close(); delete esRefs.current[o.id];
            }
          }
        } catch { /* ignore */ }
      };
      es.onerror = () => { es.close(); delete esRefs.current[o.id]; };
    }
  }, [activeOrders]);

  const send = async (text: string) => {
    const t = text.trim();
    if (!t || sending) return;
    setInput(''); setSending(true);
    if (listening) { stopDictation(); setListening(false); }
    setMessages((m) => [...m, { role: 'user', content: t }, { role: 'assistant', content: '', trace: [], pending: null }]);
    const patchLast = (fn: (m: Extract<ChatMessage, { role: 'assistant' }>) => Extract<ChatMessage, { role: 'assistant' }>) => {
      setMessages((cur) => { const copy = cur.slice(); for (let i = copy.length - 1; i >= 0; i--) if (copy[i].role === 'assistant') { copy[i] = fn(copy[i] as Extract<ChatMessage, { role: 'assistant' }>); break; } return copy; });
    };
    try {
      await streamChat(t, sessionId, (ev: GenieEvent) => {
        switch (ev.type) {
          case 'session': setSessionId(String(ev.session_id)); break;
          case 'tool_call': patchLast((m) => ({ ...m, trace: [...m.trace, { id: String(ev.id), name: String(ev.name), arguments: (ev.arguments as Record<string, unknown>) ?? {}, status: 'running' }] })); break;
          case 'tool_result': patchLast((m) => ({ ...m, trace: m.trace.map((x) => x.id === ev.id ? { ...x, status: 'done', ok: !!ev.ok, summary: String(ev.summary ?? '') } : x) })); break;
          case 'token': patchLast((m) => ({ ...m, content: m.content + String(ev.text ?? '') })); break;
          case 'cart': setCart(ev.cart as Cart); break;
          case 'confirmation': patchLast((m) => ({ ...m, pending: (ev.pending as never) ?? null })); break;
          case 'order': { const o = ev.order as Order; setActiveOrders((cur) => [...cur.filter((x) => x.id !== o.id), o]); break; }
          case 'error': patchLast((m) => ({ ...m, error: String(ev.message ?? 'Something went wrong') })); break;
          case 'done': loadCart(); if (speakReplies) { const last = (ev as { reply?: string }).reply; if (last) speak(last); } break;
          default: break;
        }
      });
      await loadCart();
    } catch (e) {
      patchLast((m) => ({ ...m, error: (e as Error).message }));
    } finally { setSending(false); }
  };

  const resetChat = () => { setMessages([]); setSessionId(null); loadCart(); };
  const logout = () => { setToken(''); setUser(null); setMessages([]); setSessionId(null); setCart(EMPTY_CART); setActiveOrders([]); };

  const groupMatch = /^\/g\/([A-Za-z0-9_]+)\/?$/.exec(location.pathname);
  if (groupMatch) return <GroupGuestPage id={groupMatch[1]} />;

  if (loading) return <div className="auth-wrap"><div className="muted">Loading…</div></div>;
  if (!user) return <SignIn onDone={(u) => { setUser(u); loadCart(); }} />;

  return (
    <div className="app">
      <header>
        <div className="brand"><span className="logo">🪄</span> Twiggy Genie</div>
        <div className="who">
          <span className="pill diet">{user.profile.diet}</span>
          {user.profile.allergens.length > 0 && <span className="pill allergy">no {user.profile.allergens.join(', ').replace(/_/g, ' ')}</span>}
          <span className="pill city">{user.profile.city}</span>
          <button className="ghost small" onClick={() => setShowProfile(true)}>Profile</button>
          <button className="ghost small" onClick={() => { setSpeakReplies((v) => { localStorage.setItem('twiggy_speak', v ? '0' : '1'); return !v; }); }} title="Read Genie's replies aloud">{speakReplies ? '🔊 Voice on' : '🔇 Voice off'}</button>
          <button className="ghost small" onClick={resetChat}>New chat</button>
          <button className="ghost small" onClick={logout}>Log out</button>
        </div>
      </header>

      <main>
        <section className="chat">
          <div className="messages">
            {messages.length === 0 && (
              <div className="empty">
                <h2>What are you craving?</h2>
                <p className="muted">Genie respects your diet ({user.profile.diet}) and allergies, shows a cart preview, and only orders after you say “yes”.</p>
                <div className="suggestions">{SUGGESTIONS.map((s) => <button key={s} onClick={() => send(s)}>{s}</button>)}</div>
              </div>
            )}
            {messages.map((m, i) => m.role === 'user' ? <div key={i} className="msg user">{m.content}</div> : (
              <div key={i} className="msg assistant">
                <TraceBlock trace={m.trace} />
                {m.content && <div className="bubble">{m.content}</div>}
                {!m.content && sending && i === messages.length - 1 && <div className="bubble typing"><span /><span /><span /></div>}
                {m.pending && (
                  <div className="preview-card">
                    <div className="preview-title">🧾 Order preview — {m.pending.restaurant_name}</div>
                    {m.pending.items.map((it, k) => <div key={k} className="preview-row"><span>{it.qty} × {it.name}</span><span>{inr(it.line_total)}</span></div>)}
                    <div className="preview-row total"><span>Total</span><span>{inr(m.pending.total)}</span></div>
                    <div className="preview-row muted"><span>ETA</span><span>{m.pending.eta_minutes} min</span></div>
                    {m.pending.requires_extra_confirmation && <div className="warn">Above ₹2,000 — needs one more explicit “yes”.</div>}
                    <div className="preview-actions"><button className="primary small" onClick={() => send('yes')} disabled={sending}>Yes, place it</button><button className="ghost small" onClick={() => send('no')} disabled={sending}>No</button></div>
                  </div>
                )}
                {m.error && <div className="error">{m.error}</div>}
              </div>
            ))}
            <div ref={bottomRef} />
          </div>
          <div className="composer">
            <input value={input} onChange={(e) => setInput(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send(input); } }} placeholder="e.g. spicy veg dinner under ₹300 in 30 minutes, no peanuts" disabled={sending} />
            {voiceSupported() && (
              <button className={listening ? 'mic listening' : 'mic'} title="Speak your order" aria-label="Speak your order" onClick={() => {
                if (listening) { stopDictation(); setListening(false); return; }
                setListening(true);
                startDictation((text, final) => { setInput(text); if (final) { setListening(false); if (text.trim()) void send(text); } }, () => setListening(false));
              }}>{listening ? '●' : '🎤'}</button>
            )}
            <button className="primary" onClick={() => send(input)} disabled={sending || !input.trim()}>{sending ? '…' : 'Send'}</button>
          </div>
        </section>

        <aside className="side">
          {activeOrders.slice().reverse().map((o) => <OrderTracker key={o.id} order={o} onClose={() => setActiveOrders((cur) => cur.filter((x) => x.id !== o.id))} />)}
          <CartPanel cart={cart} />
          <GroupPanel onMerged={(msg) => { setMessages((m) => [...m, { role: 'assistant', content: msg, trace: [], pending: null }]); void loadCart(); }} />
        </aside>
      </main>

      {showProfile && <ProfilePanel user={user} onSaved={(u) => setUser(u)} onClose={() => setShowProfile(false)} />}
    </div>
  );
}
