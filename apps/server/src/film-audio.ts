import { setImmediate } from 'node:timers/promises';
import type { Edit, Segment } from './film-edit.js';

const rate = 48000;
const samplesPerFrame = rate / 30;
const twoPi = Math.PI * 2;
const gain = (db: number) => 10 ** (db / 20);
const hz = (note: number) => 440 * 2 ** ((note - 69) / 12);
const profiles = {
  dawn: { bpm: 76, chords: [[50, 57, 64, 66], [45, 57, 61, 64], [47, 54, 62, 66], [43, 55, 59, 62]] },
  memory: { bpm: 66, chords: [[45, 52, 60, 64], [41, 53, 57, 64], [48, 55, 60, 64], [43, 50, 59, 62]] },
  play: { bpm: 98, chords: [[48, 55, 64, 67], [45, 52, 60, 64], [50, 57, 62, 65], [43, 55, 59, 62]] },
  suspense: { bpm: 82, chords: [[38, 50, 57, 64], [38, 53, 58, 65], [36, 48, 55, 64], [33, 45, 52, 58]] },
};

function addTone(
  bed: Float32Array, at: number, freq: number, duration: number,
  amp: number, pan: number, kind: 'pad' | 'pluck' | 'bell' | 'knock',
) {
  const offset = Math.round(at * rate);
  const length = Math.min(bed.length / 2 - offset, Math.round(rate * duration));
  const attack = kind === 'pad' ? 0.6 : 0.008;
  const decay = kind === 'pad' ? 0.6 : 5;
  const harmonic = kind === 'bell' ? 2.71 : kind === 'knock' ? 4.1 : 2;
  const period = twoPi * freq / rate;
  for (let i = 0; i < length; i++) {
    const t = i / rate;
    const envelope = Math.min(1, t / attack, (duration - t) / (duration * 0.21)) * Math.exp(-decay * t / duration);
    const sample = amp * envelope * (Math.sin(period * i) + 0.24 * Math.sin(period * i * harmonic));
    const j = 2 * (offset + i);
    bed[j] += sample * (1 - pan);
    bed[j + 1] += sample * (1 + pan);
  }
}

function addEffect(bed: Float32Array, cut: Segment) {
  const at = (cut.start + cut.cue * cut.frames) / 30;
  if (cut.effect === 'none') return;
  if (cut.effect === 'wood') {
    addTone(bed, at, 151, 0.21, 0.074, -0.24, 'knock');
    addTone(bed, at + 0.01, 313, 0.12, 0.036, 0.18, 'knock');
    return;
  }
  if (cut.effect === 'chime') {
    addTone(bed, at, 880, 2.1, 0.019, 0.32, 'bell');
    addTone(bed, at + 0.22, 1320, 1.6, 0.013, -0.27, 'bell');
    return;
  }

  const water = cut.effect === 'water';
  const start = Math.round(at * rate);
  const length = Math.round((water ? 1.2 : 2.6) * rate);
  let seed = 891 + cut.index;
  let slow = 0, fast = 0;
  for (let i = 0; i < length && start + i < bed.length / 2; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const noise = seed / 2147483648 - 1;
    slow += (noise - slow) * 0.011;
    fast += (noise - fast) * (water ? 0.16 : 0.055);
    const u = i / length;
    const envelope = water ? Math.min(1, u * 25) * (1 - u) ** 2 : Math.sin(Math.PI * u);
    const s = (fast - slow) * envelope * 0.09;
    bed[2 * (start + i)] += s * (1.3 - 0.6 * u);
    bed[2 * (start + i) + 1] += s * (0.7 + 0.6 * u);
  }
  if (water) {
    for (const [delay, freq] of [[0.04, 365], [0.15, 582], [0.32, 430]]) {
      addTone(bed, at + delay, freq, 0.17, 0.012, delay - 0.1, 'pluck');
    }
  }
}

function normalize(pcm: Buffer, db: number) {
  let energy = 0, count = 0;
  for (let i = 0; i < pcm.length; i += 2) {
    const sample = pcm.readInt16LE(i) / 32768;
    if (Math.abs(sample) > 0.008) {
      energy += sample * sample;
      count++;
    }
  }
  if (count < 1000) throw new Error('配音静音或过短，无法混音');
  return Math.min(8, 0.135 / Math.sqrt(energy / count)) * gain(db);
}

export async function mixScore(edit: Edit, cuts: Segment[], voices: Buffer[], total: number, signal: AbortSignal) {
  const length = total * samplesPerFrame;
  const bed = new Float32Array(length * 2);
  const { bpm, chords } = profiles[edit.score];
  const beat = 60 / bpm;
  const music = gain(edit.music);
  for (let bar = 0; bar * beat * 4 < total / 30; bar++) {
    signal.throwIfAborted();
    const start = bar * beat * 4;
    const chord = chords[bar % chords.length];
    chord.forEach((note, i) => {
      addTone(bed, start, hz(note), 5 * beat, music * (i ? 0.064 : 0.095), i % 2 ? 0.32 : -0.32, 'pad');
    });
    const rhythm = bar % 4 === 3 ? [0, 2.5] : [0, 1.5, 2, 3.5];
    rhythm.forEach((time, i) => {
      const note = chord[1 + (i + Math.floor(bar / 4)) % 3] + (i === 1 ? 12 : 0);
      const pan = i % 2 ? -0.36 : 0.36;
      addTone(bed, start + time * beat, hz(note), 2.4 * beat, music * 0.103, pan, 'pluck');
      addTone(bed, start + (time + 0.72) * beat, hz(note), 2.1 * beat, music * 0.019, -pan, 'pluck');
    });
    await setImmediate();
  }
  for (const cut of cuts) {
    signal.throwIfAborted();
    addEffect(bed, cut);
    const pcm = voices[cut.index];
    const scale = normalize(pcm, cut.gain) / 32768;
    const offset = cut.start * samplesPerFrame + Math.round(cut.lead * rate / 1000);
    if (offset + pcm.length / 2 > (cut.start + cut.frames) * samplesPerFrame) {
      throw new Error('剪辑入点使旁白越过段落边界');
    }
    for (let i = 0; i < pcm.length / 2; i++) {
      const sample = pcm.readInt16LE(i * 2) * scale;
      const ramp = Math.min(1, i / 240, (pcm.length / 2 - i) / 240);
      const j = 2 * (offset + i);
      bed[j] += sample * ramp;
      bed[j + 1] += sample * ramp;
    }
    await setImmediate();
  }
  const output = Buffer.allocUnsafe(bed.length * 2);
  for (let i = 0; i < bed.length; i++) {
    const envelope = Math.min(1, i / (0.06 * rate), (bed.length - i) / (0.6 * rate));
    output.writeInt16LE(Math.round(31000 * Math.tanh(bed[i] * envelope)), i * 2);
  }
  return output;
}
