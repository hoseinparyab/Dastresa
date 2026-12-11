/**
 * Private Gradio Persian TTS (voice clone / synthesize).
 * Network calls must run from the extension background (auth cookies).
 */

export const PERSIAN_TTS = {
  BASE_URL: 'http://185.243.48.122:7860',
  SYNTHESIZE_PATH: '/gradio_api/call/synthesize',
  LOGIN_PATH: '/login',
  /** Defaults for Najino private endpoint — overridable via secrets. */
  DEFAULT_USERNAME: 'farsi',
  DEFAULT_PASSWORD: 'VrtLq4J4G2fIt6zwfX9r',
  DEFAULTS: {
    temperature: 0.3,
    eosThreshold: -2.0,
    maxTokens: 18,
    voiceSec: 5.0,
    joinSec: 0.08,
    pauseSec: 0.12,
  },
} as const;

export type PersianTtsAuth = {
  username: string;
  password: string;
};

export type PersianTtsTimings = {
  loginMs: number;
  callMs: number;
  pollMs: number;
  downloadMs: number;
  encodeMs: number;
  totalMs: number;
  cacheHit?: boolean;
};

export type PersianTtsResult = {
  /** data:audio/wav;base64,... for content-script playback */
  dataUrl: string;
  meta?: string;
  timings?: PersianTtsTimings;
};

/** Pure helper: Real-Time Factor = synthesis time (sec) / audio duration (sec). */
export function computeRtf(totalMs: number, audioDurationSec: number): number {
  if (!Number.isFinite(totalMs) || !Number.isFinite(audioDurationSec) || audioDurationSec <= 0) {
    return 0;
  }
  return Math.max(0, totalMs) / 1000 / audioDurationSec;
}

const REQUEST_TIMEOUT_MS = 25_000;

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

let loggedInAt = 0;

/**
 * Browsers forbid setting/reading the Cookie header from fetch, so we rely on the
 * browser cookie jar (credentials: 'include' + host permission) instead.
 */
async function login(auth: PersianTtsAuth): Promise<void> {
  if (loggedInAt && Date.now() - loggedInAt < 25 * 60 * 1000) return;

  const body = new URLSearchParams({
    username: auth.username,
    password: auth.password,
  });
  const res = await fetchWithTimeout(`${PERSIAN_TTS.BASE_URL}${PERSIAN_TTS.LOGIN_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
    credentials: 'include',
  });
  if (!res.ok) {
    throw new Error(`persian_tts_login_${res.status}`);
  }
  loggedInAt = Date.now();
}

function tryParseCompletePayload(streamText: string): {
  url?: string;
  meta?: string;
} | null {
  const blocks = streamText.split('\n\n');
  for (const block of blocks) {
    if (!block.includes('event: complete')) continue;
    const dataLine = block.split('\n').find((line) => line.startsWith('data: '));
    if (!dataLine) continue;
    const raw = dataLine.slice('data: '.length).trim();
    if (!raw || raw === 'null') continue;
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0) continue;
    const file = parsed[0] as { url?: string } | null;
    const meta = typeof parsed[1] === 'string' ? parsed[1] : undefined;
    return { url: file?.url, meta };
  }
  return null;
}

async function waitForAudioUrl(eventId: string): Promise<{ url: string; meta?: string }> {
  const res = await fetchWithTimeout(
    `${PERSIAN_TTS.BASE_URL}${PERSIAN_TTS.SYNTHESIZE_PATH}/${eventId}`,
    {
      credentials: 'include',
    },
  );
  if (!res.ok) {
    throw new Error(`persian_tts_poll_${res.status}`);
  }
  if (res.body) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (value) {
          buffer += decoder.decode(value, { stream: true });
          const parsed = tryParseCompletePayload(buffer);
          if (parsed) {
            if (!parsed.url) throw new Error('persian_tts_no_audio');
            void reader.cancel().catch(() => undefined);
            return { url: parsed.url, meta: parsed.meta };
          }
        }
        if (done) break;
      }
    } finally {
      reader.releaseLock();
    }
  } else {
    const text = await res.text();
    const parsed = tryParseCompletePayload(text);
    if (parsed?.url) return { url: parsed.url, meta: parsed.meta };
  }
  throw new Error('persian_tts_no_audio');
}

export function encodeBytesToDataUrl(bytes: Uint8Array, mime: string): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return `data:${mime || 'audio/wav'};base64,${btoa(binary)}`;
}

async function downloadAndEncodeAudio(
  url: string,
): Promise<{ dataUrl: string; downloadMs: number; encodeMs: number }> {
  const tDownload = performance.now();
  const res = await fetchWithTimeout(url, { credentials: 'include' });
  if (!res.ok) throw new Error(`persian_tts_audio_${res.status}`);
  const buf = await res.arrayBuffer();
  const downloadMs = Math.round(performance.now() - tDownload);

  const tEncode = performance.now();
  const bytes = new Uint8Array(buf);
  const mime = res.headers.get('content-type') || 'audio/wav';
  const dataUrl = encodeBytesToDataUrl(bytes, mime);
  const encodeMs = Math.round(performance.now() - tEncode);
  return { dataUrl, downloadMs, encodeMs };
}

export async function synthesizePersianSpeech(
  text: string,
  auth: PersianTtsAuth = {
    username: PERSIAN_TTS.DEFAULT_USERNAME,
    password: PERSIAN_TTS.DEFAULT_PASSWORD,
  },
): Promise<PersianTtsResult> {
  const trimmed = text.trim();
  if (!trimmed) throw new Error('persian_tts_empty');

  const tTotal = performance.now();
  const tLogin = performance.now();
  await login(auth);
  let loginMs = Math.round(performance.now() - tLogin);

  const d = PERSIAN_TTS.DEFAULTS;
  const payload = {
    data: [
      trimmed,
      null,
      d.temperature,
      d.eosThreshold,
      d.maxTokens,
      d.voiceSec,
      d.joinSec,
      d.pauseSec,
    ],
  };

  const tCall = performance.now();
  let call = await fetchWithTimeout(`${PERSIAN_TTS.BASE_URL}${PERSIAN_TTS.SYNTHESIZE_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    credentials: 'include',
  });

  if (call.status === 401 || call.status === 403) {
    loggedInAt = 0;
    const tRelogin = performance.now();
    await login(auth);
    loginMs += Math.round(performance.now() - tRelogin);
    call = await fetchWithTimeout(`${PERSIAN_TTS.BASE_URL}${PERSIAN_TTS.SYNTHESIZE_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      credentials: 'include',
    });
  }
  const callMs = Math.round(performance.now() - tCall);

  if (!call.ok) {
    throw new Error(`persian_tts_call_${call.status}`);
  }

  const json = (await call.json()) as { event_id?: string };
  if (!json.event_id) throw new Error('persian_tts_no_event');

  const tPoll = performance.now();
  const { url, meta } = await waitForAudioUrl(json.event_id);
  const pollMs = Math.round(performance.now() - tPoll);

  const { dataUrl, downloadMs, encodeMs } = await downloadAndEncodeAudio(url);
  const totalMs = Math.round(performance.now() - tTotal);
  return {
    dataUrl,
    meta,
    timings: { loginMs, callMs, pollMs, downloadMs, encodeMs, totalMs },
  };
}

export type SpeechSegment = {
  text: string;
  lang: 'fa' | 'en';
};

const LATIN_PHRASE_RE =
  /[A-Za-z0-9'’.:+\-/]*[A-Za-z][A-Za-z0-9'’.:+\-/]*(?:\s+[A-Za-z0-9'’.:+\-/]*[A-Za-z0-9][A-Za-z0-9'’.:+\-/]*)*/g;

/**
 * Split a mixed Persian/English string into ordered speech segments so
 * English words/titles inside Persian paragraphs are spoken by an English voice.
 */
export function splitMixedLanguageSegments(text: string): SpeechSegment[] {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  if (!/[\u0600-\u06FF]/.test(clean)) {
    return [{ text: clean, lang: 'en' }];
  }

  const segments: SpeechSegment[] = [];
  let cursor = 0;
  for (const match of clean.matchAll(LATIN_PHRASE_RE)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (start > cursor) {
      const before = clean.slice(cursor, start).trim();
      if (before && /[\p{L}\p{N}]/u.test(before)) {
        segments.push({ text: before, lang: 'fa' });
      }
    }
    const enPart = match[0].replace(/^[\s.,:;!?]+|[\s.,:;!?]+$/g, '').trim();
    if (enPart && /[A-Za-z]/.test(enPart)) {
      segments.push({ text: enPart, lang: 'en' });
    }
    cursor = end;
  }

  if (cursor < clean.length) {
    const tail = clean.slice(cursor).trim();
    if (tail && /[\p{L}\p{N}]/u.test(tail)) {
      segments.push({ text: tail, lang: 'fa' });
    }
  }

  return segments.length > 0 ? segments : [{ text: clean, lang: 'fa' }];
}

function splitLongLine(line: string, maxLen: number): string[] {
  const parts: string[] = [];
  let rest = line;
  while (rest.length > maxLen) {
    let cut = -1;
    const minCut = Math.floor(maxLen * 0.4);
    const windowStr = rest.slice(0, maxLen + 1);
    // Prefer cutting right after sentence-ending punctuation.
    const sentenceMatches = Array.from(windowStr.matchAll(/[.!?؟؛…][»"')\]\u200c]*(?=\s|$)/g));
    for (const m of sentenceMatches) {
      const end = (m.index ?? 0) + m[0].length;
      if (end >= minCut && end <= maxLen) cut = end;
    }
    if (cut < minCut) {
      for (const sep of ['،', ',', ';', ':', '—', '-']) {
        const idx = rest.lastIndexOf(sep, maxLen);
        if (idx >= minCut && idx + 1 > cut) cut = idx + 1;
      }
    }
    if (cut < minCut) {
      cut = rest.lastIndexOf(' ', maxLen);
    }
    if (cut < minCut) cut = maxLen;
    const head = rest.slice(0, cut).trim();
    if (head) parts.push(head);
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

/**
 * Keep each paragraph/line whole up to `maxLen` (~260 chars so playback duration
 * comfortably exceeds single-chunk synthesis time), splitting longer text at sentence boundaries.
 */
export function chunkTextForTts(text: string, maxLen = 260): string[] {
  const lines = text
    .replace(/\r\n?/g, '\n')
    .split(/\n+/)
    .map((line) => line.replace(/[ \t\f\v]+/g, ' ').trim())
    .filter(Boolean);

  if (lines.length === 0) return [];

  const parts: string[] = [];
  for (const line of lines) {
    if (line.length <= maxLen) {
      parts.push(line);
    } else {
      parts.push(...splitLongLine(line, maxLen));
    }
  }
  return parts;
}

/**
 * Split the very first chunk at a short sentence/clause boundary so initial
 * audio synthesis finishes quickly while the lookahead queue fills behind it.
 */
export function splitFastFirstChunk(chunks: string[], firstMaxLen = 150): string[] {
  if (chunks.length === 0) return chunks;
  const first = chunks[0]!;
  if (first.length <= firstMaxLen) return chunks;

  const rest = chunks.slice(1);
  const headParts = splitLongLine(first, firstMaxLen);
  if (headParts.length <= 1) return chunks;
  // Keep the short opener separate, and re-merge remaining parts if they fit 420 chars.
  const opener = headParts[0]!;
  const remainder = headParts.slice(1).join(' ');
  return [opener, ...chunkTextForTts(remainder), ...rest];
}
