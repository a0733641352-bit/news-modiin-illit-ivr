/**
 * כלי WAV טהורים (בלי ffmpeg - Render לא כולל אותו כברירת מחדל).
 * Gemini TTS מחזיר PCM גולמי (16-bit, 24kHz, מונו) ללא כותרת WAV - בלי עטיפה הקובץ לא ניתן להשמעה.
 */

function pcmToWav(pcm, sampleRate = 24000, channels = 1, bits = 16) {
  const header = Buffer.alloc(44);
  const byteRate = sampleRate * channels * bits / 8;
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);               // PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(channels * bits / 8, 32);
  header.writeUInt16LE(bits, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function isWav(buf) {
  return buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE';
}

/** מפרק קובץ WAV (PCM 16-bit בלבד). מחזיר null אם אינו WAV תקין. */
function parseWav(buf) {
  if (!isWav(buf)) return null;
  let pos = 12, fmt = null, data = null;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('ascii', pos, pos + 4);
    let size = buf.readUInt32LE(pos + 4);
    const start = pos + 8;
    if (id === 'data' && start + size > buf.length) size = buf.length - start; // כותרת של סטרים
    if (id === 'fmt ') {
      fmt = {
        format: buf.readUInt16LE(start), channels: buf.readUInt16LE(start + 2),
        sampleRate: buf.readUInt32LE(start + 4), bits: buf.readUInt16LE(start + 14),
      };
    } else if (id === 'data') {
      data = buf.subarray(start, start + size);
    }
    pos = start + size + (size % 2);
  }
  if (!fmt || !data) return null;
  return { ...fmt, data };
}

function toMono16(data, channels) {
  const frames = Math.floor(data.length / (2 * channels));
  const out = new Int16Array(frames);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) sum += data.readInt16LE((i * channels + c) * 2);
    out[i] = Math.round(sum / channels);
  }
  return out;
}

function resample(samples, fromRate, toRate) {
  if (fromRate === toRate) return samples;
  const ratio = fromRate / toRate;
  const outLen = Math.floor(samples.length / ratio);
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    // מסנן ממוצע פשוט (box) בחלון המדגם - מונע עיוות aliasing בהורדת תדר
    const from = i * ratio, to = from + ratio;
    let acc = 0, wsum = 0;
    for (let k = Math.floor(from); k < Math.ceil(to) && k < samples.length; k++) {
      const w = Math.min(k + 1, to) - Math.max(k, from);
      acc += samples[k] * w; wsum += w;
    }
    out[i] = Math.round(acc / (wsum || 1));
  }
  return out;
}

/**
 * ממיר כל קלט (WAV או PCM גולמי) ל-WAV טלפוני: PCM 16-bit, מונו, 8kHz.
 * @param {Buffer} input
 * @param {{rawSampleRate?:number}} opts  קצב דגימה להנחה כשהקלט גולמי
 */
function toTelephonyWav(input, { rawSampleRate = 24000, targetRate = 8000 } = {}) {
  let rate = rawSampleRate, channels = 1, pcm = input;
  const parsed = parseWav(input);
  if (parsed) {
    if (parsed.format !== 1 || parsed.bits !== 16) throw new Error(`פורמט WAV לא נתמך (format=${parsed.format}, bits=${parsed.bits})`);
    rate = parsed.sampleRate; channels = parsed.channels; pcm = parsed.data;
  }
  if (!pcm || pcm.length < 2) throw new Error('אין נתוני שמע');
  const mono = toMono16(pcm, channels);
  const res = resample(mono, rate, targetRate);
  const out = Buffer.from(res.buffer, res.byteOffset, res.byteLength);
  return pcmToWav(out, targetRate, 1, 16);
}

function wavDurationSeconds(buf) {
  const p = parseWav(buf);
  if (!p) return 0;
  return p.data.length / (p.sampleRate * p.channels * (p.bits / 8));
}

module.exports = { pcmToWav, isWav, parseWav, toTelephonyWav, wavDurationSeconds };
