import { describe, expect, it, vi } from 'vitest';
import { chunkTextForTts } from '@/core/api/persian-tts';
import { SpeechEngine } from '@/features/text-to-speech';

describe('SpeechEngine', () => {
  it('transitions to playing on play', async () => {
    const states: string[] = [];
    const synth = window.speechSynthesis;
    const speakSpy = vi.spyOn(synth, 'speak').mockImplementation((utterance) => {
      const handler = utterance.onstart as ((ev: Event) => void) | null;
      handler?.(new Event('start'));
    });

    const engine = new SpeechEngine(
      synth,
      (state) => states.push(state),
      () => undefined,
    );
    engine.configure({
      rate: 1,
      pitch: 1,
      volume: 1,
      voiceURI: '',
      preferPersian: true,
      provider: 'browser',
      autoReadOnEnable: false,
    });

    await engine.play(['First paragraph']);
    expect(speakSpy).toHaveBeenCalled();
    expect(states).toContain('playing');
  });

  it('stops speech', async () => {
    const engine = new SpeechEngine(
      window.speechSynthesis,
      () => undefined,
      () => undefined,
    );
    engine.configure({
      rate: 1,
      pitch: 1,
      volume: 1,
      voiceURI: '',
      preferPersian: true,
      provider: 'browser',
      autoReadOnEnable: false,
    });
    await engine.play(['Hello']);
    engine.stop();
    expect(engine.getState()).toBe('stopped');
  });

  it('keeps short paragraphs whole and splits long ones at sentence boundaries', () => {
    expect(chunkTextForTts('جمله اول. جمله دوم؟ ادامه متن.')).toEqual([
      'جمله اول. جمله دوم؟ ادامه متن.',
    ]);
    const long =
      'این جمله اول است و به اندازه کافی طولانی است تا تست شود. این جمله دوم است که باید در بخش بعدی خوانده شود.';
    expect(chunkTextForTts(long, 65)).toEqual([
      'این جمله اول است و به اندازه کافی طولانی است تا تست شود.',
      'این جمله دوم است که باید در بخش بعدی خوانده شود.',
    ]);
  });

  it('ignores stale utterances from a superseded play call', async () => {
    const spoken: string[] = [];
    const utterances: SpeechSynthesisUtterance[] = [];
    const synth = window.speechSynthesis;
    vi.spyOn(synth, 'speak').mockImplementation((utterance) => {
      utterances.push(utterance);
      const onstart = utterance.onstart as ((ev: Event) => void) | null;
      onstart?.(new Event('start'));
    });

    const engine = new SpeechEngine(
      synth,
      () => undefined,
      (_index, text) => spoken.push(text),
    );
    engine.configure({
      rate: 1,
      pitch: 1,
      volume: 1,
      voiceURI: '',
      preferPersian: true,
      provider: 'browser',
      autoReadOnEnable: false,
    });

    await engine.play(['اول قدیمی', 'دوم قدیمی']);
    const staleUtterance = utterances[0]!;

    await engine.play(['اول جدید', 'دوم جدید']);
    // Simulate late onend from the superseded first run.
    (staleUtterance.onend as ((ev: Event) => void) | null)?.(new Event('end'));

    expect(spoken).toEqual(['اول قدیمی', 'اول جدید']);
  });
});
