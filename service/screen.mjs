// Ekran rengi örnekleyici: grim ile tam kare PPM alır, seyrek pikselleri okuyup
// cols x rows ızgarasına indirger. Linux + Hyprland dışında etkisizdir (get() -> null).
import { spawn, execFile } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';

const GRIM = '/usr/bin/grim';
const RATE = 12;          // varsayılan saniyedeki yakalama (fps seçeneğiyle değişir)
const SX = 8, SY = 5;     // hücre başına örnek (x, y)
const OUT_REFRESH = 2000; // monitör listesi yenileme (ms)

const clamp = (v, a = 0, b = 1) => (v < a ? a : v > b ? b : v);

// Hyprland soket yolu: env varsa onu, yoksa en yeni dizini kullan
function hyprSocket(runtime) {
  const sig = process.env.HYPRLAND_INSTANCE_SIGNATURE;
  if (sig) {
    const p = path.join(runtime, 'hypr', sig, '.socket.sock');
    if (fs.existsSync(p)) return p;
  }
  try {
    const base = path.join(runtime, 'hypr');
    let best = null, bt = 0;
    for (const d of fs.readdirSync(base)) {
      const p = path.join(base, d, '.socket.sock');
      try { const t = fs.statSync(p).mtimeMs; if (t > bt) { bt = t; best = p; } } catch {}
    }
    return best;
  } catch { return null; }
}

function waylandDisplay(runtime) {
  if (process.env.WAYLAND_DISPLAY) return process.env.WAYLAND_DISPLAY;
  try {
    return fs.readdirSync(runtime).filter((f) => /^wayland-\d+$/.test(f)).sort()[0] || null;
  } catch { return null; }
}

export function createScreen({ log = () => {}, cols = 16, rows = 5, fps = RATE } = {}) {
  const runtime = process.env.XDG_RUNTIME_DIR || '/tmp';
  const file = path.join(runtime, `real67-screen-${process.pid}.ppm`);
  const supported = process.platform === 'linux' && fs.existsSync(GRIM);

  let running = false;
  let wanted = null;       // setOutput ile seçilen
  let focused = null;      // Hyprland'ın odaklı monitörü
  let names = [];
  let child = null;
  let timer = null, outTimer = null;
  let last = null;         // { grid, t }
  let failLogged = false;
  let outBusy = false;

  const cells = cols * rows;
  let rowBuf = Buffer.alloc(0);

  // ---- monitör listesi ----
  function parseMonitors(txt) {
    const arr = JSON.parse(txt);
    names = arr.map((m) => m.name);
    const f = arr.find((m) => m.focused);
    focused = f ? f.name : (names[0] || null);
  }
  function viaSocket() {
    return new Promise((resolve, reject) => {
      const p = hyprSocket(runtime);
      if (!p) return reject(new Error('soket yok'));
      const chunks = [];
      const s = net.createConnection(p);
      const to = setTimeout(() => { s.destroy(); reject(new Error('zaman aşımı')); }, 1000);
      s.on('connect', () => s.write('j/monitors'));
      s.on('data', (d) => chunks.push(d));
      s.on('error', (e) => { clearTimeout(to); reject(e); });
      s.on('close', () => { clearTimeout(to); resolve(Buffer.concat(chunks).toString()); });
    });
  }
  function viaHyprctl() {
    return new Promise((resolve, reject) => {
      execFile('hyprctl', ['monitors', '-j'], { timeout: 2000 }, (e, out) => (e ? reject(e) : resolve(out)));
    });
  }
  async function refreshOutputs() {
    if (outBusy) return;
    outBusy = true;
    try {
      let txt;
      try { txt = await viaSocket(); parseMonitors(txt); }
      catch { txt = await viaHyprctl(); parseMonitors(txt); }
    } catch (e) {
      if (!failLogged) { failLogged = true; log('screen: monitör listesi alınamadı: ' + e.message); }
    } finally { outBusy = false; }
  }

  // ---- örnekleme ----
  // Doygun, orta parlaklıktaki piksellere ağırlık verir (siyah bant / beyaz zemin rengi yıkamasın);
  // gerçekten karanlık hücre loş kalır.
  function sample() {
    let fd;
    try {
      fd = fs.openSync(file, 'r');
      const head = Buffer.alloc(64);
      const n = fs.readSync(fd, head, 0, 64, 0);
      const m = /^P6\s+(\d+)\s+(\d+)\s+255\s/.exec(head.toString('latin1', 0, n));
      if (!m) return null;
      const w = +m[1], h = +m[2], off = m[0].length;
      if (w < cols || h < rows) return null;
      if (rowBuf.length < w * 3) rowBuf = Buffer.alloc(w * 3);
      const sr = new Float32Array(cells), sg = new Float32Array(cells), sb = new Float32Array(cells);
      const sw = new Float32Array(cells), sv = new Float32Array(cells);
      const ar = new Float32Array(cells), ag = new Float32Array(cells), ab = new Float32Array(cells);
      const ny = rows * SY, nx = cols * SX;
      const xs = new Int32Array(nx);
      for (let i = 0; i < nx; i++) xs[i] = (((i + 0.5) * w / nx) | 0) * 3;
      for (let j = 0; j < ny; j++) {
        const y = Math.min(h - 1, ((j + 0.5) * h / ny) | 0);
        if (fs.readSync(fd, rowBuf, 0, w * 3, off + y * w * 3) < w * 3) return null;
        const cy = (j / SY) | 0;
        for (let i = 0; i < nx; i++) {
          const q = xs[i];
          const r = rowBuf[q] / 255, g = rowBuf[q + 1] / 255, b = rowBuf[q + 2] / 255;
          const c = cy * cols + ((i / SX) | 0);
          const mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
          const mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
          const sat = mx > 0 ? (mx - mn) / mx : 0;
          sv[c] += mx; ar[c] += r; ag[c] += g; ab[c] += b;
          let wt = clamp((mx - 0.08) / 0.17);          // siyaha yakın sayılmaz
          wt *= 1 - clamp((mn - 0.82) / 0.14);         // beyaza yakın da sayılmaz
          wt *= 0.15 + sat;
          sr[c] += r * wt; sg[c] += g * wt; sb[c] += b * wt; sw[c] += wt;
        }
      }
      const grid = new Float32Array(cells * 3);
      const cnt = SX * SY;
      for (let c = 0; c < cells; c++) {
        const meanV = sv[c] / cnt;
        const bright = Math.min(1, meanV * 1.5);       // parlaklık resmi izler, karanlık sönük kalır
        let r, g, b;
        if (sw[c] > cnt * 0.003) { r = sr[c] / sw[c]; g = sg[c] / sw[c]; b = sb[c] / sw[c]; }
        else { r = ar[c] / cnt; g = ag[c] / cnt; b = ab[c] / cnt; }
        const mx = Math.max(r, g, b, 0.001);
        const mean = (r + g + b) / 3, boost = 1.25;    // biraz daha renk
        const k = bright / mx;
        grid[c * 3] = clamp((mean + (r - mean) * boost) * k);
        grid[c * 3 + 1] = clamp((mean + (g - mean) * boost) * k);
        grid[c * 3 + 2] = clamp((mean + (b - mean) * boost) * k);
      }
      return grid;
    } catch (e) {
      return null;
    } finally {
      if (fd !== undefined) try { fs.closeSync(fd); } catch {}
    }
  }

  // ---- yakalama döngüsü ----
  function capture() {
    timer = null;
    if (!running || child) return;
    const disp = waylandDisplay(runtime);
    const out = (wanted && names.includes(wanted)) ? wanted : focused;
    const args = ['-t', 'ppm', file];
    if (out) args.unshift('-o', out);
    const env = { ...process.env, XDG_RUNTIME_DIR: runtime };
    if (disp) env.WAYLAND_DISPLAY = disp;
    const t0 = Date.now();
    let c;
    try { c = spawn(GRIM, args, { env, stdio: 'ignore' }); }
    catch (e) { log('screen: grim başlamadı: ' + e.message); return again(t0); }
    child = c;
    c.on('error', (e) => { if (child === c) child = null; if (!failLogged) { failLogged = true; log('screen: grim hatası: ' + e.message); } again(t0); });
    c.on('exit', (code) => {
      if (child !== c) return;
      child = null;
      if (running && code === 0) {
        const grid = sample();
        if (grid) last = { grid, t: Date.now() };
      } else if (running && !failLogged) {
        failLogged = true; log('screen: grim çıkış kodu ' + code);
      }
      again(t0);
    });
  }
  function again(t0) {
    if (!running || timer) return;
    timer = setTimeout(capture, Math.max(0, 1000 / fps - (Date.now() - t0)));
  }

  function cleanup() { try { fs.unlinkSync(file); } catch {} }
  const onExit = () => { if (child) try { child.kill('SIGKILL'); } catch {} cleanup(); };

  return {
    start() {
      if (running || !supported) return;
      running = true; failLogged = false;
      process.on('exit', onExit);
      refreshOutputs().then(() => { if (running && !timer && !child) capture(); });
      outTimer = setInterval(refreshOutputs, OUT_REFRESH);
    },
    stop() {
      if (!running) return;
      running = false;
      clearTimeout(timer); timer = null;
      clearInterval(outTimer); outTimer = null;
      if (child) { const c = child; child = null; try { c.kill('SIGKILL'); } catch {} }
      cleanup();
      process.off('exit', onExit);
      last = null;
    },
    setOutput(name) { wanted = name || null; },
    get() { return running && last ? last : null; },
    outputs() { return names.slice(); },
    get running() { return running; },
  };
}
