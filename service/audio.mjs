// Müzik analizi: parec ile sistem sesini dinler, bas/orta/tiz/seviye/beat üretir.
import { spawn } from 'node:child_process';

const RATE = 16000;
const HOP_MS = 10;

// RBJ biyquad katsayıları (Butterworth Q)
function biquad(type, fc, fs, q = Math.SQRT1_2) {
  const w = 2 * Math.PI * fc / fs, c = Math.cos(w), al = Math.sin(w) / (2 * q);
  let b0, b1, b2;
  if (type === 'lp') { b0 = (1 - c) / 2; b1 = 1 - c; b2 = b0; }
  else { b0 = (1 + c) / 2; b1 = -(1 + c); b2 = b0; }
  const a0 = 1 + al;
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: -2 * c / a0, a2: (1 - al) / a0, z1: 0, z2: 0 };
}

// Tek örnek, transposed direct form II (nesne üretmez)
function run(f, x) {
  const y = f.b0 * x + f.z1;
  f.z1 = f.b1 * x - f.a1 * y + f.z2;
  f.z2 = f.b2 * x - f.a2 * y;
  return y;
}

export function createAnalyzer(sampleRate = RATE) {
  const fs = sampleRate;
  // bas: LP150 x2; orta: (HP150 -> LP2000) x2; tiz: HP2000 x2
  const bA = biquad('lp', 150, fs), bB = biquad('lp', 150, fs);
  const mA = biquad('hp', 150, fs), mB = biquad('lp', 2000, fs);
  const mC = biquad('hp', 150, fs), mD = biquad('lp', 2000, fs);
  const tA = biquad('hp', 2000, fs), tB = biquad('hp', 2000, fs);

  // örnek başına güç ortalaması (bas yavaş, tiz hızlı: ripple azalsın)
  const eB = 1 - Math.exp(-1 / (0.030 * fs));
  const eM = 1 - Math.exp(-1 / (0.015 * fs));
  const eT = 1 - Math.exp(-1 / (0.010 * fs));
  const eL = 1 - Math.exp(-1 / (0.020 * fs));
  let pB = 0, pM = 0, pT = 0, pL = 0;

  const hop = Math.round(fs * HOP_MS / 1000);
  const dt = hop / fs;
  const aAtk = 1 - Math.exp(-dt / 0.015);
  const aRel = 1 - Math.exp(-dt / 0.200);
  const peakDecay = Math.exp(-dt / 6.0);   // ~6 sn tepe düşüşü
  const GATE = 0.004, FLOOR = 0.02;        // gürültü eşiği / minimum tepe
  const peak = [FLOOR, FLOOR, FLOOR, FLOOR];
  const sm = [0, 0, 0, 0];                 // bass, mid, treble, level
  let cnt = 0;
  let lastPush = -1e9;
  let beatT = -1e9, bassAvg = 0, lastBeatT = -1e9;

  function norm(i, rms) {
    // bant tepesi, en güçlü bandın %30'undan aşağı inmez (sızıntı şişmesin)
    const ref = Math.max(peak[0], peak[1], peak[2]) * 0.3;
    const pk = peak[i] = Math.max(peak[i] * peakDecay, rms, FLOOR);
    const pkc = i === 3 ? pk : Math.max(pk, ref);
    const v = (rms - GATE) / (pkc - GATE);
    return v < 0 ? 0 : v > 1 ? 1 : v;
  }
  function smooth(i, v) {
    sm[i] += (v - sm[i]) * (v > sm[i] ? aAtk : aRel);
  }

  function hopDone(nowMs) {
    const nb = norm(0, Math.sqrt(pB)), nm = norm(1, Math.sqrt(pM));
    const nt = norm(2, Math.sqrt(pT)), nl = norm(3, Math.sqrt(pL));
    smooth(0, nb); smooth(1, nm); smooth(2, nt); smooth(3, nl);
    // beat: ham bas, kısa süreli ortalamanın belirgin üstüne çıkarsa
    if (nb > 0.25 && nb > bassAvg * 1.45 + 0.08 && nowMs - lastBeatT > 150) {
      beatT = lastBeatT = nowMs;
    }
    bassAvg += (nb - bassAvg) * (1 - Math.exp(-dt / 0.4));
  }

  return {
    push(pcm, nowMs = Date.now()) {
      lastPush = nowMs;
      for (let i = 0; i < pcm.length; i++) {
        const x = pcm[i] / 32768;
        const b = run(bB, run(bA, x));
        const m = run(mD, run(mC, run(mB, run(mA, x))));
        const t = run(tB, run(tA, x));
        pB += (b * b - pB) * eB;
        pM += (m * m - pM) * eM;
        pT += (t * t - pT) * eT;
        pL += (x * x - pL) * eL;
        if (++cnt >= hop) { cnt = 0; hopDone(nowMs); }
      }
    },
    values(nowMs = Date.now()) {
      // örnek gelmiyorsa (duraklatılmış ses) hızla sön
      const stale = nowMs - lastPush - 100;
      const k = stale > 0 ? Math.exp(-stale / 120) : 1;
      const beatAge = nowMs - beatT;
      const beat = beatAge < 0 ? 1 : Math.exp(-beatAge / 180) * k;
      return {
        level: sm[3] * k, bass: sm[0] * k, mid: sm[1] * k, treble: sm[2] * k,
        beat: beat < 0.01 ? 0 : beat,
      };
    },
    get lastPush() { return lastPush; },
  };
}

export function createAudio({ log = () => {} } = {}) {
  const supported = process.platform === 'linux';
  const an = createAnalyzer(RATE);
  const scratch = new Int16Array(8192);
  const sBytes = Buffer.from(scratch.buffer);
  let wanted = false, child = null, timer = null, carry = -1;
  const logged = new Set();
  const once = (k, msg) => { if (!logged.has(k)) { logged.add(k); log(msg); } };

  function feed(buf) {
    let off = 0;
    while (off < buf.length || carry >= 0) {
      let n = 0;
      if (carry >= 0) { sBytes[n++] = carry; carry = -1; }
      const take = Math.min(buf.length - off, sBytes.length - n);
      buf.copy(sBytes, n, off, off + take);
      off += take; n += take;
      if (n & 1) { carry = sBytes[n - 1]; n--; }
      if (n) an.push(scratch.subarray(0, n >> 1));
      if (!take) break;
    }
  }

  function spawnChild() {
    timer = null;
    if (!wanted) return;
    carry = -1;
    let c;
    try {
      c = spawn('parec', ['--device=@DEFAULT_MONITOR@', '--format=s16le', `--rate=${RATE}`,
        '--channels=1', '--latency-msec=15'], { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      once('spawn', `audio: parec başlatılamadı: ${e.message}`);
      schedule();
      return;
    }
    child = c;
    c.unref(); c.stdout.unref(); c.stderr.unref();
    c.stdout.on('data', feed);
    c.stderr.on('data', (d) => once('stderr', `audio: parec: ${String(d).trim().slice(0, 200)}`));
    c.on('error', (e) => once('error', `audio: parec hata: ${e.message}`));
    c.on('close', (code, sig) => {
      if (child === c) child = null;
      if (wanted) { once('exit', `audio: parec kapandı (${sig || code}), yeniden denenecek`); schedule(); }
    });
  }

  function schedule() {
    if (!wanted || timer) return;
    timer = setTimeout(spawnChild, 2000);
    timer.unref();
  }

  function killChild() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (child) { const c = child; child = null; try { c.kill('SIGKILL'); } catch {} }
  }
  process.on('exit', killChild);

  return {
    start() {
      if (!supported || wanted) return;
      wanted = true;
      spawnChild();
    },
    stop() {
      wanted = false;
      killChild();
    },
    get() {
      if (!supported || !wanted) return null;
      const now = Date.now();
      return { ok: now - an.lastPush < 1000, ...an.values(now) };
    },
    get running() { return supported && wanted; },
  };
}
