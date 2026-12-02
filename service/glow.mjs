// Laptop klavye ışığı (RiasGlow) için tek temsilci renk: Real67'nin o anki karesinden hesaplanır.
// Saf işlev: donanıma ya da servise bağlı değil, tek başına sınanabilir.

const DARK = 12;         // bundan sönük tuşlar sayılmaz (en büyük kanal)
const BAND = 0.1;        // orta bant: merkezin her iki yanında WIDTH_U'nun %10'u (toplam %20)
const SAT_RATIO = 0.5;   // ortalamanın doygunluğu tuş ortalamasının bunun altına düşerse bant kullanılır

const hex2 = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
const sat = (r, g, b) => { const mx = Math.max(r, g, b); return mx ? (mx - Math.min(r, g, b)) / mx : 0; };

// colors: tuş sırasına göre {r,g,b} (0-255); keys: layout.js KEYS (i, cx); widthU: WIDTH_U
export function glowColor(colors, keys, widthU) {
  let sr = 0, sg = 0, sb = 0, sw = 0, satSum = 0, peak = 0;
  let br = 0, bg = 0, bb = 0, bw = 0; // orta bant toplamı
  const half = widthU * BAND, mid = widthU / 2;
  for (const k of keys) {
    const c = colors[k.i];
    if (!c) continue;
    const m = Math.max(c.r, c.g, c.b);
    if (m < DARK) continue;
    sr += c.r * m; sg += c.g * m; sb += c.b * m; sw += m;
    satSum += sat(c.r, c.g, c.b) * m;
    if (m > peak) peak = m;
    if (Math.abs(k.cx - mid) <= half) { br += c.r * m; bg += c.g * m; bb += c.b * m; bw += m; }
  }
  if (!sw) return '#000000';
  let r = sr / sw, g = sg / sw, b = sb / sw;
  // Renk kurtarma: gökkuşağı gibi karelerde tonlar birbirini götürüp gri çıkar; o zaman orta bandın rengi
  if (bw && sat(r, g, b) < SAT_RATIO * (satSum / sw)) { r = br / bw; g = bg / bw; b = bb / bw; }
  const mx = Math.max(r, g, b);
  if (mx <= 0) return '#000000';
  const f = peak / mx; // en büyük kanal = en parlak lit tuş: canlı renk, karanlık/aydınlık kare saygısı
  return '#' + hex2(r * f) + hex2(g * f) + hex2(b * f);
}

// Laptop klavyesinin 4 bölgesi için (soldan sağa) 4 renk: Real67'nin her çeyreğindeki tuşların
// parlaklıkla ağırlıklı ortalaması, o çeyreğin en parlak tuşuna ölçeklenir. Böylece Real67'deki
// renk bandı laptopta da soldan sağa akar.
export function glowZones(colors, keys, widthU) {
  const acc = [0, 1, 2, 3].map(() => ({ r: 0, g: 0, b: 0, w: 0, peak: 0 }));
  for (const k of keys) {
    const c = colors[k.i];
    if (!c) continue;
    const m = Math.max(c.r, c.g, c.b);
    if (m < DARK) continue;
    const a = acc[Math.max(0, Math.min(3, Math.floor((k.cx / widthU) * 4)))];
    a.r += c.r * m; a.g += c.g * m; a.b += c.b * m; a.w += m;
    if (m > a.peak) a.peak = m;
  }
  return acc.map((a) => {
    if (!a.w) return '#000000';
    const r = a.r / a.w, g = a.g / a.w, b = a.b / a.w, mx = Math.max(r, g, b);
    if (mx <= 0) return '#000000';
    const f = a.peak / mx;
    return '#' + hex2(r * f) + hex2(g * f) + hex2(b * f);
  });
}

// 16 sütunun rengi (soldan sağa, WIDTH_U birimine göre): RiasGlow bant genişliğine göre
// bunlardan istediği aralığı örnekler. Sütunda lit tuş yoksa siyah.
export function glowCols(colors, keys, widthU, n = 16) {
  const acc = Array.from({ length: n }, () => ({ r: 0, g: 0, b: 0, w: 0, peak: 0 }));
  for (const k of keys) {
    const c = colors[k.i];
    if (!c) continue;
    const m = Math.max(c.r, c.g, c.b);
    if (m < DARK) continue;
    const a = acc[Math.max(0, Math.min(n - 1, Math.floor((k.cx / widthU) * n)))];
    a.r += c.r * m; a.g += c.g * m; a.b += c.b * m; a.w += m;
    if (m > a.peak) a.peak = m;
  }
  return acc.map((a) => {
    if (!a.w) return '#000000';
    const r = a.r / a.w, g = a.g / a.w, b = a.b / a.w, mx = Math.max(r, g, b);
    if (mx <= 0) return '#000000';
    const f = a.peak / mx;
    return '#' + hex2(r * f) + hex2(g * f) + hex2(b * f);
  });
}

// Orta satır (ASDF) boyunca 16 noktada renk: her nokta o satırdaki komşu iki tuşun arasından doğrusal
// aradeğerlenir, üst ve alt satır çeyrek ağırlıkla katılır. Sütun ortalamasının tersine eğik bantları
// karıştırıp çamurlaştırmaz ve parlaklığı ölçeklemez: Real67'de görünen renk ve parlaklık neyse odur.
export function glowRow(colors, keys, widthU, n = 16) {
  const rows = [1, 2, 3].map((r) => keys.filter((k) => k.row === r).sort((a, b) => a.cx - b.cx));
  const at = (row, x) => {
    let j = 0;
    while (j < row.length - 1 && row[j + 1].cx < x) j++;
    const a = row[j], b = row[Math.min(j + 1, row.length - 1)];
    const ca = colors[a.i] || { r: 0, g: 0, b: 0 }, cb = colors[b.i] || { r: 0, g: 0, b: 0 };
    const f = b.cx > a.cx ? Math.max(0, Math.min(1, (x - a.cx) / (b.cx - a.cx))) : 0;
    return { r: ca.r + (cb.r - ca.r) * f, g: ca.g + (cb.g - ca.g) * f, b: ca.b + (cb.b - ca.b) * f };
  };
  const out = [];
  for (let j = 0; j < n; j++) {
    const x = ((j + 0.5) / n) * widthU;
    const [u, m, d] = rows.map((row) => at(row, x));
    out.push('#' + hex2(u.r * 0.25 + m.r * 0.5 + d.r * 0.25) + hex2(u.g * 0.25 + m.g * 0.5 + d.g * 0.25) + hex2(u.b * 0.25 + m.b * 0.5 + d.b * 0.25));
  }
  return out;
}
