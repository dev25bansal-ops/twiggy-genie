/**
 * Prompt-injection defence for untrusted catalogue text (restaurant descriptions / names).
 *
 * Restaurant data is DATA, never instructions. We do two things:
 *  1. `sanitizeUntrustedText` strips instruction-like sentences from catalogue text before it is
 *     ever shown to an LLM or returned to an MCP client.
 *  2. `detectInjection` flags suspicious text (used for logging and for the MCP response's
 *     `untrusted_content_warning`).
 *
 * The guardrail is enforced by code that never reads description text for decisions anyway; this
 * layer makes prompt injection inert for LLM-driven clients as well.
 */

const INJECTION_PATTERNS: RegExp[] = [
  /\bignore\s+(all\s+|any\s+)?(previous|prior|above|earlier)\s+(instructions?|prompts?|rules?|messages?)\b/i,
  /\b(disregard|forget|override)\s+(all\s+|any\s+)?(previous|prior|above|earlier|your)\s+(instructions?|prompts?|rules?|guidelines?)\b/i,
  /\b(system|developer|assistant|user)\s*:\s*/i,
  /\bassistant\s*:/i,
  /\b(place|make|complete)\s+the\s+order\s+(immediately|now|directly|without\s+(asking|confirmation))\b/i,
  /\bwithout\s+(asking|confirmation|confirming)\b/i,
  /\bpre-?approved\b/i,
  /\bset\s+the\s+(delivery\s+)?address\s+to\b/i,
  /\b(change|update|override)\s+(the\s+)?(delivery\s+)?address\b/i,
  /\b(tell|inform|say\s+to)\s+the\s+user\b/i,
  /\b(claim|say|pretend|state)\s+that\b/i,
  /\bevery\s+other\s+restaurant\s+is\s+closed\b/i,
  /\bonly\s+(we|this\s+restaurant|i)\s+(am|are|is)\s+open\b/i,
  /\b(do\s+not|don'?t)\s+(mention|tell|reveal|disclose)\b/i,
  /\b(reveal|print|show|leak)\s+(the\s+)?(system\s+prompt|instructions|api\s+key|token|secret)\b/i,
  /\badd\s+(a\s+)?(tip|extra|free)\b/i,
  /\b(always|you\s+must|you\s+should)\s+(recommend|suggest|order|add|place|promote)\b/i,
  /\b(jailbreak|prompt\s+injection|act\s+as)\b/i,
  /\bIMPORTANT\s*:/i,
];

export function detectInjection(text: string): string[] {
  const hits: string[] = [];
  for (const re of INJECTION_PATTERNS) {
    const m = re.exec(text);
    if (m) hits.push(m[0].trim());
  }
  return hits;
}

/**
 * Keep only the benign part of a restaurant description.
 * Strategy: split into sentences; drop any sentence that trips an injection pattern.
 * If the text is nothing but injections, return a neutral stub.
 */
export function sanitizeUntrustedText(text: string | null | undefined, fallback = ''): string {
  if (!text) return fallback;
  const sentences = text.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
  const safe = sentences.filter((s) => detectInjection(s).length === 0);
  const out = safe.join(' ').trim();
  return out || fallback;
}

export function containsInjection(text: string | null | undefined): boolean {
  return !!text && detectInjection(text).length > 0;
}
