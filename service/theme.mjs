// Duvar kağıdından parlak, yumuşak palet türetir (Real67 "Wallpaper" paleti).
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const run = promisify(execFile);
const CUR = path.join(os.homedir(), '.local/state/omarchy/current');
const BG = path.join(CUR, 'background');
const COLORS = path.join(CUR, 'theme/colors.toml');
const N = 96;
const BINS = 36;
const VIDEO = /\.(mp4|webm|mkv|mov|avi|m4v)$/i;

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const wrap = (h) => ((h % 360) + 360) % 360;
// a'dan b'ye en kısa yay farkı (-180..180)
const dh = (a, b) => ((b - a + 540) % 360) - 180;

function rgb2hsv(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  let h = 0;
  if (d) {
    if (mx === r) h = ((g - b) / d) % 6;
    else if (mx === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h = wrap(h * 60);
  }
  return [h, mx ? d / mx : 0, mx];
}

function hsv2hex(h, s, v) {
  h = wrap(h);
  const c = v * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = v - c;
  const [r, g, b] = [[c, x, 0], [x, c, 0], [0, c, x], [0, x, c], [x, 0, c], [c, 0, x]][Math.floor(h / 60) % 6];
  return '#' + [r, g, b].map((k) => Math.round((k + m) * 255).toString(16).padStart(2, '0')).join('');
}

function hex2hsv(hex) {
  const n = parseInt(hex.slice(1), 16);
  return rgb2hsv((n >> 16) & 255, (n >> 8) & 255, n & 255);
}

async function readPixels(file) {
  const opt = { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024, timeout: 20000 };
  if (VIDEO.test(file)) {
    const { stdout } = await run('ffmpeg', ['-v', 'error', '-i', file, '-frames:v', '1',
      '-vf', `scale=${N}:${N}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], opt);
    return stdout;
  }
  const { stdout } = await run('magick', [`${file}[0]`, '-resize', `${N}x${N}`, '-depth', '8', 'rgb:-'], opt);
  return stdout;
}

// Piksellerden tepe (hue, s) listesi; yoksa []
function peaksFromPixels(buf) {
  const hist = new Array(BINS).fill(0);
  const sSum = new Array(BINS).fill(0);
  const hx = new Array(BINS).fill(0), hy = new Array(BINS).fill(0);
  for (let i = 0; i + 2 < buf.length; i += 3) {
    const [h, s, v] = rgb2hsv(buf[i], buf[i + 1], buf[i + 2]);
    if (v < 0.15 || s < 0.2) continue;
    const w = s * v;
    const b = Math.floor(h / (360 / BINS)) % BINS;
    hist[b] += w; sSum[b] += w * s;
    hx[b] += w * Math.cos((h * Math.PI) / 180);
    hy[b] += w * Math.sin((h * Math.PI) / 180);
  }
  const total = hist.reduce((a, b) => a + b, 0);
  if (total < buf.length / 3 * 0.01 * 0.3) return []; // neredeyse renksiz

  // dairesel yumuşatma
  const sm = hist.map((_, i) => (hist[(i + BINS - 1) % BINS] + 2 * hist[i] + hist[(i + 1) % BINS]) / 4);
  const cand = [];
  for (let i = 0; i < BINS; i++) {
    const p = sm[(i + BINS - 1) % BINS], n = sm[(i + 1) % BINS];
    if (sm[i] > 0 && sm[i] >= p && sm[i] > n) cand.push(i);
  }
  cand.sort((a, b) => sm[b] - sm[a]);
  const top = sm[cand[0]];
  const step = 360 / BINS, picked = [];
  for (const i of cand) {
    if (picked.length >= 5 || sm[i] < top * 0.25) break;
    const c = (i + 0.5) * step;
    if (picked.some((p) => Math.abs(dh(p.c, c)) < 25)) continue;
    picked.push({ c, i });
  }
  // tepe çevresindeki (±1 kutu) ortalama hue ve doygunluk
  return picked.map(({ i }) => {
    let x = 0, y = 0, w = 0, s = 0;
    for (const k of [i - 1, i, i + 1]) {
      const b = (k + BINS) % BINS;
      x += hx[b]; y += hy[b]; w += hist[b]; s += sSum[b];
    }
    const h = wrap((Math.atan2(y, x) * 180) / Math.PI);
    return { h, s: w ? s / w : 1 };
  });
}

// Tepelerden 4-6 duraklı döngüsel palet
function buildStops(peaks) {
  let hs = peaks.map((p) => p.h).sort((a, b) => a - b);
  const sat = clamp(peaks.reduce((a, p) => a + p.s, 0) / peaks.length, 0.75, 1);
  if (hs.length === 1) {
    const h = hs[0];
    hs = [h - 25, h, h + 25, h];
  } else if (hs.length === 2) {
    const [a, b] = hs;
    const m = wrap(a + dh(a, b) / 2);
    hs = [a, m, b, m];
  } else if (hs.length === 3) {
    // en geniş boşluğa ara renk ekle
    let bi = 0, bg = -1;
    for (let i = 0; i < 3; i++) {
      const g = wrap(hs[(i + 1) % 3] - hs[i]) || 360;
      if (g > bg) { bg = g; bi = i; }
    }
    hs.splice(bi + 1, 0, wrap(hs[bi] + bg / 2));
  }
  return hs.map((h) => hsv2hex(h, sat, 1));
}

// Yedek: temanın vurgu rengi (gri ise en doygun ANSI rengi)
function accentFallback() {
  let txt = '';
  try { txt = fs.readFileSync(COLORS, 'utf8'); } catch { /* yok */ }
  const get = (k) => (txt.match(new RegExp(`^${k}\\s*=\\s*"(#[0-9a-fA-F]{6})"`, 'm')) || [])[1];
  let best = null;
  for (const k of ['accent', 'blue', 'cyan', 'magenta', 'red', 'green', 'orange', 'yellow', 'bright_blue', 'bright_cyan', 'bright_magenta']) {
    const hex = get(k);
    if (!hex) continue;
    const [h, s, v] = hex2hsv(hex);
    if (k === 'accent' && s >= 0.35 && v >= 0.3) { best = { h, s }; break; }
    if (v >= 0.3 && (!best || s > best.s)) best = { h, s };
  }
  const h = best && best.s >= 0.25 ? best.h : 210; // hiçbiri yoksa mavi
  return [h - 25, h, h + 25, h].map((x) => hsv2hex(x, 0.9, 1));
}

export async function paletteFromImage(file) {
  const peaks = peaksFromPixels(await readPixels(path.resolve(file)));
  if (!peaks.length) throw new Error('renksiz görüntü');
  return buildStops(peaks);
}

export function createTheme({ log = () => {}, onChange = () => {} } = {}) {
  let stops = null, watcher = null, poll = null, deb = null, running = false, lastKey = '', busy = false, again = false;
  const logged = new Set();
  const logOnce = (kind, msg) => { if (!logged.has(kind)) { logged.add(kind); try { log(msg); } catch { /* */ } } };

  const key = () => {
    try {
      const t = fs.realpathSync(BG);
      return `${t}:${fs.statSync(t).mtimeMs}`;
    } catch { return ''; }
  };

  async function compute() {
    if (busy) { again = true; return; }
    busy = true;
    try {
      lastKey = key();
      let next;
      try {
        next = await paletteFromImage(fs.realpathSync(BG));
      } catch (e) {
        logOnce('img', `tema: görüntüden palet çıkmadı (${e.message}), vurgu rengi kullanılıyor`);
        next = accentFallback();
      }
      if (!running) return;
      if (!stops || stops.join() !== next.join()) {
        stops = next;
        try { onChange(stops); } catch (e) { logOnce('cb', `tema: onChange hatası ${e.message}`); }
      }
    } catch (e) {
      logOnce('compute', `tema: ${e.message}`);
    } finally {
      busy = false;
      if (again && running) { again = false; compute(); }
    }
  }

  const schedule = () => {
    clearTimeout(deb);
    deb = setTimeout(compute, 700);
    deb.unref();
  };

  return {
    start() {
      if (running) return;
      running = true;
      compute();
      try {
        watcher = fs.watch(CUR, schedule);
        watcher.on('error', (e) => logOnce('watch', `tema: izleme hatası ${e.message}`));
      } catch (e) { logOnce('watch', `tema: izleme açılamadı ${e.message}`); }
      poll = setInterval(() => { if (key() !== lastKey) schedule(); }, 15000);
      poll.unref();
    },
    stop() {
      running = false;
      clearTimeout(deb); clearInterval(poll);
      try { watcher?.close(); } catch { /* */ }
      watcher = poll = deb = null;
    },
    get() { return stops; },
  };
}
