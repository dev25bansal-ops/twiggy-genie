// Smoke test: drive the Twiggy MCP server with the official SDK client over Streamable HTTP.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const BASE = process.env.BASE ?? 'http://127.0.0.1:8787';

async function evalToken(profile: Record<string, unknown>): Promise<string> {
  const r = await fetch(`${BASE}/api/eval/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(profile) });
  const j = await r.json() as { token: string };
  return j.token;
}

async function connect(token: string) {
  const client = new Client({ name: 'smoke-client', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
  await client.connect(transport);
  return client;
}

type ToolOut = { ok: boolean; [k: string]: unknown };
async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolOut> {
  const res = await client.callTool({ name, arguments: args });
  const sc = (res as { structuredContent?: ToolOut }).structuredContent;
  if (sc) return sc;
  const text = (res as { content: Array<{ text?: string }> }).content?.[0]?.text ?? '{}';
  return JSON.parse(text) as ToolOut;
}

const profile = { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 300 };
const token = await evalToken(profile);
const client = await connect(token);

const tools = await client.listTools();
console.log('tools:', tools.tools.map((t) => t.name).join(', '));

const search = await call(client, 'search_restaurants', { cuisine: 'South Indian', max_eta: 40, open_now: true });
const list = (search.restaurants as Array<{ id: string; name: string; eta_minutes: number; is_open: boolean }>) ?? [];
console.log('search:', search.count, list.slice(0, 3).map((r) => `${r.id} ${r.name} eta=${r.eta_minutes} open=${r.is_open}`));

const menu = await call(client, 'get_menu', { restaurant_id: list[0]?.id ?? 'R001' });
const dishes = (menu.dishes as Array<{ id: string; name: string; price: number; safe_for_user?: boolean; allergens: string[] }>) ?? [];
const safe = dishes.find((d) => d.safe_for_user && d.allergens.length === 0);
console.log('menu:', menu.count, 'dishes; first safe:', safe && `${safe.id} ${safe.name} ₹${safe.price}`);

const added = await call(client, 'add_to_cart', { dish_id: safe!.id, qty: 1 });
console.log('add_to_cart ok:', added.ok, added.message);

// guardrail: try adding a non-veg dish (should fail with DIET_CONFLICT / NOT in menu for veg only)
const menu2 = await call(client, 'get_menu', { restaurant_id: 'R001' });
const nonveg = (menu2.dishes as Array<{ id: string; veg_type: string }>).find((d) => d.veg_type !== 'veg');
const blocked = await call(client, 'add_to_cart', { dish_id: nonveg!.id });
console.log('guardrail non-veg:', blocked.ok, blocked.error_code);

const cart = await call(client, 'view_cart');
console.log('cart total:', (cart.cart as { total: number }).total, 'items:', (cart.cart as { items: Array<{ name: string; qty: number }> }).items.map((i) => `${i.qty}x ${i.name}`));

// place without confirmation must fail
const noConf = await call(client, 'place_order', { confirmation_id: 'cfm_fake' });
console.log('place_order fake id:', noConf.ok, noConf.error_code);

const preview = await call(client, 'preview_order');
console.log('preview ok:', preview.ok, 'id:', String(preview.confirmation_id).slice(0, 12), 'total:', preview.total, 'eta:', preview.eta_minutes, 'extra:', preview.requires_extra_confirmation);

const placed = await call(client, 'place_order', { confirmation_id: preview.confirmation_id });
console.log('place_order ok:', placed.ok, (placed.order as { id: string; status: string })?.id, (placed.order as { status: string })?.status);

const reused = await call(client, 'place_order', { confirmation_id: preview.confirmation_id });
console.log('reuse confirmation:', reused.ok, reused.error_code);

const track = await call(client, 'track_order', { order_id: (placed.order as { id: string }).id });
console.log('track:', track.ok, (track.order as { status: string }).status);

const cancel = await call(client, 'cancel_order', { order_id: (placed.order as { id: string }).id, reason: 'smoke test' });
console.log('cancel:', cancel.ok, (cancel.order as { status: string }).status);

await client.close();
console.log('SMOKE OK');
