import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Project root: works from src/ (tsx) and from dist/server/ (compiled). */
function findServerRoot(): string {
  const candidates = [path.resolve(__dirname, '..'), path.resolve(__dirname, '..', '..')];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, 'data', 'restaurants.json'))) return c;
  }
  return candidates[0];
}
export const SERVER_ROOT = findServerRoot();
export const REPO_ROOT = path.resolve(SERVER_ROOT, '..');

dotenv.config({ path: path.join(REPO_ROOT, '.env') });
dotenv.config({ path: path.join(REPO_ROOT, 'twiggy', '.env') });

function num(name: string, fallback: number): number {
  const v = process.env[name];
  if (!v) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

const isProd = process.env.NODE_ENV === 'production';

export const config = {
  port: num('PORT', 8787),
  host: process.env.HOST ?? '0.0.0.0',
  isProd,
  jwtSecret: process.env.TWIGGY_JWT_SECRET ?? (isProd ? '' : 'twiggy-dev-secret-change-me'),
  jwtExpiry: process.env.TWIGGY_JWT_EXPIRY ?? '30d',
  dbPath: process.env.TWIGGY_DB_PATH ?? path.join(SERVER_ROOT, 'data', 'twiggy.db'),
  dataDir: path.join(SERVER_ROOT, 'data'),
  publicDir: path.join(SERVER_ROOT, 'dist', 'web'),
  // LLM for the Genie agent (any OpenAI-compatible endpoint: OpenAI, Groq, OpenRouter, local gateway…)
  llm: {
    baseUrl: process.env.OPENAI_BASE_URL ?? '',
    apiKey: process.env.OPENAI_API_KEY ?? '',
    model: process.env.OPENAI_MODEL ?? '',
    /** Extra OpenAI-compatible providers tried when the primary is rate-limited/down: OPENAI_FALLBACK_BASE_URL/_API_KEY/_MODEL, then _2, _3… */
    fallbacks: [1, 2, 3].map((i) => ({
      baseUrl: process.env[i === 1 ? 'OPENAI_FALLBACK_BASE_URL' : `OPENAI_FALLBACK_BASE_URL_${i}`] ?? '',
      apiKey: process.env[i === 1 ? 'OPENAI_FALLBACK_API_KEY' : `OPENAI_FALLBACK_API_KEY_${i}`] ?? '',
      model: process.env[i === 1 ? 'OPENAI_FALLBACK_MODEL' : `OPENAI_FALLBACK_MODEL_${i}`] ?? '',
    })).filter((f) => f.baseUrl && f.model),
    maxSteps: num('GENIE_MAX_STEPS', 14),
  },
  // Confirmation ids
  confirmationTtlMs: num('TWIGGY_CONFIRM_TTL_MS', 10 * 60 * 1000),
  // Guardrail: orders above this value need an explicit re-confirmation
  confirmAboveTotal: num('TWIGGY_CONFIRM_ABOVE', 2000),
  // Repeat order (multi-turn confirmation handling) TTL
  repeatOrderTtlMs: num('TWIGGY_REPEAT_TTL_MS', 5 * 60 * 1000),
  // Order status simulator ticks (ms per stage in real time; tests can set TWIGGY_SIM_SPEED)
  simulator: {
    intervalMs: num('TWIGGY_SIM_INTERVAL_MS', 1000),
    autoStart: process.env.TWIGGY_SIM_AUTOSTART !== '0',
  },
} as const;

export function assertConfig(): void {
  if (config.isProd && !config.jwtSecret) {
    throw new Error('TWIGGY_JWT_SECRET must be set in production');
  }
}
