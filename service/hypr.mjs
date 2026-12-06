// Hyprland odak izleyici: aktif pencere olayları + pencere listesi.
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';

export function createHypr({ log = () => {}, onActive = (win) => {} } = {}) {
  const runtime = process.env.XDG_RUNTIME_DIR;
  const root = runtime ? path.join(runtime, 'hypr') : null;
  const inert = process.platform !== 'linux' || !root;

  let running = false;
  let sock = null;
  let timer = null;
  let backoff = 1000;
  let current = null; // { class, title } | null
  let warned = false;
  let connected = false;
  let gen = 0; // eski bağlantı olaylarını ayıklamak için

  const warnOnce = (m) => { if (!warned) { warned = true; log(m); } };

  // İmza keşfi: önce env, yoksa en yeni .socket2.sock içeren dizin
  function findSig() {
    if (!root) return null;
    const env = process.env.HYPRLAND_INSTANCE_SIGNATURE;
    try {
      if (env && fs.existsSync(path.join(root, env, '.socket2.sock'))) return env;
    } catch {}
    try {
      let best = null, bt = -1;
      for (const d of fs.readdirSync(root)) {
        const p = path.join(root, d, '.socket2.sock');
        try {
          const t = fs.statSync(p).mtimeMs;
          if (t > bt) { bt = t; best = d; }
        } catch {}
      }
      return best;
    } catch { return null; }
  }

  function request(cmd, sig) {
    return new Promise((resolve, reject) => {
      sig = sig || findSig();
      if (!sig) return reject(new Error('Hyprland yok'));
      const s = net.createConnection(path.join(root, sig, '.socket.sock'));
      const chunks = [];
      const t = setTimeout(() => { s.destroy(); reject(new Error('zaman aşımı')); }, 3000);
      t.unref();
      s.on('connect', () => s.write(cmd));
      s.on('data', (d) => chunks.push(d));
      s.on('error', (e) => { clearTimeout(t); reject(e); });
      s.on('close', () => {
        clearTimeout(t);
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch (e) { reject(e); }
      });
    });
  }

  function setActive(win) {
    const cls = win && win.class ? win.class : null;
    const next = cls ? { class: cls, title: win.title || '' } : null;
    const changed = (current && current.class) !== (next && next.class);
    current = next;
    if (changed) {
      try { onActive(current); } catch (e) { log('onActive hata: ' + e.message); }
    }
  }

  async function syncActive(sig) {
    try {
      const w = await request('j/activewindow', sig);
      setActive(w && w.class ? { class: w.class, title: w.title } : null);
    } catch {}
  }

  function handleLine(line) {
    const i = line.indexOf('>>');
    if (i < 0) return;
    const ev = line.slice(0, i), data = line.slice(i + 2);
    if (ev === 'activewindow') {
      const c = data.indexOf(',');
      const cls = c < 0 ? data : data.slice(0, c);
      const title = c < 0 ? '' : data.slice(c + 1);
      setActive(cls ? { class: cls, title } : null);
    } else if (ev === 'activewindowv2' || ev === 'closewindow') {
      // boş adres = odakta pencere yok; kapanışta gerçek durumu sorgula
      if (ev === 'activewindowv2' && !data) setActive(null);
      else if (ev === 'closewindow') syncActive();
    }
  }

  function schedule() {
    if (!running || timer) return;
    timer = setTimeout(() => { timer = null; connect(); }, backoff);
    timer.unref();
    backoff = Math.min(backoff * 2, 5000);
  }

  function connect() {
    if (!running) return;
    const sig = findSig();
    if (!sig) { warnOnce('Hyprland bulunamadı (hypr izleyici beklemede)'); return schedule(); }
    const my = ++gen;
    const s = net.createConnection(path.join(root, sig, '.socket2.sock'));
    sock = s;
    let buf = '';
    s.setEncoding('utf8');
    s.on('connect', () => {
      if (my !== gen) return;
      connected = true; backoff = 1000; warned = false;
      log('Hyprland bağlandı');
      syncActive(sig);
    });
    s.on('data', (d) => {
      if (my !== gen) return;
      buf += d;
      let n;
      while ((n = buf.indexOf('\n')) >= 0) {
        const l = buf.slice(0, n); buf = buf.slice(n + 1);
        if (l) handleLine(l);
      }
    });
    s.on('error', () => {});
    s.on('close', () => {
      if (my !== gen) return;
      const was = connected;
      connected = false; sock = null;
      if (was) log('Hyprland bağlantısı koptu');
      setActive(null);
      schedule();
    });
  }

  return {
    start() {
      if (running) return;
      if (inert) { warnOnce('Hyprland desteklenmiyor, hypr izleyici pasif'); return; }
      running = true; backoff = 1000;
      connect();
    },
    stop() {
      running = false; gen++;
      if (timer) { clearTimeout(timer); timer = null; }
      if (sock) { sock.destroy(); sock = null; }
      connected = false;
    },
    active() { return current; },
    async clients() {
      if (inert) return [];
      try {
        const list = await request('j/clients');
        const map = new Map();
        for (const c of list) {
          if (!c.class || map.has(c.class)) continue;
          map.set(c.class, { class: c.class, title: c.title || '', initialClass: c.initialClass || '' });
        }
        return [...map.values()].sort((a, b) => a.class.localeCompare(b.class));
      } catch { return []; }
    },
    get connected() { return connected; },
  };
}
