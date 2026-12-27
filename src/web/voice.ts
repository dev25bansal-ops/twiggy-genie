/**
 * Voice ordering helpers (bonus): speech in (Web Speech API SpeechRecognition) and speech out
 * (SpeechSynthesis). Both are browser-native and need no key or server.
 *
 * Uses `globalThis` lookups so the module also type-checks / runs under Node (tests): every
 * helper degrades to a no-op when the browser APIs are missing.
 */

interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((ev: { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null;
  onerror: ((ev: { error: string }) => void) | null;
  onend: (() => void) | null;
}

type RecognitionCtor = new () => SpeechRecognitionLike;
interface SynthLike { cancel(): void; speak(u: unknown): void }
interface UttCtor { new (text: string): { lang: string; rate: number } }

function g(): Record<string, unknown> {
  return globalThis as unknown as Record<string, unknown>;
}
function recognitionCtor(): RecognitionCtor | undefined {
  const w = g();
  return (w.SpeechRecognition ?? w.webkitSpeechRecognition) as RecognitionCtor | undefined;
}
function synth(): SynthLike | undefined {
  return g().speechSynthesis as SynthLike | undefined;
}

let recognition: SpeechRecognitionLike | null = null;

export function voiceSupported(): boolean {
  return typeof recognitionCtor() === 'function';
}

/** Start dictation. `onText(text, isFinal)` fires with interim and final transcripts. */
export function startDictation(onText: (text: string, isFinal: boolean) => void, onEnd?: () => void): void {
  const Ctor = recognitionCtor();
  if (!Ctor) return;
  try { recognition?.abort(); } catch { /* ignore */ }
  const rec = new Ctor();
  recognition = rec;
  const nav = g().navigator as { language?: string } | undefined;
  rec.lang = nav?.language?.startsWith('hi') ? 'hi-IN' : 'en-IN';
  rec.continuous = false;
  rec.interimResults = true;
  rec.maxAlternatives = 1;
  rec.onresult = (ev) => {
    let interim = '';
    let final = '';
    for (let i = ev.resultIndex; i < ev.results.length; i++) {
      const r = ev.results[i];
      if (r.isFinal) final += r[0].transcript; else interim += r[0].transcript;
    }
    if (final) onText(final.trim(), true);
    else if (interim) onText(interim.trim(), false);
  };
  rec.onerror = () => { onEnd?.(); };
  rec.onend = () => { if (recognition === rec) recognition = null; onEnd?.(); };
  try { rec.start(); } catch { /* already started */ }
}

export function stopDictation(): void {
  try { recognition?.stop(); } catch { /* ignore */ }
  recognition = null;
}

/** Speak a reply aloud; strips markdown so the bot doesn't read asterisks. */
export function speak(text: string): void {
  const s = synth();
  const Utt = g().SpeechSynthesisUtterance as UttCtor | undefined;
  if (!s || !Utt) return;
  const clean = text
    .replace(/[#*_`>|]/g, ' ')
    .replace(/₹/g, ' rupees ')
    .replace(/→/g, ' to ')
    .replace(/×/g, ' times ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 600);
  if (!clean) return;
  try {
    s.cancel();
    const u = new Utt(clean);
    u.lang = 'en-IN';
    u.rate = 1.05;
    s.speak(u);
  } catch { /* ignore */ }
}

export function stopSpeaking(): void {
  try { synth()?.cancel(); } catch { /* ignore */ }
}
