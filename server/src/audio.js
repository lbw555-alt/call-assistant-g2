'use strict';

/**
 * Audio helpers for POST /ask-audio.
 *
 * Even Hub microphones (glasses and phone) deliver PCM 16 kHz, signed 16-bit
 * little-endian, mono. Gemini takes WAV/WebM/OGG, so raw PCM is wrapped in a
 * small RIFF/WAVE header before it is sent.
 */

const DEFAULT_SAMPLE_RATE = 16_000;
const DEFAULT_CHANNELS = 1;
const DEFAULT_BITS = 16;

function pcmToWav(pcm, options = {}) {
  const buffer = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm);
  const sampleRate = Number.isFinite(options.sampleRate) && options.sampleRate > 0 ? Math.trunc(options.sampleRate) : DEFAULT_SAMPLE_RATE;
  const channels = Number.isFinite(options.channels) && options.channels > 0 ? Math.trunc(options.channels) : DEFAULT_CHANNELS;
  const bitsPerSample = Number.isFinite(options.bitsPerSample) && options.bitsPerSample > 0 ? Math.trunc(options.bitsPerSample) : DEFAULT_BITS;
  const blockAlign = (channels * bitsPerSample) / 8;
  const byteRate = sampleRate * blockAlign;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + buffer.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16); // PCM fmt chunk size
  header.writeUInt16LE(1, 20); // audio format: PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(buffer.length, 40);
  return Buffer.concat([header, buffer]);
}

function isWavBuffer(buffer) {
  return Buffer.isBuffer(buffer) && buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WAVE';
}

/** Decode a base64 string (optionally a data: URL). Returns null when invalid. */
function decodeBase64Audio(value) {
  if (typeof value !== 'string') return null;
  let raw = value.trim();
  if (!raw) return null;
  const dataUrl = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(raw);
  if (dataUrl) {
    if (!dataUrl[2]) return null; // only base64 data URLs are accepted
    raw = dataUrl[3];
  }
  raw = raw.replace(/\s+/g, '');
  if (!raw || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(raw)) return null;
  try {
    return Buffer.from(raw, 'base64');
  } catch {
    return null;
  }
}

const PCM_HINTS = ['pcm', 'pcm_s16le', 's16le', 'l16'];

/** True when a mime type/format string means raw PCM rather than a container. */
function isPcmFormat(mimeOrFormat) {
  if (!mimeOrFormat) return false;
  const v = String(mimeOrFormat).toLowerCase();
  return PCM_HINTS.some((hint) => v.includes(hint)) && !v.includes('wav');
}

/**
 * Normalize a request's audio mime type. Returns { mimeType, isPcm }.
 * `contentType` is the HTTP header (may carry parameters such as ;rate=16000);
 * `declared` is a JSON format/mimeType field.
 */
function resolveAudioFormat(contentType, declared) {
  const header = String(contentType || '').split(';')[0].trim().toLowerCase();
  const body = String(declared || '').trim().toLowerCase();
  const raw = header && header !== 'application/json' && header !== 'application/octet-stream' ? header : body || header;
  const value = raw || 'audio/wav';

  if (isPcmFormat(value)) return { mimeType: 'audio/wav', isPcm: true, sampleRate: parseSampleRate(contentType) || parseSampleRate(declared) };

  if (value === 'audio/x-wav' || value === 'audio/wave' || value === 'wav') return { mimeType: 'audio/wav', isPcm: false };
  if (value === 'webm' || value === 'audio/webm') return { mimeType: 'audio/webm', isPcm: false };
  if (value === 'ogg' || value === 'audio/ogg' || value === 'opus') return { mimeType: 'audio/ogg', isPcm: false };
  if (value === 'mp3' || value === 'audio/mp3') return { mimeType: 'audio/mpeg', isPcm: false };
  if (value === 'm4a' || value === 'mp4' || value === 'audio/mp4' || value === 'audio/m4a' || value === 'audio/x-m4a') return { mimeType: 'audio/mp4', isPcm: false };
  if (value === 'flac' || value === 'audio/flac') return { mimeType: 'audio/flac', isPcm: false };
  if (value.startsWith('audio/')) return { mimeType: value, isPcm: false };
  return { mimeType: 'audio/wav', isPcm: false };
}

function parseSampleRate(value) {
  if (!value) return 0;
  const m = /rate=(\d{4,6})/i.exec(String(value));
  return m ? Number.parseInt(m[1], 10) : 0;
}

/** Prepare audio bytes for Gemini: wraps PCM into WAV when needed. */
function prepareAudioForGemini(buffer, contentType, declaredFormat, declaredSampleRate) {
  const format = resolveAudioFormat(contentType, declaredFormat);
  if (isWavBuffer(buffer)) return { buffer, mimeType: 'audio/wav' };
  if (format.isPcm) {
    const sampleRate = declaredSampleRate || format.sampleRate || DEFAULT_SAMPLE_RATE;
    return { buffer: pcmToWav(buffer, { sampleRate }), mimeType: 'audio/wav' };
  }
  return { buffer, mimeType: format.mimeType };
}

module.exports = {
  pcmToWav,
  isWavBuffer,
  decodeBase64Audio,
  isPcmFormat,
  resolveAudioFormat,
  prepareAudioForGemini,
  DEFAULT_SAMPLE_RATE,
};
