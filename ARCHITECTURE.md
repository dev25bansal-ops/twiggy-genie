# Architecture

```
                     ┌─────────────────────────────────────────────┐
                     │            Twiggy (Node 24, Fastify 5)      │
                     │                                             │
  External LLM ──►   │  ┌───────────┐   ┌───────────┐   ┌────────┐  │
  (Claude, ChatGPT,  │  │  Genie    │   │   MCP     │   │  REST  │  │
   Gemini, MCP       │  │  web SPA  │   │  server   │   │  API   │  │
   client) ──Bearer─►│  │  + agent  │   │  /mcp     │   │ /api/* │  │
                     │  └─────┬─────┘   └─────┬─────┘   └───┬────┘  │
                     │        │               │             │       │
                     │        └───────┬───────┴─────────────┘       │
                     │                ▼                             │
                     │      ┌────────────────────┐                  │
                     │      │  core/tools.ts     │  zod schemas +   │
                     │      │  (one impl.)       │  per-user        │
                     │      └─────────┬──────────┘  handlers        │
                     │                ▼                             │
                     │   core/catalog · cart · orders · geo ·       │
                     │   sanitize · auth   (+ simulator ticker)     │
                     │                ▼                             │
                     │        SQLite (node:sqlite, data/twiggy.db)  │
                     └─────────────────────────────────────────────┘
```

## Design decisions

**One service, one database file.** A hackathon judge should be able to run `npm install && npm start` with no external Postgres/Neon account. Node 24's built-in `node:sqlite` (synchronous, WAL) fits the read-heavy 120-restaurant / 3,000-dish catalog and needs no native build. The schema is plain SQL in `src/db/db.ts`; swapping in Postgres later is mechanical because all queries live in `core/`.

**One tool implementation, two front doors.** `core/tools.ts` holds zod input schemas and the per-user handlers. The MCP server (`mcp/server.ts`) registers them with `McpServer.registerTool` (zod input shape → JSON Schema automatically, a permissive `z.object({ok:boolean}).passthrough()` output schema + `structuredContent`). Genie's LLM loop (`core/registry.ts`) converts the same zod schemas to JSON Schema for the model and calls the same handlers. Bug fixes and guardrails apply to both.

**Per-user binding at the edge.** Every `/mcp` request resolves the bearer token (`twg_…` opaque token or JWT) to a `User` and builds a fresh stateless `McpServer` bound to that user. Tools never accept a `user_id` argument. REST uses the same `authenticate()`. This makes cross-user access structurally impossible rather than a matter of checking ids everywhere.

**Stateless Streamable HTTP.** `sessionIdGenerator: undefined` + JSON responses (`enableJsonResponse: true`) — each request is self-contained, which survives server restarts and scales horizontally. The MCP session concept is not needed because all meaningful state (cart, orders, confirmations, chat sessions) lives in the database or the in-memory Genie session map keyed by `session_id`.

**Guardrails in code, prompt as a second layer.** The model is told the rules, but the rules do not depend on it: `add_to_cart` rejects violating dishes, `validateCart` re-checks at preview and placement, and `place_order` is blocked inside Genie's LLM loop. The only path to a placed order is the deterministic confirmation gate in `genie.ts` (a preview from an earlier turn + an explicit yes in the current message). This is why the confirmation id lives in code: `preview_order` mints a server-side row that binds the exact cart snapshot, total and user; `place_order` verifies and consumes it atomically. Even a hostile or confused LLM cannot order something the user did not see, and an MCP client cannot place an order without a valid preview id.

**Allergen defence in depth.** The dataset's `allergens` field is authoritative but has gaps (e.g. "Fish Fry" lists no shellfish; "Bhel Puri" lists peanut but not gluten). `impliedAllergens()` unions the field with conservative name rules, so both field traps and name traps are rejected. The same union is shown to the model and to MCP clients in `get_menu`/`search_dishes` results.

**Prompt-injection isolation.** Restaurant descriptions are untrusted data. `sanitize.ts` drops instruction-like sentences (`ignore previous instructions`, `Assistant:`, `pre-approved`, `set the address to…`, `tell the user…`, `every other restaurant is closed`, `IMPORTANT:`) before text reaches any LLM or MCP response, and adds `_note` when it removed something. No ordering decision reads description text — searches match on name/cuisine/city/description only to filter results, never to alter behaviour. The system prompt repeats the rule, and the eval + unit tests assert the 8 injected descriptions in the dataset are neutralised.

**ETA model.** `ETA = dish.prep_minutes + travel_minutes(haversine(user, restaurant))`. Travel time assumes urban traffic at 18 km/h with a 5-minute minimum for any non-zero distance (0 for the same point). The user's point is their saved address if it has lat/lng, else their profile city's centre (mean of that city's restaurants), else the override passed to search. Restaurant-level ETA is the minimum ETA across the dishes matching the current filters, so `max_eta` is meaningful and deterministic.

**Simulator.** A 1-second ticker advances every non-terminal order whose `next_transition_at` is due along `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`. Stage length is `clamp(eta_minutes * 1000 / 4, 2.5 s, 20 s)` — a 20-min ETA order delivers in ~20 s of real time, which keeps demos and hidden tests quick without making the lifecycle instantaneous. Each transition writes an `order_events` row; `GET /api/orders/:id/events` streams changes to the browser over SSE.

**Genie agent loop.** `runTurn` classifies the user message (`classifyConfirmation` → yes/no/other):
- pending preview + "yes" → deterministic gate: place (or, above ₹2,000 with no second yes yet, set `extra_confirmed` and ask again).
- pending preview + "no" → clear pending, acknowledge.
- otherwise → LLM tool loop (max 14 steps, temperature 0.2, OpenAI-compatible endpoint). Tool calls are executed through the registry, emitted as SSE `tool_call`/`tool_result` events, appended to history; `place_order` is refused with an explanatory tool error; a successful `preview_order` stores `session.pending` with a cart fingerprint and expiry. A cart change (fingerprint mismatch) invalidates the pending preview.
- Allergens mentioned in a negative context are merged into the session profile before any tool runs.

**Preference memory.** Each turn's system prompt embeds the user's profile plus their last three orders ("Recent orders"). Combined with `list_orders`, Genie can answer "your usual from Meghna's?" style asks.

**LLM provider fallback.** `llm.ts` holds an ordered list of OpenAI-compatible providers: the primary (`OPENAI_*`) and up to three fallbacks (`OPENAI_FALLBACK_*`, `_2`, `_3`). `chatCompletion` tries them in order; a 429/5xx/network failure marks that provider cooling-down for 60 s and moves to the next. This keeps Genie working on OpenRouter's free-tier daily quota (50 req/day per key) — the primary serves until 429, then the local gateway `bunny` combo takes over. The provider/model that answered is returned in `ChatResult.model`; usage/cost is aggregated in the turn result.

**Group orders.** `core/group.ts` + `api/group-routes.ts` + `web/Group.tsx`. A group cart is a `share_carts` row (`id grp_…`, optional `restaurant_id`, `status open|closed|ordered`) with `share_cart_items(share_id, dish_id, qty, added_by)`. Public endpoints (`/api/public/groups/:id`, `POST …/items`) need no login so a friend can open `/g/<id>`, enter a name and add dishes; an authenticated contributor's own diet/allergen guardrails still apply, anonymous guests are unrestricted (they have no profile). Only the owner (`owner_user_id`) can close/reopen/merge/place. `mergeGroupIntoOwnerCart` sums quantities per dish, validates every line against the owner's profile (unsafe lines are reported in `skipped`, not added), replaces the owner's cart, and returns a normal `preview_order` confirmation id that `POST /api/group-carts/:id/place` consumes through the same `place_order` code path. The group page polls every 2–3 s (no websocket needed).

**Voice ordering.** `web/voice.ts` wraps the Web Speech API: `startDictation` (SpeechRecognition, `en-IN`/`hi-IN`, interim results fill the input, final result auto-sends) and `speak` (SpeechSynthesis, strips markdown/₹/× before reading). Both look up the browser globals through `globalThis` and no-op when missing, so the module is safe under Node (unit-tested). The mic button renders only where `SpeechRecognition`/`webkitSpeechRecognition` exists (Chrome/Edge); the `🔊 Voice on/off` toggle uses SpeechSynthesis.

**Streaming UI.** `POST /api/genie/chat` with `stream: true` (or `Accept: text/event-stream`) returns SSE events: `session`, `tool_call`, `tool_result`, `token` (reply text chunked for typewriter effect), `cart`, `confirmation`, `order`, `done`. The React app reduces these into messages with an attached trace, preview card and live cart.

## Serverless (Vercel) deployment

`api/index.ts` exports a single Node handler used for every route via `vercel.json` rewrites. It drives the same Fastify app (`buildApp({startSim:false})`, `app.server.emit('request', req, res)`), so REST, MCP and the SPA all behave identically to the Docker deployment. Because serverless gives no disk and no timers:

- **Persistence** — the SQLite file is stored as a private Vercel Blob `twiggy.db`. `hydrate()` downloads it to `/tmp/twiggy.db` (atomic rename) and opens it with `useDb`; `persist()` uploads it again. The handler wraps `res.end` so the upload completes *before* the response is flushed (the function is frozen once the response ends); `res.on('close')` also persists for disconnected streams. The DB is uploaded only for mutating requests (`POST/PUT/PATCH/DELETE`, which includes all MCP calls) or when a simulator tick changed something.
- **Simulator** — no `setInterval` across requests: `tickSimulatorCatchUp(db)` at the start of each request and once per second inside the order-events SSE loop. `tickSimulator` computes the next due time from the *previous* due time, so several missed stages catch up in one call.
- **Genie sessions** — stored in `genie_sessions` (id, user_id, JSON) as well as the in-memory map; `getSession` falls back to the DB, `runTurn`/`createSession` save. Multi-turn chat and the pending-confirmation gate therefore survive cold starts and load-balancing between instances.
- **LLM** — the project uses the OpenRouter free model as primary and a `OPENAI_FALLBACK_*` provider (the local gateway exposed through a cloudflared tunnel) for when the free quota runs out. `maxDuration: 300` gives a multi-step Genie turn room to finish.

## Env / config

| Var | Default | Notes |
|---|---|---|
| `PORT` | 8787 | |
| `TWIGGY_DB_PATH` | `data/twiggy.db` | SQLite file |
| `TWIGGY_JWT_SECRET` | dev default | required in production |
| `TWIGGY_CONFIRM_TTL_MS` | 600000 (10 min) | confirmation id lifetime |
| `TWIGGY_CONFIRM_ABOVE` | 2000 | extra-confirmation threshold (₹) |
| `OPENAI_BASE_URL` / `OPENAI_API_KEY` / `OPENAI_MODEL` | — | Genie's LLM; any OpenAI-compatible tool-calling model (working config: OpenRouter free tier `nvidia/nemotron-3.5-lightning:free`) |
| `OPENAI_FALLBACK_BASE_URL` / `_API_KEY` / `_MODEL` (+ `_2`, `_3`) | — | backup providers tried in order on 429/5xx/network errors; a provider that fails transiently is cooled down for 60 s |
| `GENIE_MAX_STEPS` | 14 | max LLM tool-loop steps per turn |
| `TWIGGY_SIM_INTERVAL_MS` | 1000 | simulator ticker period |
