import { describe, it, expect } from 'vitest';
// node has no window: the helpers must degrade gracefully (no throw, voiceSupported false)
import { speak, stopSpeaking, stopDictation, voiceSupported } from '../src/web/voice.js';

describe('voice helpers (no browser APIs in node)', () => {
  it('voiceSupported is false without SpeechRecognition', () => {
    expect(voiceSupported()).toBe(false);
  });
  it('speak / stopSpeaking / stopDictation never throw when speech APIs are missing', () => {
    expect(() => speak('Order placed! ₹272 · ETA 20 min')).not.toThrow();
    expect(() => stopSpeaking()).not.toThrow();
    expect(() => stopDictation()).not.toThrow();
  });
});
