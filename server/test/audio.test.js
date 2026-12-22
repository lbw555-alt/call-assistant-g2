'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  pcmToWav,
  isWavBuffer,
  decodeBase64Audio,
  isPcmFormat,
  resolveAudioFormat,
  prepareAudioForGemini,
} = require('../src/audio');

test('pcmToWav: writes a valid 16 kHz mono 16-bit RIFF/WAVE header', () => {
  const pcm = Buffer.alloc(3200, 1); // 0.1 s at 16 kHz s16le mono
  const wav = pcmToWav(pcm, { sampleRate: 16_000 });
  assert.equal(wav.length, 44 + pcm.length);
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.readUInt32LE(4), 36 + pcm.length);
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wav.toString('ascii', 12, 16), 'fmt ');
  assert.equal(wav.readUInt32LE(16), 16);
  assert.equal(wav.readUInt16LE(20), 1);
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), 16_000);
  assert.equal(wav.readUInt32LE(28), 32_000);
  assert.equal(wav.readUInt16LE(32), 2);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.toString('ascii', 36, 40), 'data');
  assert.equal(wav.readUInt32LE(40), pcm.length);
  assert.ok(isWavBuffer(wav));
  assert.equal(isWavBuffer(pcm), false);
});

test('decodeBase64Audio: accepts plain base64 and data URLs, rejects junk', () => {
  const buf = Buffer.from('hello-audio');
  const b64 = buf.toString('base64');
  assert.deepEqual(decodeBase64Audio(b64), buf);
  assert.deepEqual(decodeBase64Audio(`data:audio/wav;base64,${b64}`), buf);
  assert.equal(decodeBase64Audio('not base64 !!!'), null);
  assert.equal(decodeBase64Audio(''), null);
  assert.equal(decodeBase64Audio(null), null);
  assert.equal(decodeBase64Audio('data:audio/wav,raw'), null);
});

test('resolveAudioFormat / isPcmFormat: maps headers and declared formats', () => {
  assert.equal(isPcmFormat('pcm_s16le'), true);
  assert.equal(isPcmFormat('audio/pcm; rate=16000'), true);
  assert.equal(isPcmFormat('audio/wav'), false);
  assert.deepEqual(resolveAudioFormat('', 'pcm_s16le'), { mimeType: 'audio/wav', isPcm: true, sampleRate: 0 });
  assert.deepEqual(resolveAudioFormat('audio/pcm; rate=8000', ''), { mimeType: 'audio/wav', isPcm: true, sampleRate: 8000 });
  assert.equal(resolveAudioFormat('audio/webm;codecs=opus', '').mimeType, 'audio/webm');
  assert.equal(resolveAudioFormat('application/json', 'm4a').mimeType, 'audio/mp4');
  assert.equal(resolveAudioFormat('audio/x-wav', '').mimeType, 'audio/wav');
  assert.equal(resolveAudioFormat('', '').mimeType, 'audio/wav');
});

test('prepareAudioForGemini: wraps PCM, leaves containers alone', () => {
  const pcm = Buffer.alloc(100, 7);
  const wrapped = prepareAudioForGemini(pcm, 'audio/pcm', '', 16_000);
  assert.equal(wrapped.mimeType, 'audio/wav');
  assert.ok(isWavBuffer(wrapped.buffer));
  assert.equal(wrapped.buffer.length, 144);

  const wav = pcmToWav(pcm);
  const kept = prepareAudioForGemini(wav, 'application/octet-stream', 'wav');
  assert.equal(kept.mimeType, 'audio/wav');
  assert.deepEqual(kept.buffer, wav);

  const webm = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3]);
  const asWebm = prepareAudioForGemini(webm, 'audio/webm', '');
  assert.equal(asWebm.mimeType, 'audio/webm');
  assert.deepEqual(asWebm.buffer, webm);
});
