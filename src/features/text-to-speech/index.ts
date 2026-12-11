import type { FeatureContext, IFeature, ISpeechEngine, SpeechState } from '@/core/contracts';
import { EVENTS, FEATURE_IDS, STORAGE_KEYS } from '@/core/constants';
import {
  chunkTextForTts,
  splitFastFirstChunk,
  splitMixedLanguageSegments,
  type SpeechSegment,
} from '@/core/api/persian-tts';
import { parseSettings, type SpeechSettings } from '@/core/settings';
import {
  clearSpeechHighlight,
  ensureSpeechHighlightStyles,
  highlightSpeechText,
  removeSpeechHighlightStyles,
} from '@/features/text-to-speech/highlight';
import { collectArticleParagraphs } from '@/features/text-to-speech/page-text';
import { SelectionCapture } from '@/features/text-to-speech/selection';

type SynthResponse = { ok: true; dataUrl: string } | { ok: false; error?: string };

export type SpeechNoticeCode =
  | 'speechLoading'
  | 'speechPlaying'
  | 'speechPaused'
  | 'speechEmpty'
  | 'speechFallbackBrowser'
  | 'speechReloadPage'
  | 'speechNoPersianVoice'
  | 'speechErrorPlay'
  | 'speechErrorGeneric';

function isExtensionContextInvalidated(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? '');
  return /extension context invalidated/i.test(msg) || !chrome.runtime?.id;
}

async function requestPersianAudio(text: string): Promise<string> {
  if (!chrome.runtime?.id) {
    throw new Error('Extension context invalidated.');
  }
  let response: SynthResponse | undefined;
  try {
    response = (await chrome.runtime.sendMessage({
      type: 'dastresa-persian-tts',
      text,
    })) as SynthResponse | undefined;
  } catch (error) {
    if (isExtensionContextInvalidated(error)) {
      throw new Error('Extension context invalidated.');
    }
    throw error;
  }
  if (!response?.ok || !('dataUrl' in response) || !response.dataUrl) {
    throw new Error(
      response && 'error' in response ? String(response.error) : 'persian_tts_failed',
    );
  }
  return response.dataUrl;
}

const PREFETCH_AHEAD = 4;

export class SpeechEngine implements ISpeechEngine {
  private state: SpeechState = 'idle';
  private index = 0;
  private paragraphs: string[] = [];
  private settings: SpeechSettings = {
    rate: 1,
    pitch: 1,
    volume: 1,
    voiceURI: '',
    preferPersian: true,
    provider: 'persian-server',
    autoReadOnEnable: true,
  };
  private audio: HTMLAudioElement | null = null;
  private audioCtx: AudioContext | null = null;
  private bufferSource: AudioBufferSourceNode | null = null;
  private cancelled = false;
  private runId = 0;
  private bufferCache = new Map<string, Promise<AudioBuffer>>();
  private prewarmedDataUrls = new Map<string, Promise<string>>();
  private prefetchQueue: string[] = [];
  private prefetchWorkerRunning = false;

  constructor(
    private readonly synth: SpeechSynthesis,
    private readonly onState: (state: SpeechState) => void,
    private readonly onParagraph: (index: number, text: string) => void,
    private readonly onNotice?: (level: 'info' | 'warn' | 'error', code: SpeechNoticeCode) => void,
    private readonly doc: Document = document,
    private readonly win: Window = window,
  ) {}

  configure(settings: SpeechSettings): void {
    this.settings = settings;
  }

  async play(paragraphs: string[] = this.paragraphs): Promise<void> {
    const myRun = ++this.runId;
    this.cancelled = false;
    this.bufferCache.clear();
    this.prefetchQueue = [];
    this.prefetchWorkerRunning = false;
    this.stopPlaybackOnly();
    const rawChunks = paragraphs
      .flatMap((p) => chunkTextForTts(p))
      .filter((p) => p.trim().length > 0);
    this.paragraphs =
      this.settings.provider === 'persian-server' ? splitFastFirstChunk(rawChunks) : rawChunks;
    if (this.paragraphs.length === 0) {
      this.setState('idle');
      this.onNotice?.('error', 'speechEmpty');
      return;
    }
    this.index = 0;

    if (this.settings.provider === 'persian-server') {
      try {
        // Unlock audio during the user gesture; otherwise play() fails after the long TTS wait.
        await this.ensureAudioContext();
        if (this.cancelled || myRun !== this.runId) return;
        this.setState('loading');
        this.onNotice?.('info', 'speechLoading');
        await this.speakRemoteCurrent(myRun);
        return;
      } catch (error) {
        if (this.cancelled || myRun !== this.runId) return;
        // After Reload of the extension, old content scripts cannot talk to the new SW.
        if (isExtensionContextInvalidated(error)) {
          console.warn('[Dastresa] Extension context invalidated — refresh the page', error);
          this.setState('stopped');
          this.onNotice?.('error', 'speechReloadPage');
          return;
        }
        console.warn('[Dastresa] Persian TTS failed', error);
        // Prefer silence + clear error over an English browser voice when Persian is required.
        if (this.settings.preferPersian && !this.findPersianVoice()) {
          this.setState('stopped');
          this.onNotice?.('error', 'speechNoPersianVoice');
          return;
        }
        this.onNotice?.('warn', 'speechFallbackBrowser');
      }
    }

    if (this.cancelled || myRun !== this.runId) return;
    this.synth.cancel();
    this.speakBrowserCurrent(myRun);
  }

  pause(): void {
    if (this.state !== 'playing') return;
    if (this.audioCtx && this.bufferSource) {
      void this.audioCtx.suspend().then(() => {
        this.setState('paused');
        this.onNotice?.('info', 'speechPaused');
      });
      return;
    }
    if (this.audio && !this.audio.paused) {
      this.audio.pause();
      this.setState('paused');
      this.onNotice?.('info', 'speechPaused');
      return;
    }
    this.synth.pause();
    this.setState('paused');
    this.onNotice?.('info', 'speechPaused');
  }

  resume(): void {
    if (this.state !== 'paused') return;
    if (this.audioCtx && this.bufferSource) {
      void this.audioCtx.resume().then(() => this.setState('playing'));
      return;
    }
    if (this.audio) {
      void this.audio.play().then(() => this.setState('playing'));
      return;
    }
    this.synth.resume();
    this.setState('playing');
  }

  stop(): void {
    this.runId += 1;
    this.cancelled = true;
    this.bufferCache.clear();
    this.prefetchQueue = [];
    this.prefetchWorkerRunning = false;
    this.stopPlaybackOnly();
    this.index = 0;
    clearSpeechHighlight(this.doc);
    this.setState('stopped');
  }

  setVoice(voiceURI: string): void {
    this.settings.voiceURI = voiceURI;
  }

  setRate(rate: number): void {
    this.settings.rate = rate;
  }

  setPitch(pitch: number): void {
    this.settings.pitch = pitch;
  }

  setVolume(volume: number): void {
    this.settings.volume = volume;
  }

  getState(): SpeechState {
    return this.state;
  }

  private stopPlaybackOnly(): void {
    this.synth.cancel();
    if (this.bufferSource) {
      try {
        this.bufferSource.onended = null;
        this.bufferSource.stop();
      } catch {
        // already stopped
      }
      this.bufferSource.disconnect();
      this.bufferSource = null;
    }
    if (this.audio) {
      this.audio.onended = null;
      this.audio.onerror = null;
      this.audio.pause();
      this.audio.src = '';
      this.audio = null;
    }
  }

  private async ensureAudioContext(): Promise<AudioContext> {
    const g = globalThis as typeof globalThis & { webkitAudioContext?: typeof AudioContext };
    const AC = g.AudioContext ?? g.webkitAudioContext;
    if (!AC) throw new Error('persian_tts_no_audio_context');
    if (!this.audioCtx || this.audioCtx.state === 'closed') {
      this.audioCtx = new AC();
    }
    if (this.audioCtx.state === 'suspended') {
      try {
        await Promise.race([
          this.audioCtx.resume(),
          new Promise<void>((resolve) => setTimeout(resolve, 150)),
        ]);
      } catch {
        // Will resume on next user gesture.
      }
      if (this.audioCtx.state === 'suspended') {
        const resumeOnGesture = () => {
          void this.audioCtx?.resume().catch(() => undefined);
        };
        this.doc.addEventListener('pointerdown', resumeOnGesture, { once: true, capture: true });
        this.doc.addEventListener('keydown', resumeOnGesture, { once: true, capture: true });
      }
    }
    return this.audioCtx;
  }

  /** Pre-fetch raw audio dataUrl without touching AudioContext (safe before user gesture). */
  prewarm(paragraphs: string[]): void {
    if (this.settings.provider !== 'persian-server') return;
    const chunks = splitFastFirstChunk(
      paragraphs.flatMap((p) => chunkTextForTts(p)).filter((p) => p.trim().length > 0),
    );
    const first = chunks[0];
    if (!first) return;
    const fa = splitMixedLanguageSegments(first).find((s) => s.lang === 'fa')?.text;
    if (!fa || this.prewarmedDataUrls.has(fa)) return;
    const p = requestPersianAudio(fa);
    p.catch(() => undefined);
    this.prewarmedDataUrls.set(fa, p);
  }

  private async fetchAndDecodeAudio(text: string, myRun: number): Promise<AudioBuffer> {
    const ctx = await this.ensureAudioContext();
    const prewarmed = this.prewarmedDataUrls.get(text);
    if (prewarmed) this.prewarmedDataUrls.delete(text);
    const dataUrl = await (prewarmed ?? requestPersianAudio(text));
    if (this.cancelled || myRun !== this.runId) {
      throw new Error('persian_tts_cancelled');
    }
    const res = await fetch(dataUrl);
    if (!res.ok) throw new Error('persian_tts_play_error');
    const raw = await res.arrayBuffer();
    return ctx.decodeAudioData(raw.slice(0));
  }

  private async playAudioBuffer(buffer: AudioBuffer, myRun: number): Promise<void> {
    const ctx = await this.ensureAudioContext();
    if (this.cancelled || myRun !== this.runId) return;

    await new Promise<void>((resolve, reject) => {
      try {
        if (this.bufferSource) {
          try {
            this.bufferSource.onended = null;
            this.bufferSource.stop();
          } catch {
            // ignore
          }
          this.bufferSource.disconnect();
        }
        const source = ctx.createBufferSource();
        const gain = ctx.createGain();
        gain.gain.value = Math.min(1, Math.max(0, this.settings.volume));
        source.buffer = buffer;
        source.playbackRate.value = Math.min(2, Math.max(0.5, this.settings.rate));
        source.connect(gain);
        gain.connect(ctx.destination);
        this.bufferSource = source;
        source.onended = () => {
          if (this.bufferSource === source) this.bufferSource = null;
          resolve();
        };
        this.setState('playing');
        this.onNotice?.('info', 'speechPlaying');
        source.start(0);
      } catch (error) {
        reject(error instanceof Error ? error : new Error('persian_tts_play_error'));
      }
    });
  }

  private async speakRemoteCurrent(myRun: number): Promise<void> {
    if (this.cancelled || myRun !== this.runId) return;
    const text = this.paragraphs[this.index];
    if (!text) {
      this.setState('idle');
      return;
    }

    this.onParagraph(this.index, text);
    this.scrollToHighlight(text);

    const segments = splitMixedLanguageSegments(text);
    for (let segIdx = 0; segIdx < segments.length; segIdx += 1) {
      const seg = segments[segIdx]!;
      if (this.cancelled || myRun !== this.runId) return;

      if (seg.lang === 'en') {
        this.fillLookaheadQueue(this.index, segIdx, segments, myRun);
        await this.speakBrowserSingle(seg.text, myRun);
        continue;
      }

      if (!this.bufferCache.has(seg.text)) {
        this.setState('loading');
        this.onNotice?.('info', 'speechLoading');
      }
      const buffer = await this.consumeAudioBuffer(seg.text, myRun);
      if (this.cancelled || myRun !== this.runId) return;

      // Fill the 3-item lookahead AudioBuffer queue while the current audio plays.
      this.fillLookaheadQueue(this.index, segIdx, segments, myRun);

      try {
        await this.playAudioBuffer(buffer, myRun);
      } catch (error) {
        if (this.cancelled || myRun !== this.runId) return;
        this.onNotice?.('error', 'speechErrorPlay');
        throw error;
      }
    }

    if (this.cancelled || myRun !== this.runId) return;
    this.index += 1;
    if (this.index < this.paragraphs.length) await this.speakRemoteCurrent(myRun);
    else this.setState('idle');
  }

  private consumeAudioBuffer(text: string, myRun: number): Promise<AudioBuffer> {
    const cached = this.bufferCache.get(text);
    if (cached) {
      this.bufferCache.delete(text);
      return cached;
    }
    const promise = this.fetchAndDecodeAudio(text, myRun);
    promise.catch(() => undefined);
    return promise;
  }

  private fillLookaheadQueue(
    paragraphIdx: number,
    segIdx: number,
    segments: SpeechSegment[],
    myRun: number,
  ): void {
    const upcoming: string[] = [];
    for (let i = segIdx + 1; i < segments.length && upcoming.length < PREFETCH_AHEAD; i += 1) {
      if (segments[i]!.lang === 'fa') upcoming.push(segments[i]!.text);
    }
    for (
      let pIdx = paragraphIdx + 1;
      pIdx < this.paragraphs.length && upcoming.length < PREFETCH_AHEAD;
      pIdx += 1
    ) {
      const nextSegs = splitMixedLanguageSegments(this.paragraphs[pIdx]!);
      for (const s of nextSegs) {
        if (s.lang === 'fa') {
          upcoming.push(s.text);
          if (upcoming.length >= PREFETCH_AHEAD) break;
        }
      }
    }
    this.prefetchQueue = upcoming.filter((item) => !this.bufferCache.has(item));
    void this.pumpPrefetchQueue(myRun);
  }

  /**
   * Process upcoming chunks strictly one-by-one in playback order so the immediate
   * next chunk gets 100% of the TTS server without competing with later chunks.
   */
  private async pumpPrefetchQueue(myRun: number): Promise<void> {
    if (this.prefetchWorkerRunning) return;
    this.prefetchWorkerRunning = true;
    try {
      while (!this.cancelled && myRun === this.runId && this.prefetchQueue.length > 0) {
        const nextText = this.prefetchQueue.shift()!;
        if (this.bufferCache.has(nextText)) continue;
        const promise = this.fetchAndDecodeAudio(nextText, myRun);
        promise.catch(() => undefined);
        this.bufferCache.set(nextText, promise);
        try {
          await promise;
        } catch {
          // If prefetch fails, remove from cache so playback can retry cleanly.
          if (this.bufferCache.get(nextText) === promise) {
            this.bufferCache.delete(nextText);
          }
        }
      }
    } finally {
      this.prefetchWorkerRunning = false;
    }
  }

  private speakBrowserSingle(text: string, myRun: number): Promise<void> {
    return new Promise((resolve) => {
      if (this.cancelled || myRun !== this.runId) {
        resolve();
        return;
      }
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.rate = this.settings.rate;
      utterance.pitch = this.settings.pitch;
      utterance.volume = this.settings.volume;
      const voice = this.pickVoiceForText(text);
      if (voice) utterance.voice = voice;
      utterance.lang =
        voice?.lang || (this.hasPersian(text) ? 'fa-IR' : this.doc.documentElement.lang || 'en-US');

      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      utterance.onstart = () => {
        if (this.cancelled || myRun !== this.runId) {
          finish();
          return;
        }
        this.setState('playing');
        this.onNotice?.('info', 'speechPlaying');
      };
      utterance.onend = finish;
      utterance.onerror = finish;

      if (this.synth.speaking || this.synth.pending) {
        this.synth.cancel();
      }
      this.synth.speak(utterance);
    });
  }

  private speakBrowserCurrent(myRun: number): void {
    if (this.cancelled || myRun !== this.runId) return;
    const text = this.paragraphs[this.index];
    if (!text) {
      this.setState('idle');
      return;
    }

    const utterance = new SpeechSynthesisUtterance(text);
    utterance.rate = this.settings.rate;
    utterance.pitch = this.settings.pitch;
    utterance.volume = this.settings.volume;
    const voice = this.pickVoiceForText(text);
    if (voice) utterance.voice = voice;
    utterance.lang =
      voice?.lang || (this.hasPersian(text) ? 'fa-IR' : this.doc.documentElement.lang || 'en-US');

    utterance.onstart = () => {
      if (this.cancelled || myRun !== this.runId) return;
      this.setState('playing');
      this.onNotice?.('info', 'speechPlaying');
      this.onParagraph(this.index, text);
      this.scrollToHighlight(text);
    };
    utterance.onend = () => {
      if (this.cancelled || myRun !== this.runId) return;
      this.index += 1;
      if (this.index < this.paragraphs.length) this.speakBrowserCurrent(myRun);
      else this.setState('idle');
    };
    utterance.onerror = () => {
      if (this.cancelled || myRun !== this.runId) return;
      this.onNotice?.('error', 'speechErrorPlay');
      this.setState('stopped');
    };

    this.setState('loading');
    this.synth.speak(utterance);
  }

  private hasPersian(text: string): boolean {
    return /[\u0600-\u06FF]/.test(text);
  }

  private findPersianVoice(): SpeechSynthesisVoice | null {
    const voices = this.synth.getVoices();
    return (
      voices.find((v) => v.lang.toLowerCase().startsWith('fa')) ||
      voices.find((v) => /persian|farsi/i.test(v.name)) ||
      null
    );
  }

  private pickVoiceForText(text: string): SpeechSynthesisVoice | null {
    const voices = this.synth.getVoices();
    if (!this.hasPersian(text)) {
      return voices.find((v) => v.lang.toLowerCase().startsWith('en')) || voices[0] || null;
    }
    if (this.settings.voiceURI) {
      const exact = voices.find((v) => v.voiceURI === this.settings.voiceURI);
      if (exact) return exact;
    }
    if (this.settings.preferPersian) {
      return this.findPersianVoice();
    }
    return voices[0] ?? null;
  }

  private scrollToHighlight(text: string): void {
    highlightSpeechText(this.doc, text, this.win);
  }

  private setState(state: SpeechState): void {
    this.state = state;
    this.onState(state);
    if (state === 'idle' || state === 'stopped') {
      clearSpeechHighlight(this.doc);
    }
  }
}

export class TextToSpeechFeature implements IFeature {
  readonly id = FEATURE_IDS.TEXT_TO_SPEECH;
  readonly name = 'Text To Speech';
  readonly version = '1.4.0';
  private enabled = true;
  private engine?: SpeechEngine;
  private paragraphs: string[] = [];
  private unsubs: Array<() => void> = [];
  private autoReadTimer: ReturnType<typeof setTimeout> | undefined;
  private clearGestureWait?: () => void;
  private selection = new SelectionCapture(document);
  private bus?: FeatureContext['bus'];
  private storage?: FeatureContext['storage'];

  initialize(ctx: FeatureContext): void {
    this.bus = ctx.bus;
    this.storage = ctx.storage;
    ensureSpeechHighlightStyles(ctx.document);
    this.engine = new SpeechEngine(
      ctx.window.speechSynthesis,
      (state) => ctx.bus.emit(EVENTS.SPEECH_STATE, { state }),
      (index, text) => ctx.bus.emit(EVENTS.SPEECH_PARAGRAPH, { index, text }),
      (level, code) => ctx.bus.emit(EVENTS.SPEECH_NOTICE, { level, code }),
      ctx.document,
      ctx.window,
    );
    this.selection = new SelectionCapture(ctx.document, ctx.window);
    this.selection.start();
    void this.hydrateSpeechSettings();

    this.unsubs.push(
      ctx.bus.on(EVENTS.READER_CONTENT_READY, ({ paragraphs }) => {
        this.paragraphs = paragraphs;
      }),
    );
    this.unsubs.push(
      ctx.bus.on(EVENTS.READER_DEACTIVATED, () => {
        this.paragraphs = [];
      }),
    );
    this.unsubs.push(
      ctx.bus.on(EVENTS.SETTINGS_CHANGED, ({ settings }) => {
        this.engine?.configure(settings.speech);
      }),
    );
    this.unsubs.push(
      ctx.bus.on(EVENTS.TOOLBAR_COMMAND, ({ command }) => {
        if (!this.enabled || !this.engine) return;
        if (command === 'read') void this.startReading({ preferSelection: true });
        if (command === 'pause') this.engine.pause();
        if (command === 'resume') this.engine.resume();
        if (command === 'stop') this.engine.stop();
      }),
    );
    this.unsubs.push(
      ctx.bus.on(EVENTS.EXTENSION_ACTIVATED, () => {
        void this.maybeAutoRead(ctx);
      }),
    );
    this.unsubs.push(
      ctx.bus.on(EVENTS.EXTENSION_EXITED, () => {
        this.clearAutoRead();
        this.selection.clear();
        this.engine?.stop();
        clearSpeechHighlight(ctx.document);
      }),
    );
  }

  private async maybeAutoRead(ctx: FeatureContext): Promise<void> {
    this.clearAutoRead();
    // Delay so DOM + toolbar settle after enable.
    this.autoReadTimer = setTimeout(() => {
      void (async () => {
        try {
          const raw = await ctx.storage.get<unknown>(STORAGE_KEYS.SETTINGS);
          const settings = parseSettings(raw);
          this.engine?.configure(settings.speech);
          if (!this.enabled || !settings.speech.autoReadOnEnable) return;

          const ua = ctx.window.navigator?.userActivation;
          if (ua && !ua.hasBeenActive) {
            // Pre-warm the first Persian chunk while waiting for the first user gesture.
            const initial = this.paragraphs.length ? this.paragraphs : this.fromPage();
            if (initial.length > 0) this.engine?.prewarm(initial);

            // Chrome blocks AudioContext before a user gesture; start on first interaction.
            const onFirstGesture = () => {
              this.clearGestureWait?.();
              if (!this.enabled) return;
              void this.startReading({ preferSelection: false });
            };
            ctx.document.addEventListener('pointerdown', onFirstGesture, {
              once: true,
              capture: true,
            });
            ctx.document.addEventListener('keydown', onFirstGesture, {
              once: true,
              capture: true,
            });
            this.clearGestureWait = () => {
              ctx.document.removeEventListener('pointerdown', onFirstGesture, true);
              ctx.document.removeEventListener('keydown', onFirstGesture, true);
              this.clearGestureWait = undefined;
            };
            return;
          }

          // Auto-read always uses page/reader content, never a stale selection.
          await this.startReading({ preferSelection: false });
        } catch (error) {
          console.warn('[Dastresa] auto-read failed', error);
        }
      })();
    }, 700);
  }

  private clearAutoRead(): void {
    if (this.autoReadTimer) clearTimeout(this.autoReadTimer);
    this.autoReadTimer = undefined;
    this.clearGestureWait?.();
  }

  private async hydrateSpeechSettings(): Promise<void> {
    if (!this.storage || !this.engine) return;
    try {
      const raw = await this.storage.get<unknown>(STORAGE_KEYS.SETTINGS);
      this.engine.configure(parseSettings(raw).speech);
    } catch (error) {
      console.warn('[Dastresa] speech settings hydrate failed', error);
    }
  }

  private async startReading(opts: { preferSelection: boolean }): Promise<void> {
    if (!this.engine) return;
    this.clearGestureWait?.();
    // Capture selection synchronously before any await so toolbar click collapse cannot race it.
    const selected = opts.preferSelection ? this.selection.paragraphs() : [];
    try {
      await this.hydrateSpeechSettings();
      if (selected.length > 0) {
        await this.engine.play(selected);
        return;
      }
      await this.engine.play(this.paragraphs.length ? this.paragraphs : this.fromPage());
    } catch (error) {
      console.warn('[Dastresa] startReading failed', error);
      if (isExtensionContextInvalidated(error)) {
        this.bus?.emit(EVENTS.SPEECH_NOTICE, { level: 'error', code: 'speechReloadPage' });
        return;
      }
      this.bus?.emit(EVENTS.SPEECH_NOTICE, { level: 'error', code: 'speechErrorGeneric' });
    }
  }

  private fromPage(): string[] {
    return collectArticleParagraphs(document);
  }

  dispose(): void {
    this.clearAutoRead();
    this.selection.stop();
    this.selection.clear();
    this.engine?.stop();
    removeSpeechHighlightStyles(document);
    this.unsubs.forEach((u) => u());
    this.unsubs = [];
    this.enabled = false;
  }

  enable(): void {
    this.enabled = true;
    this.selection.start();
    ensureSpeechHighlightStyles(document);
  }

  disable(): void {
    this.clearAutoRead();
    this.selection.stop();
    this.selection.clear();
    this.engine?.stop();
    clearSpeechHighlight(document);
    this.enabled = false;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  getEngine(): SpeechEngine | undefined {
    return this.engine;
  }
}

export const feature = new TextToSpeechFeature();
export default feature;
