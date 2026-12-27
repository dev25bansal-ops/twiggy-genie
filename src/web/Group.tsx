import React, { useCallback, useEffect, useState } from 'react';
import { api, getToken, inr } from './api';

interface GroupItem { dish_id: string; name: string; qty: number; added_by: string; unit_price: number; line_total: number; veg_type: string; allergens: string[] }
interface GroupCart { id: string; status: string; restaurant: { id: string; name: string; city: string; cuisine: string; is_open: boolean } | null; items: GroupItem[]; participants: Array<{ name: string; items: number; total: number }>; subtotal: number; total: number; owner_name: string }
interface MenuDish { id: string; name: string; price: number; veg_type: string; allergens: string[]; rating: number }
interface Restaurant { id: string; name: string; cuisine: string; city: string }

/** Owner-side panel: start a group cart, share link, watch live contributions, merge → preview → place. */
export function GroupPanel({ onMerged }: { onMerged: (msg: string) => void }) {
  const [group, setGroup] = useState<GroupCart | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [restaurants, setRestaurants] = useState<Restaurant[]>([]);
  const [restaurantId, setRestaurantId] = useState('');
  const [preview, setPreview] = useState<{ confirmation_id: string; total: number; eta_minutes: number; items: Array<{ name: string; qty: number; line_total: number }> } | null>(null);

  const refresh = useCallback(async (id: string) => {
    try { const j = await api<{ group: GroupCart }>(`/api/group-carts/${id}`); setGroup(j.group); } catch (e) { setError((e as Error).message); }
  }, []);

  useEffect(() => {
    if (!group) return;
    const t = setInterval(() => refresh(group.id), 2000);
    return () => clearInterval(t);
  }, [group?.id, refresh]);

  const start = async () => {
    setBusy(true); setError(''); setPreview(null);
    try {
      if (restaurants.length === 0) {
        const r = await api<{ restaurants: Restaurant[] }>('/api/restaurants?open_now=true&limit=20');
        setRestaurants(r.restaurants);
      }
      const j = await api<{ id: string; group: GroupCart }>('/api/group-carts', { method: 'POST', body: JSON.stringify(restaurantId ? { restaurant_id: restaurantId } : {}) });
      setGroup(j.group);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };

  const copyLink = async () => {
    if (!group) return;
    const url = `${location.origin}/g/${group.id}`;
    try { await navigator.clipboard.writeText(url); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { window.prompt('Copy this link', url); }
  };

  const merge = async () => {
    if (!group) return;
    setBusy(true); setError('');
    try {
      const j = await api<{ preview: { confirmation_id: string; total: number; eta_minutes: number; items: Array<{ name: string; qty: number; line_total: number }> }; skipped: Array<{ name: string; reason: string }> }>(`/api/group-carts/${group.id}/merge`, { method: 'POST' });
      setPreview(j.preview);
      const skippedMsg = j.skipped.length ? ` Skipped (not safe for you): ${j.skipped.map((s) => s.name).join(', ')}.` : '';
      onMerged(`Merged the group cart into yours (${inr(j.preview.total)}).${skippedMsg} Review the preview and confirm to place.`);
      await refresh(group.id);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };

  const place = async () => {
    if (!group || !preview) return;
    setBusy(true); setError('');
    try {
      const j = await api<{ order: { id: string } }>(`/api/group-carts/${group.id}/place`, { method: 'POST', body: JSON.stringify({ confirmation_id: preview.confirmation_id }) });
      onMerged(`Group order placed! Order ${j.order.id}.`);
      setPreview(null); setGroup(null);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };

  const closeOrReopen = async () => {
    if (!group) return;
    try {
      const path = group.status === 'open' ? 'close' : 'reopen';
      const j = await api<{ group: GroupCart }>(`/api/group-carts/${group.id}/${path}`, { method: 'POST' });
      setGroup(j.group);
    } catch (e) { setError((e as Error).message); }
  };

  if (!group) {
    return (
      <div className="panel">
        <h3>Group order</h3>
        <p className="muted">Order together: start a shared cart, send friends the link, they add items without logging in. You confirm the final order.</p>
        {restaurants.length > 0 && (
          <select value={restaurantId} onChange={(e) => setRestaurantId(e.target.value)} style={{ width: '100%', marginBottom: 8 }}>
            <option value="">Any open restaurant…</option>
            {restaurants.map((r) => <option key={r.id} value={r.id}>{r.name} · {r.cuisine}</option>)}
          </select>
        )}
        <button className="primary small" onClick={start} disabled={busy}>{busy ? '…' : 'Start a group cart'}</button>
        {error && <div className="error" style={{ marginTop: 8 }}>{error}</div>}
      </div>
    );
  }

  const link = `${location.origin}/g/${group.id}`;
  return (
    <div className="panel group-panel">
      <div className="order-head"><h3>Group cart {group.status !== 'open' ? <span className="pill">{(group.status)}</span> : null}</h3><button className="ghost small" onClick={() => { setGroup(null); setPreview(null); }}>×</button></div>
      <div className="share-link">
        <input readOnly value={link} onFocus={(e) => e.target.select()} />
        <button className="primary small" onClick={copyLink}>{copied ? 'Copied ✓' : 'Copy link'}</button>
      </div>
      {group.restaurant ? <p className="muted">Restaurant: <b>{group.restaurant.name}</b> · {group.restaurant.cuisine}</p> : <p className="muted">Friends can add from any open restaurant — the first item picks it.</p>}
      {group.items.length === 0 ? <p className="muted">No items yet. Share the link — friends pick a name and add dishes.</p> : (
        <>
          <ul className="cart-items">
            {group.items.map((i) => (
              <li key={`${i.added_by}-${i.dish_id}`}>
                <span className={`vegdot ${i.veg_type === 'veg' ? 'green' : i.veg_type === 'egg' ? 'amber' : 'red'}`} />
                <span className="qty">{i.qty}×</span> <span className="nm">{i.name}</span>
                <span className="pill who">{i.added_by}</span>
                <span className="lt">{inr(i.line_total)}</span>
              </li>
            ))}
          </ul>
          <div className="totals">
            {group.participants.map((p) => <div key={p.name}><span>{p.name}</span><span>{inr(p.total)}</span></div>)}
            <div className="grand"><span>Total</span><span>{inr(group.total)}</span></div>
          </div>
        </>
      )}
      {group.status !== 'ordered' && (
        <div className="row-actions">
          <button className="ghost small" onClick={closeOrReopen} disabled={busy}>{group.status === 'open' ? 'Close group cart' : 'Reopen'}</button>
          <button className="primary small" onClick={merge} disabled={busy || group.items.length === 0}>{busy ? '…' : 'Merge into my cart & preview'}</button>
        </div>
      )}
      {group.status === 'open' && group.items.length > 0 && <p className="muted small">Tip: close the group cart first so nobody adds items after you review.</p>}
      {preview && (
        <div className="preview-card" style={{ marginTop: 10 }}>
          <div className="preview-title">🧾 Group order preview</div>
          {preview.items.map((it, k) => <div key={k} className="preview-row"><span>{it.qty} × {it.name}</span><span>{inr(it.line_total)}</span></div>)}
          <div className="preview-row total"><span>Total</span><span>{inr(preview.total)}</span></div>
          <div className="preview-row muted"><span>ETA</span><span>{preview.eta_minutes} min</span></div>
          <div className="preview-actions"><button className="primary small" onClick={place} disabled={busy}>Yes, place the group order</button><button className="ghost small" onClick={() => setPreview(null)} disabled={busy}>Not yet</button></div>
        </div>
      )}
      {error && <div className="error" style={{ marginTop: 8 }}>{error}</div>}
    </div>
  );
}

/** Public page at /g/:id — friends add items without logging in. */
export function GroupGuestPage({ id }: { id: string }) {
  const [group, setGroup] = useState<GroupCart | null>(null);
  const [error, setError] = useState('');
  const [name, setName] = useState(() => localStorage.getItem('twiggy_guest_name') ?? '');
  const [menu, setMenu] = useState<MenuDish[] | null>(null);
  const [restaurants, setRestaurants] = useState<Restaurant[]>([]);
  const [pickRestaurant, setPickRestaurant] = useState('');
  const [localRestaurant, setLocalRestaurant] = useState<{ id: string; name: string } | null>(null);
  const [query, setQuery] = useState('');

  const load = useCallback(async () => {
    try { const j = await api<{ group: GroupCart }>(`/api/public/groups/${id}`); setGroup(j.group); if (j.group.restaurant) { const m = await api<{ dishes: MenuDish[] }>(`/api/public/menu/${j.group.restaurant.id}`); setMenu(m.dishes); setLocalRestaurant({ id: j.group.restaurant.id, name: j.group.restaurant.name }); } else if (restaurants.length === 0) { const r = await api<{ restaurants: Restaurant[] }>('/api/restaurants?open_now=true&limit=24'); setRestaurants(r.restaurants); } } catch (e) { setError((e as Error).message); }
  }, [id, restaurants.length]);
  useEffect(() => { void load(); const t = setInterval(load, 3000); return () => clearInterval(t); }, [load]);

  const add = async (dish_id: string, qty = 1) => {
    const contributor = (name.trim() || 'Guest').slice(0, 40);
    localStorage.setItem('twiggy_guest_name', contributor);
    setError('');
    try { const j = await api<{ group: GroupCart }>(`/api/public/groups/${id}/items`, { method: 'POST', body: JSON.stringify({ dish_id, qty, contributor }) }); setGroup(j.group); if (j.group.restaurant) { setLocalRestaurant({ id: j.group.restaurant.id, name: j.group.restaurant.name }); if (!menu) { const m = await api<{ dishes: MenuDish[] }>(`/api/public/menu/${j.group.restaurant.id}`); setMenu(m.dishes); } } } catch (e) { setError((e as Error).message); }
  };

  const remove = async (dish_id: string) => {
    if (!name.trim()) return;
    try { const j = await api<{ group: GroupCart }>(`/api/public/groups/${id}/items/${dish_id}?contributor=${encodeURIComponent(name.trim())}`, { method: 'DELETE' }); setGroup(j.group); } catch (e) { setError((e as Error).message); }
  };

  if (error && !group) return <div className="auth-wrap"><div className="auth-card"><h1>Group cart</h1><div className="error">{error}</div></div></div>;
  if (!group) return <div className="auth-wrap"><div className="muted">Loading group cart…</div></div>;

  const activeRestaurant = group.restaurant ?? localRestaurant;
  const filtered = (menu ?? []).filter((d) => !query.trim() || d.name.toLowerCase().includes(query.trim().toLowerCase()));
  const mine = group.items.filter((i) => i.added_by.toLowerCase() === (name.trim() || 'guest').toLowerCase());
  return (
    <div className="guest-wrap">
      <header>
        <div className="brand"><span className="logo">🪄</span> Twiggy · group order</div>
        <span className="pill">{group.owner_name}'s group cart</span>
      </header>
      <main className="guest-main">
        <section className="chat">
          <div className="messages">
            <div className="panel">
              <h3>{activeRestaurant ? `Adding to ${activeRestaurant.name}` : 'Pick a restaurant to start the group cart'}</h3>
              <label style={{ display: 'block', marginBottom: 10 }}>Your name<br /><input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Priya" style={{ padding: '8px 10px', borderRadius: 8, border: '1px solid var(--line)', background: 'var(--panel2)', color: 'var(--text)' }} /></label>
              {!activeRestaurant && (
                <>
                  <p className="muted">This group cart is empty. Choose the restaurant everyone will order from:</p>
                  <div className="suggestions">{restaurants.map((r) => <button key={r.id} onClick={() => setPickRestaurant(r.id)} className={pickRestaurant === r.id ? 'active' : ''}>{r.name} · {r.cuisine} · {r.city}</button>)}</div>
                  {pickRestaurant && <button className="primary small" style={{ marginTop: 10 }} onClick={async () => { const m = await api<{ dishes: MenuDish[] }>(`/api/public/menu/${pickRestaurant}`); setMenu(m.dishes); const r = restaurants.find((x) => x.id === pickRestaurant); setLocalRestaurant(r ? { id: r.id, name: r.name } : null); }}>Load menu</button>}
                </>
              )}
              {activeRestaurant && menu && (
                <>
                  <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search dishes…" style={{ width: '100%', margin: '10px 0', padding: '8px 10px', borderRadius: 8, border: '1px solid var(--line)', background: 'var(--panel2)', color: 'var(--text)' }} />
                  <div className="menu-list">
                    {filtered.slice(0, 40).map((d) => (
                      <div key={d.id} className="menu-row">
                        <span className={`vegdot ${d.veg_type === 'veg' ? 'green' : d.veg_type === 'egg' ? 'amber' : 'red'}`} />
                        <span className="nm">{d.name}</span>
                        <span className="muted">{inr(d.price)}</span>
                        <button className="primary small" disabled={group.status !== 'open'} onClick={() => add(d.id, 1)}>{group.status === 'open' ? '+ Add' : 'Closed'}</button>
                      </div>
                    ))}
                  </div>
                </>
              )}
              {error && <div className="error" style={{ marginTop: 8 }}>{error}</div>}
            </div>
          </div>
        </section>
        <aside className="side">
          <div className="panel">
            <h3>Shared cart · {inr(group.total)}</h3>
            {group.status !== 'open' && <p className="warn">{group.status === 'ordered' ? 'This group order has been placed.' : 'The host has closed this cart — you can still view it.'}</p>}
            {group.items.length === 0 ? <p className="muted">No items yet.</p> : (
              <ul className="cart-items">
                {group.items.map((i) => (
                  <li key={`${i.added_by}-${i.dish_id}`}>
                    <span className={`vegdot ${i.veg_type === 'veg' ? 'green' : i.veg_type === 'egg' ? 'amber' : 'red'}`} />
                    <span className="qty">{i.qty}×</span> <span className="nm">{i.name}</span>
                    <span className="pill who">{i.added_by}</span>
                    <span className="lt">{inr(i.line_total)}</span>
                    {i.added_by.toLowerCase() === (name.trim() || 'guest').toLowerCase() && <button className="ghost small" onClick={() => remove(i.dish_id)}>remove</button>}
                  </li>
                ))}
              </ul>
            )}
            {mine.length > 0 && <p className="muted small">You added {mine.reduce((s, i) => s + i.qty, 0)} item(s) — {inr(mine.reduce((s, i) => s + i.line_total, 0))}.</p>}
            <p className="muted small">The host ({group.owner_name}) reviews and places the final order.</p>
          </div>
        </aside>
      </main>
    </div>
  );
}
