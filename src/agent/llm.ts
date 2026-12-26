/**
 * Minimal OpenAI-compatible chat client (fetch only) with tool calling.
 * Works with OpenAI, Groq, OpenRouter, a local gateway, etc.
 * Auto-detects SSE responses even when stream:false was requested (some gateways always stream).
 */
import { config } from '../config.js';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ChatTool {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface ChatResult {
  message: ChatMessage;
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number; cost?: number };
  model: string;
}

export class LlmNotConfiguredError extends Error {
  constructor() { super('LLM is not configured. Set OPENAI_BASE_URL, OPENAI_API_KEY and OPENAI_MODEL.'); }
}

export function llmConfigured(): boolean {
  return !!(config.llm.baseUrl && config.llm.model);
}

export async function chatCompletion(opts: {
  messages: ChatMessage[];
  tools?: ChatTool[];
  toolChoice?: 'auto' | 'none' | 'required';
  temperature?: number;
  maxTokens?: number;
  model?: string;
  signal?: AbortSignal;
}): Promise<ChatResult> {
  if (!llmConfigured()) throw new LlmNotConfiguredError();
  const url = `${config.llm.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const body: Record<string, unknown> = {
    model: opts.model ?? config.llm.model,
    messages: opts.messages,
    temperature: opts.temperature ?? 0.2,
    max_tokens: opts.maxTokens ?? 1200,
    stream: false,
  };
  if (opts.tools?.length) {
    body.tools = opts.tools;
    body.tool_choice = opts.toolChoice ?? 'auto';
  }
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', ...(config.llm.apiKey ? { authorization: `Bearer ${config.llm.apiKey}` } : {}) },
    body: JSON.stringify(body),
    signal: opts.signal,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`LLM request failed (${res.status}): ${text.slice(0, 300)}`);
  }
  const ct = res.headers.get('content-type') ?? '';
  const raw = await res.text();
  if (ct.includes('text/event-stream') || raw.trimStart().startsWith('data:')) {
    return parseSse(raw, body.model as string);
  }
  const j = JSON.parse(raw) as { model?: string; choices: Array<{ message: ChatMessage }>; usage?: ChatResult['usage'] };
  const msg = j.choices[0]?.message ?? { role: 'assistant', content: '' };
  return { message: normalizeMessage(msg), usage: j.usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }, model: j.model ?? (body.model as string) };
}

function normalizeMessage(m: ChatMessage): ChatMessage {
  const out: ChatMessage = { role: m.role ?? 'assistant', content: m.content ?? '' };
  if (m.tool_calls?.length) {
    out.tool_calls = m.tool_calls.map((tc, i) => ({
      id: tc.id || `call_${i}`, type: 'function',
      function: { name: tc.function?.name ?? '', arguments: typeof tc.function?.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function?.arguments ?? {}) },
    }));
    if (!out.content) out.content = null;
  }
  return out;
}

function parseSse(raw: string, requestedModel: string): ChatResult {
  let content = '';
  let model = requestedModel;
  const toolCalls = new Map<number, { id: string; name: string; args: string }>();
  let usage: ChatResult['usage'] = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    interface StreamToolCall { index?: number; id?: string; function?: { name?: string; arguments?: string } }
    interface StreamDelta { content?: string | null; tool_calls?: StreamToolCall[] }
    let j: { model?: string; usage?: ChatResult['usage']; choices?: Array<{ delta?: StreamDelta; message?: ChatMessage }> };
    try { j = JSON.parse(data); } catch { continue; }
    if (j.model) model = j.model;
    if (j.usage) usage = j.usage;
    for (const ch of j.choices ?? []) {
      const d: StreamDelta | undefined = ch.delta ?? (ch.message as StreamDelta | undefined);
      if (!d) continue;
      if (typeof d.content === 'string') content += d.content;
      for (const tc of d.tool_calls ?? []) {
        const idx = tc.index ?? 0;
        const e = toolCalls.get(idx) ?? { id: '', name: '', args: '' };
        if (tc.id) e.id = tc.id;
        if (tc.function?.name) e.name = tc.function.name;
        if (tc.function?.arguments) e.args += tc.function.arguments;
        toolCalls.set(idx, e);
      }
    }
  }
  const message: ChatMessage = { role: 'assistant', content: toolCalls.size ? (content || null) : content };
  if (toolCalls.size) {
    message.tool_calls = [...toolCalls.entries()].sort((a, b) => a[0] - b[0]).map(([i, e]) => ({ id: e.id || `call_${i}`, type: 'function' as const, function: { name: e.name, arguments: e.args || '{}' } }));
  }
  return { message, usage, model };
}
