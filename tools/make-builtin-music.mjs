/* 琉璃音乐 · 内置曲目生成器
 * 纯程序合成六首原创器乐（无第三方采样/录音），输出 MP3 + LRC。
 * 用法：node tools/make-builtin-music.mjs <ffmpeg.exe>
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const SR = 44100;
const TAU = Math.PI * 2;
const OUT = 'assets/audio';
const DUR = 48;
let seed = 0x9e3779b9;
const rnd = () => {
  seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
  return ((seed >>> 0) / 4294967296);
};
const noise = () => rnd() * 2 - 1;

function makeBus() {
  const n = Math.ceil(DUR * SR);
  return { L: new Float32Array(n), R: new Float32Array(n), n };
}

function panGains(pan) {
  const a = (pan + 1) * Math.PI / 4;
  return [Math.cos(a), Math.sin(a)];
}

function addVoice(bus, freq, start, dur, amp, pan = 0, opt = {}) {
  const type = opt.type || 'sine';
  const attack = opt.attack ?? 0.02;
  const release = opt.release ?? 0.25;
  const detune = opt.detune || 0;
  const vib = opt.vibrato || 0;
  const n0 = Math.max(0, Math.floor(start * SR));
  const N = Math.min(bus.n - n0, Math.floor(dur * SR));
  if (N <= 0) return;
  const [gl, gr] = panGains(pan);
  let phase = opt.phase ?? rnd();
  const inc = (freq * (1 + detune)) / SR;
  for (let i = 0; i < N; i++) {
    const t = i / SR;
    let env = 1;
    if (t < attack) env = t / attack;
    const left = dur - t;
    if (left < release) env = Math.min(env, Math.max(0, left / release));
    if (env <= 0) continue;
    let s;
    if (type === 'sine') s = Math.sin(TAU * phase);
    else if (type === 'triangle') s = (2 / Math.PI) * Math.asin(Math.sin(TAU * phase));
    else if (type === 'saw') s = 2 * (phase % 1) - 1;
    else if (type === 'square') s = phase % 1 < 0.5 ? 1 : -1;
    else s = Math.sin(TAU * phase);
    const mod = vib ? 1 + vib * Math.sin(TAU * 3.1 * t) : 1;
    phase += inc * mod;
    bus.L[n0 + i] += s * amp * env * gl;
    bus.R[n0 + i] += s * amp * env * gr;
  }
}

function addPad(bus, notes, start, dur, amp, opt = {}) {
  notes.forEach((f, i) => {
    const nf = midi(f);
    addVoice(bus, nf, start, dur, amp * (1 - i * 0.08), (i - (notes.length - 1) / 2) / 3.2, {
      type: 'triangle', attack: 1.6, release: 2.4, detune: -0.004, phase: rnd(), ...opt
    });
    addVoice(bus, nf, start, dur, amp * 0.5, (i - (notes.length - 1) / 2) / 4.5, {
      type: 'saw', attack: 1.8, release: 2.6, detune: 0.005, phase: rnd()
    });
  });
}

const midi = m => 440 * Math.pow(2, (m - 69) / 12);

function addBass(bus, note, start, dur, amp = 0.03) {
  const f = midi(note);
  addVoice(bus, f, start, dur, amp, 0, { type: 'sine', attack: 0.08, release: 0.5 });
  addVoice(bus, f * 2, start, dur, amp * 0.18, 0, { type: 'triangle', attack: 0.1, release: 0.5 });
}

function addPluck(bus, note, start, amp = 0.02, pan = 0, opt = {}) {
  const f = midi(note);
  addVoice(bus, f, start, opt.len || 0.8, amp, pan, { type: 'triangle', attack: 0.006, release: 0.55 });
  addVoice(bus, f * 2.01, start, (opt.len || 0.8) * 0.7, amp * 0.3, pan, { type: 'sine', attack: 0.004, release: 0.4 });
}

function addBell(bus, note, start, amp = 0.012, pan = 0) {
  const f = midi(note);
  addVoice(bus, f, start, 2.4, amp, pan, { type: 'sine', attack: 0.01, release: 1.6 });
  addVoice(bus, f * 2.76, start, 1.4, amp * 0.25, pan, { type: 'sine', attack: 0.02, release: 1.0 });
}

function addRhodes(bus, note, start, amp = 0.02, pan = 0) {
  const f = midi(note);
  const n0 = Math.floor(start * SR);
  const N = Math.min(bus.n - n0, Math.floor(1.1 * SR));
  const [gl, gr] = panGains(pan);
  let p = rnd();
  const inc = f / SR;
  for (let i = 0; i < N; i++) {
    const t = i / SR;
    const env = Math.min(1, t / 0.02) * Math.exp(-t * 4.2);
    p += inc;
    const s = Math.sin(TAU * p + 1.5 * Math.sin(TAU * p * 2) * Math.exp(-t * 7));
    bus.L[n0 + i] += s * amp * env * gl;
    bus.R[n0 + i] += s * amp * env * gr;
  }
}

function addKick(bus, start, amp = 0.05) {
  const n0 = Math.floor(start * SR);
  const N = Math.min(bus.n - n0, Math.floor(0.32 * SR));
  let p = 0;
  for (let i = 0; i < N; i++) {
    const t = i / SR;
    const f = 46 + 90 * Math.exp(-t * 16);
    p += f / SR;
    const env = Math.exp(-t * 11) * Math.min(1, t / 0.004);
    const s = Math.sin(TAU * p) * env;
    bus.L[n0 + i] += s * amp;
    bus.R[n0 + i] += s * amp;
  }
}

function addSnare(bus, start, amp = 0.03, soft = false) {
  const n0 = Math.floor(start * SR);
  const N = Math.min(bus.n - n0, Math.floor((soft ? 0.18 : 0.12) * SR));
  let hp = 0, prev = 0;
  for (let i = 0; i < N; i++) {
    const t = i / SR;
    const env = Math.exp(-t * (soft ? 26 : 40)) * Math.min(1, t / 0.003);
    const nz = noise();
    hp = 0.92 * (hp + nz - prev); prev = nz;
    const body = Math.sin(TAU * 180 * t) * Math.exp(-t * 30) * (soft ? 0.5 : 0.25);
    const s = (hp * 0.5 + body) * env;
    bus.L[n0 + i] += s * amp;
    bus.R[n0 + i] += s * amp;
  }
}

function addHat(bus, start, amp = 0.012) {
  const n0 = Math.floor(start * SR);
  const N = Math.min(bus.n - n0, Math.floor(0.07 * SR));
  let prev = 0;
  for (let i = 0; i < N; i++) {
    const t = i / SR;
    const env = Math.exp(-t * 55);
    const nz = noise();
    const hp = nz - prev; prev = nz;
    bus.L[n0 + i] += hp * env * amp;
    bus.R[n0 + i] += hp * env * amp;
  }
}

function addNoiseBed(bus, amp, cutoff = 0.25) {
  let l = 0;
  for (let i = 0; i < bus.n; i++) {
    l = l * (1 - cutoff) + noise() * cutoff;
    const s = l * amp;
    bus.L[i] += s; bus.R[i] += s * 0.9;
  }
}

function addVinyl(bus, amp = 0.006) {
  let l = 0;
  for (let i = 0; i < bus.n; i++) {
    l = l * 0.7 + noise() * 0.3;
    let s = l * amp;
    if (rnd() < 0.00012) s += noise() * amp * 6;
    bus.L[i] += s; bus.R[i] += s;
  }
}

function lowpass(bus, cutoff, q = 0.8) {
  const w0 = TAU * cutoff / SR, alpha = Math.sin(w0) / (2 * q), cw = Math.cos(w0);
  const b0 = (1 - cw) / 2, b1 = 1 - cw, b2 = (1 - cw) / 2;
  const a0 = 1 + alpha, a1 = -2 * cw, a2 = 1 - alpha;
  for (const ch of ['L', 'R']) {
    const x = bus[ch];
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < x.length; i++) {
      const y = (b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0;
      x2 = x1; x1 = x[i]; x2 = x2; y2 = y1; y1 = y;
      x[i] = y;
    }
  }
}

function reverb(bus, amount = 0.18, decay = 0.55) {
  const wetL = new Float32Array(bus.n), wetR = new Float32Array(bus.n);
  const combs = [[0.0297, 0.8], [0.0371, 0.7], [0.0411, 0.6], [0.0437, 0.5]];
  for (const [sec, g] of combs) {
    const d = Math.floor(sec * SR);
    for (const [src, dst] of [[bus.L, wetL], [bus.R, wetR]]) {
      for (let i = d; i < bus.n; i++) {
        const y = src[i] + dst[i - d] * g * decay;
        dst[i] += y * 0.25;
      }
    }
  }
  for (const wet of [wetL, wetR]) {
    for (let i = 0; i < bus.n; i++) wet[i] = wet[i] * amount;
  }
  let l = 0, r = 0;
  for (let i = 0; i < bus.n; i++) {
    l = l * 0.7 + wetL[i] * 0.3; r = r * 0.7 + wetR[i] * 0.3;
    bus.L[i] += l; bus.R[i] += r;
  }
}

function normalize(bus, peak = 0.92) {
  let mx = 0;
  for (let i = 0; i < bus.n; i++) mx = Math.max(mx, Math.abs(bus.L[i]), Math.abs(bus.R[i]));
  if (!mx) return;
  const g = peak / mx;
  const fade = Math.floor(0.4 * SR);
  for (let i = 0; i < bus.n; i++) {
    let e = 1;
    if (i < fade) e = i / fade;
    if (i > bus.n - fade) e = Math.max(0, (bus.n - i) / fade);
    bus.L[i] *= g * e; bus.R[i] *= g * e;
  }
}

function writeWAV(bus) {
  const n = bus.n;
  const bytes = n * 4;
  const ab = Buffer.alloc(44 + bytes);
  ab.write('RIFF', 0); ab.writeUInt32LE(36 + bytes, 4); ab.write('WAVE', 8);
  ab.write('fmt ', 12); ab.writeUInt32LE(16, 16); ab.writeUInt16LE(1, 20);
  ab.writeUInt16LE(2, 22); ab.writeUInt32LE(SR, 24); ab.writeUInt32LE(SR * 4, 28);
  ab.writeUInt16LE(4, 32); ab.writeUInt16LE(16, 34);
  ab.write('data', 36); ab.writeUInt32LE(bytes, 40);
  let o = 44;
  for (let i = 0; i < n; i++) {
    const l = Math.max(-1, Math.min(1, bus.L[i]));
    const r = Math.max(-1, Math.min(1, bus.R[i]));
    ab.writeInt16LE(Math.round(l * 32767), o);
    ab.writeInt16LE(Math.round(r * 32767), o + 2);
    o += 4;
  }
  return ab;
}

/* ---------------- 六首曲子 ---------------- */
const tracks = [];

function trackNight() {
  const pad = makeBus(), bell = makeBus(), bass = makeBus();
  const chords = [
    [50, 57, 64, 65, 69], [46, 53, 58, 62], [43, 50, 55, 58],
    [45, 52, 57, 60], [50, 57, 64, 65, 69], [46, 53, 58, 62]
  ];
  chords.forEach((c, k) => {
    const t = k * 8;
    addPad(pad, c, t, 8.8, 0.02);
    addBass(bass, c[0] - 12, t, 8, 0.022);
    if (k % 2 === 0) addBell(bell, c[2] + 12, t + 2.2, 0.008, 0.3);
    addBell(bell, c[3] + 12, t + 4.8, 0.006, -0.3);
  });
  addVoice(bell, midi(74), 20, 3.4, 0.004, 0.2, { vibrato: 0.006, attack: 0.8, release: 1.5 });
  addVoice(bell, midi(81), 36, 4, 0.0035, -0.2, { vibrato: 0.005, attack: 1.2, release: 1.8 });
  lowpass(pad, 2400);
  reverb(pad, 0.22);
  reverb(bell, 0.3);
  for (const b of [pad, bass, bell]) normalize(b);
  return [pad, bass, bell];
}

function trackRain() {
  const rh = makeBus(), drums = makeBus(), bass = makeBus(), bed = makeBus();
  const chords = [[48, 52, 55, 59], [45, 48, 52, 55], [41, 45, 48, 52], [43, 47, 50, 52]];
  const roots = [36, 33, 29, 31];
  const beat = 60 / 66;
  for (let bar = 0; bar < 6; bar++) {
    const c = chords[bar % 4], t = bar * 8;
    addPad(rh, c, t, 7.6, 0.012);
    c.forEach((n, i) => addRhodes(rh, n + 12, t + 0.2 + i * 0.28, 0.012, (i - 1.5) / 3));
    addRhodes(rh, c[2] + 12, t + 2.4, 0.01, 0.3);
    addBass(bass, roots[bar % 4], t, beat * 7, 0.026);
    for (let b = 0; b < 7; b++) {
      const bt = t + b * beat;
      if (b % 2 === 0) addKick(drums, bt, 0.03);
      if (b % 2 === 1) addSnare(drums, bt, 0.018, true);
      if (b % 2 === 0) addHat(drums, bt + beat / 2, 0.008);
    }
  }
  addVinyl(bed, 0.004);
  lowpass(rh, 3800);
  lowpass(drums, 6000);
  reverb(rh, 0.16);
  return [rh, drums, bass, bed];
}

function trackFlight() {
  const pad = makeBus(), arp = makeBus(), drums = makeBus(), bass = makeBus(), lead = makeBus();
  const chords = [[45, 48, 52], [41, 45, 48], [48, 52, 55], [43, 47, 50]];
  const beat = 60 / 96;
  for (let bar = 0; bar < 12; bar++) {
    const c = chords[bar % 4], t = bar * 4;
    addPad(pad, c, t, 4.2, 0.012);
    addBass(bass, c[0] - 12, t, beat * 3.6, 0.025);
    for (let s = 0; s < 16; s++) {
      const n = c[s % 3] + 12 + (s % 4 === 3 ? 12 : 0);
      addPluck(arp, n, t + s * beat / 4, 0.009, s % 2 ? 0.3 : -0.3, { len: 0.16 });
    }
    for (let b = 0; b < 4; b++) {
      addKick(drums, t + b * beat, 0.04);
      if (b === 1 || b === 3) addSnare(drums, t + b * beat, 0.022);
      addHat(drums, t + b * beat + beat / 2, 0.009);
    }
  }
  const leadNotes = [[0, 76, 1.2], [1.2, 72, 0.9], [2.2, 69, 1.4], [8, 79, 1.5], [9.6, 76, 1.2], [16, 72, 1.0], [17.2, 69, 1.6], [24, 76, 1.2], [25.2, 81, 1.4], [32, 79, 1.8]];
  leadNotes.forEach(([t, n, d]) => addVoice(lead, midi(n), t, d, 0.012, 0.15, { type: 'triangle', attack: 0.15, release: 0.5 }));
  lowpass(pad, 2600);
  lowpass(arp, 5000);
  reverb(pad, 0.14); reverb(lead, 0.2); reverb(arp, 0.12);
  return [pad, arp, drums, bass, lead];
}

function trackSea() {
  const pad = makeBus(), bell = makeBus(), drums = makeBus(), bed = makeBus();
  const chords = [[41, 45, 48, 52], [38, 41, 45, 48], [46, 50, 53, 57], [48, 52, 55, 59]];
  const beat = 60 / 72;
  for (let bar = 0; bar < 6; bar++) {
    const c = chords[bar % 4], t = bar * 8;
    addPad(pad, c, t, 8.4, 0.014);
    [0, 1, 2, 3].forEach(i => addBell(bell, c[(i + bar) % 4] + 12, t + 1.2 + i * 1.6, 0.007, [-0.4, -0.1, 0.2, 0.45][i]));
    addBass(pad, c[0] - 12, t, 7.5, 0.012);
    for (let b = 0; b < 4; b++) {
      if (b % 2 === 0) addKick(drums, t + b * beat * 2, 0.025);
      if (b === 2) addSnare(drums, t + b * beat * 2, 0.014, true);
    }
  }
  addNoiseBed(bed, 0.006, 0.05);
  lowpass(pad, 3000); lowpass(bell, 6000);
  reverb(bell, 0.25); reverb(pad, 0.18);
  return [pad, bell, drums, bed];
}

function trackMorning() {
  const rh = makeBus(), drums = makeBus(), bass = makeBus(), bed = makeBus(), chirp = makeBus();
  const chords = [[43, 47, 50, 54], [40, 43, 47, 50], [36, 40, 43, 47], [38, 42, 45, 47]];
  const roots = [31, 28, 24, 26];
  const beat = 60 / 70;
  for (let bar = 0; bar < 6; bar++) {
    const c = chords[bar % 4], t = bar * 8;
    addPad(rh, c, t, 7.4, 0.01);
    c.forEach((n, i) => addRhodes(rh, n + 12, t + 0.4 + i * 0.7, 0.011, (i - 1.5) / 3));
    addBass(bass, roots[bar % 4], t, 7, 0.024);
    for (let b = 0; b < 8; b++) {
      if (b % 4 === 0) addKick(drums, t + b * beat, 0.025);
      if (b % 4 === 2) addSnare(drums, t + b * beat, 0.015, true);
      if (b % 2 === 1) addHat(drums, t + b * beat, 0.005);
    }
    if (bar % 2 === 0) {
      const ct = t + 3.2;
      addVoice(chirp, 2600, ct, 0.35, 0.003, 0.4, { type: 'sine', attack: 0.05, release: 0.2, vibrato: 0.08 });
      addVoice(chirp, 3100, ct + 0.45, 0.25, 0.0025, 0.5, { type: 'sine', attack: 0.05, release: 0.18, vibrato: 0.1 });
    }
  }
  addVinyl(bed, 0.003);
  lowpass(rh, 4000); lowpass(drums, 7000);
  reverb(rh, 0.15); reverb(chirp, 0.1);
  return [rh, drums, bass, bed, chirp];
}

function trackStardust() {
  const pad = makeBus(), piano = makeBus(), boom = makeBus(), shimmer = makeBus();
  const chords = [[40, 47, 52, 55, 59], [36, 40, 43, 47], [45, 48, 52, 55], [47, 50, 52, 54]];
  chords.forEach((c, k) => {
    const t = k * 12;
    addPad(pad, c, t, 12.5, 0.018);
    addBass(pad, c[0] - 12, t, 11, 0.016);
  });
  const motif = [
    [0, 64], [1.4, 67], [2.6, 71], [4.2, 67], [6.2, 64], [8.4, 62],
    [12, 64], [13.4, 69], [14.8, 72], [18, 69], [24, 67], [25.4, 71], [27, 74], [30, 71], [36, 64], [37.4, 67], [39, 62], [42, 59]
  ];
  motif.forEach(([t, n]) => {
    addRhodes(piano, n, t, 0.013, 0.1);
    addBell(shimmer, n + 12, t + 0.05, 0.004, -0.1);
  });
  addKick(boom, 0, 0.02); addKick(boom, 24, 0.016);
  addVoice(shimmer, midi(79), 10, 5, 0.004, 0.3, { vibrato: 0.004, attack: 1.5, release: 2 });
  addVoice(shimmer, midi(86), 34, 6, 0.003, -0.3, { vibrato: 0.003, attack: 2, release: 2 });
  lowpass(pad, 2200); lowpass(piano, 4200);
  reverb(pad, 0.26); reverb(piano, 0.25); reverb(shimmer, 0.35);
  return [pad, piano, boom, shimmer];
}

function trackAlley() {
  const rh = makeBus(), drums = makeBus(), bass = makeBus(), bed = makeBus(), air = makeBus();
  const chords = [[45, 49, 52, 56], [41, 45, 48, 52], [38, 41, 45, 48], [43, 46, 50, 53]];
  const roots = [33, 29, 26, 31];
  const beat = 60 / 68;
  for (let bar = 0; bar < 6; bar++) {
    const c = chords[bar % 4], t = bar * 8;
    addPad(rh, c, t, 7.5, 0.011);
    c.forEach((n, i) => addRhodes(rh, n + 12, t + 0.35 + i * 0.62, 0.010, (i - 1.5) / 3));
    addBass(bass, roots[bar % 4], t, beat * 7, 0.022);
    for (let b = 0; b < 8; b++) {
      const bt = t + b * beat;
      if (b % 4 === 0) addKick(drums, bt, 0.023);
      if (b % 4 === 2) addSnare(drums, bt, 0.013, true);
      if (b % 2 === 1) addHat(drums, bt, 0.0055);
    }
    if (bar % 2 === 0) addRhodes(air, c[3] + 12, t + 3.1, 0.007, 0.35);
    if (bar % 3 === 1) addBell(air, c[2] + 12, t + 5.2, 0.004, -0.3);
  }
  addVinyl(bed, 0.0035);
  addNoiseBed(bed, 0.0015, 0.12);
  lowpass(rh, 3600); lowpass(drums, 5600);
  reverb(rh, 0.18); reverb(air, 0.22);
  return [rh, drums, bass, bed, air];
}

function trackTide() {
  const pad = makeBus(), bell = makeBus(), drums = makeBus(), bass = makeBus(), bed = makeBus();
  const chords = [[38, 43, 47, 50], [36, 40, 43, 47], [45, 48, 52, 55], [41, 45, 48, 52]];
  const beat = 60 / 74;
  for (let bar = 0; bar < 6; bar++) {
    const c = chords[bar % 4], t = bar * 8;
    addPad(pad, c, t, 8.2, 0.013);
    addBass(bass, c[0] - 12, t, 7.6, 0.02);
    [0, 1, 2].forEach(i => addBell(bell, c[(i + bar) % 4] + 12, t + 1.5 + i * 2.1, 0.0055, [-0.35, 0.1, 0.4][i]));
    for (let b = 0; b < 4; b++) {
      const bt = t + b * beat * 2;
      if (b % 2 === 0) addKick(drums, bt, 0.022);
      if (b === 1) addSnare(drums, bt, 0.012, true);
    }
  }
  const melody = [[2, 67, 2.2, 0.2], [6, 71, 1.6, -0.2], [12, 72, 2.4, 0.15], [18, 67, 1.8, -0.25], [24, 74, 2.6, 0.2], [31, 71, 2.0, -0.1], [38, 67, 2.4, 0.25]];
  melody.forEach(([t, n, d, p]) => addVoice(bell, midi(n), t, d, 0.0038, p, { type: 'triangle', attack: 0.5, release: 1.2, vibrato: 0.004 }));
  addNoiseBed(bed, 0.0035, 0.08);
  lowpass(pad, 2800); lowpass(bell, 6200);
  reverb(pad, 0.2); reverb(bell, 0.3);
  return [pad, bell, drums, bass, bed];
}

function trackNeon() {
  const pad = makeBus(), arp = makeBus(), drums = makeBus(), bass = makeBus(), lead = makeBus();
  const chords = [[45, 48, 52], [41, 45, 48], [48, 52, 55], [43, 47, 50]];
  const beat = 60 / 104;
  for (let bar = 0; bar < 12; bar++) {
    const c = chords[bar % 4], t = bar * 4;
    addPad(pad, c, t, 4.4, 0.012, { type: 'saw', attack: 0.6, release: 1.1 });
    addBass(bass, c[0] - 12, t, beat * 3.6, 0.026);
    for (let s = 0; s < 16; s++) {
      const n = c[s % 3] + 12 + (s % 8 === 7 ? 12 : 0);
      addPluck(arp, n, t + s * beat / 4, 0.008, s % 2 ? 0.32 : -0.32, { len: 0.12 });
    }
    for (let b = 0; b < 4; b++) {
      addKick(drums, t + b * beat, 0.038);
      if (b === 2) addSnare(drums, t + b * beat, 0.021);
      addHat(drums, t + b * beat + beat / 2, 0.008);
    }
    if (bar % 4 === 2) {
      addVoice(lead, midi(c[2] + 12), t + 0.9, 2.2, 0.009, 0.15, { type: 'triangle', attack: 0.25, release: 0.8, vibrato: 0.005 });
    }
  }
  lowpass(pad, 2300); lowpass(arp, 5200); lowpass(lead, 5000);
  reverb(pad, 0.15); reverb(arp, 0.1); reverb(lead, 0.18);
  return [pad, arp, drums, bass, lead];
}

function trackPine() {
  const pad = makeBus(), bell = makeBus(), wind = makeBus(), bass = makeBus();
  const chords = [[43, 47, 50, 54], [40, 44, 47, 52], [36, 40, 43, 47], [38, 42, 45, 49]];
  chords.forEach((c, k) => {
    const t = k * 12;
    addPad(pad, c, t, 12.6, 0.017, { type: 'triangle' });
    addBass(bass, c[0] - 12, t, 11.5, 0.014);
  });
  const motif = [
    [1.0, 74], [3.4, 79], [5.8, 74], [9.0, 71], [12.0, 74], [14.4, 78], [17.6, 74], [21.0, 71],
    [24.0, 74], [26.8, 81], [29.4, 78], [33.0, 74], [36.0, 71], [38.2, 74], [41.4, 69], [44.0, 74]
  ];
  motif.forEach(([t, n], i) => {
    addBell(bell, n, t, i % 3 === 0 ? 0.0055 : 0.0038, ((i % 5) - 2) / 4);
  });
  addNoiseBed(wind, 0.004, 0.05);
  addVinyl(wind, 0.0015);
  lowpass(pad, 2100); lowpass(bell, 5600); lowpass(wind, 1200);
  reverb(pad, 0.24); reverb(bell, 0.34);
  return [pad, bell, wind, bass];
}

tracks.push({
  file: 'liuli-night', title: '琉璃夜色', artist: 'Liuli Studio', album: '内置 · 夜色章',
  cover: 'assets/covers/night-cover.jpg', colors: { accent: [264, 62, 58], accent2: [292, 70, 62] },
  lyrics: [
    [1.0, '夜色落进玻璃的褶皱里'], [6.4, '每一道光都慢慢化开'], [11.6, '我们把声音调得很低'],
    [17.2, '低到能听见城市的呼吸'], [23.0, '月亮停在半透明的边缘'], [29.4, '所有颜色都向里收拢'],
    [35.6, '这就是琉璃的夜色'], [41.0, '安静，却一直亮着']
  ],
  render: trackNight
});
tracks.push({
  file: 'liuli-rain', title: '雨后玻璃', artist: 'Liuli Studio', album: '内置 · 夜色章',
  cover: 'assets/covers/rain-cover.jpg', colors: { accent: [174, 45, 52], accent2: [196, 50, 60] },
  lyrics: [
    [1.0, '雨停了，玻璃还留着水痕'], [5.2, '光沿着一道道痕迹往下走'], [9.8, '我把窗推开一点点'],
    [14.4, '让风把房间翻个面'], [19.2, '空气里全是新的颜色'], [24.6, '像有人轻轻按下了播放键'],
    [30.2, '街灯在水里重新排好队'], [36.0, '世界被擦得很干净'], [42.0, '只剩一点凉，和一点亮']
  ],
  render: trackRain
});
tracks.push({
  file: 'liuli-flight', title: '夜航', artist: 'Liuli Studio', album: '内置 · 远行章',
  cover: 'assets/covers/flight-cover.jpg', colors: { accent: [196, 70, 55], accent2: [168, 65, 58] },
  lyrics: [
    [1.0, '舱内的灯只剩下一条线'], [5.6, '云在下面慢慢退成海'], [10.4, '没有人说话，也没有人睡'],
    [15.2, '我们只是往前，一直往前'], [20.0, '舷窗外有一条很淡的绿'], [25.0, '像谁把极光折进了玻璃'],
    [31.0, '高度表上的数字不再变化'], [36.4, '天快亮了'], [42.0, '我们还在往前']
  ],
  render: trackFlight
});
tracks.push({
  file: 'liuli-sea', title: '玻璃海', artist: 'Liuli Studio', album: '内置 · 远行章',
  cover: 'assets/covers/sea-cover.jpg', colors: { accent: [176, 55, 62], accent2: [198, 60, 66] },
  lyrics: [
    [1.0, '海面像一块被晒暖的玻璃'], [6.0, '浪把光推来，又收回去'], [11.0, '脚下的沙很细，很轻'],
    [16.4, '每一步都像踩在透明的纸上'], [22.0, '远处有船，慢得几乎不动'], [28.0, '我把手伸进水里'],
    [34.0, '捞起一小块会发亮的蓝'], [40.0, '它很快又从指缝里流走']
  ],
  render: trackSea
});
tracks.push({
  file: 'liuli-morning', title: '晨雾电台', artist: 'Liuli Studio', album: '内置 · 清晨章',
  cover: 'assets/covers/morning-cover.jpg', colors: { accent: [22, 72, 66], accent2: [40, 70, 68] },
  lyrics: [
    [1.0, '六点半，雾还没有散'], [5.6, '收音机先醒了过来'], [10.4, '主持人念着今天的天气'],
    [15.2, '说午后会有一点点风'], [20.0, '我把杯子放在窗台上'], [25.2, '看热气慢慢写成一朵云'],
    [31.0, '楼下的树开始有声音'], [36.4, '城市像一台刚预热的机器'], [42.0, '早安，今天也慢慢来']
  ],
  render: trackMorning
});
tracks.push({
  file: 'liuli-stardust', title: '星尘回声', artist: 'Liuli Studio', album: '内置 · 星尘章',
  cover: 'assets/covers/stardust-cover.jpg', colors: { accent: [280, 55, 50], accent2: [315, 60, 60] },
  lyrics: [
    [2.0, '有些声音走了很久才到这里'], [8.0, '它们穿过尘埃，穿过没有名字的夜'], [14.0, '落在玻璃上，变成很细的光'],
    [20.0, '我们听见的，是很久以前的一次呼吸'], [27.0, '所以别急着关掉'], [33.0, '让回声再多待一会儿'],
    [39.0, '宇宙很大，而此刻很小'], [44.0, '小到刚好装下一首歌']
  ],
  render: trackStardust
});
tracks.push({
  file: 'liuli-alley', title: '雨巷来信', artist: 'Liuli Studio', album: '内置 · 雨巷章',
  cover: 'assets/covers/alley-cover.jpg', colors: { accent: [174, 48, 55], accent2: [196, 52, 62] },
  lyrics: [
    [1.0, '雨把窄巷洗成一条发亮的线'], [5.8, '脚步声在玻璃上轻轻回弹'], [10.4, '有人把伞收好，靠在旧墙边'],
    [15.2, '信纸被风翻到没有写完的那页'], [20.4, '青苔和霓虹一起亮起来'], [25.6, '我把心事折成很小的方块'],
    [31.0, '投进巷口那只沉默的邮筒'], [36.4, '雨还在下，回信应该不远'], [42.0, '再等一会儿，灯就亮了']
  ],
  render: trackAlley
});
tracks.push({
  file: 'liuli-tide', title: '潮汐明信片', artist: 'Liuli Studio', album: '内置 · 潮汐章',
  cover: 'assets/covers/tide-cover.jpg', colors: { accent: [198, 62, 58], accent2: [176, 58, 64] },
  lyrics: [
    [1.2, '海水把一层光推到脚边'], [6.0, '像一张没有署名的明信片'], [10.8, '背面写着：今天风很轻'],
    [15.6, '浪花在礁石上练习呼吸'], [20.8, '远处的船把黄昏拖得很长'], [26.0, '我把鞋提在手里，慢慢走'],
    [31.4, '潮水退去，留下细小的金'], [36.8, '有些告别，其实会再回来'], [42.0, '等下一次潮汐，把信寄出']
  ],
  render: trackTide
});
tracks.push({
  file: 'liuli-neon', title: '霓虹走廊', artist: 'Liuli Studio', album: '内置 · 霓虹章',
  cover: 'assets/covers/neon-cover.jpg', colors: { accent: [290, 65, 56], accent2: [210, 75, 62] },
  lyrics: [
    [1.0, '走廊尽头有一条不肯睡的灯'], [5.2, '紫色和蓝色在玻璃上换班'], [9.6, '电梯门开了又合，没有人出来'],
    [13.8, '我把影子留在自动售货机旁'], [18.4, '城市的心跳从地板下传来'], [23.0, '每一步都踩在细碎的电光'],
    [27.8, '拐角之后，是另一段霓虹'], [33.0, '别回头，夜还很长'], [38.6, '灯会一直亮到明早'], [43.0, '我们也是']
  ],
  render: trackNeon
});
tracks.push({
  file: 'liuli-pine', title: '松间风', artist: 'Liuli Studio', album: '内置 · 山野章',
  cover: 'assets/covers/pine-cover.jpg', colors: { accent: [138, 35, 48], accent2: [160, 38, 56] },
  lyrics: [
    [2.4, '风从松针之间侧身走过'], [8.0, '带起一点树脂和晨雾的味道'], [14.0, '山谷还没有完全醒'],
    [19.6, '远处的钟声被树叶轻轻接住'], [25.0, '我坐在石阶上，听见光落下来'], [30.6, '很慢，很轻，像一场没有结束的呼吸'],
    [36.2, '松间风不问来处'], [41.4, '只把今天吹得更长一点']
  ],
  render: trackPine
});

/* ---------------- 输出 ---------------- */
const ffmpeg = process.argv[2];
if (!ffmpeg) throw new Error('缺少 ffmpeg 路径');
fs.mkdirSync(OUT, { recursive: true });
fs.mkdirSync('.tmp/audio', { recursive: true });

for (const t of tracks) {
  const buses = t.render();
  const mix = makeBus();
  for (const b of buses) {
    for (let i = 0; i < mix.n; i++) { mix.L[i] += b.L[i]; mix.R[i] += b.R[i]; }
  }
  normalize(mix, 0.9);
  const wav = path.join('.tmp/audio', t.file + '.wav');
  fs.writeFileSync(wav, writeWAV(mix));
  const mp3 = path.join(OUT, t.file + '.mp3');
  execFileSync(ffmpeg, ['-y', '-i', wav, '-codec:a', 'libmp3lame', '-b:a', '160k', '-ar', '44100', mp3], { stdio: 'ignore' });
  const lrc = t.lyrics.map(([time, text]) => {
    const m = Math.floor(time / 60), s = (time % 60).toFixed(2).padStart(5, '0');
    return `[${String(m).padStart(2, '0')}:${s}]${text}`;
  }).join('\n') + '\n';
  fs.writeFileSync(path.join(OUT, t.file + '.lrc'), lrc, 'utf8');
  fs.unlinkSync(wav);
  console.log(t.file, (fs.statSync(mp3).size / 1024).toFixed(0) + 'KB');
}
console.log('done');
