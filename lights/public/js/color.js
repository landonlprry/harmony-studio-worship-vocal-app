export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// h 0-360, s 0-1, v 0-1 -> [r,g,b] 0-255
export function hsvToRgb(h, s, v = 1) {
  const f = (n) => {
    const k = (n + h / 60) % 6;
    return Math.round(255 * (v - v * s * Math.max(0, Math.min(k, 4 - k, 1))));
  };
  return [f(5), f(3), f(1)];
}

export function rgbToHsv(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const v = Math.max(r, g, b), c = v - Math.min(r, g, b);
  let h = 0;
  if (c) h = v === r ? ((g - b) / c) % 6 : v === g ? (b - r) / c + 2 : (r - g) / c + 4;
  return { h: (h * 60 + 360) % 360, s: v ? c / v : 0, v };
}

// CIE xy, as used by Hue (sRGB gamma, wide-gamut D65 matrix from the Hue docs).
export function rgbToXy(r, g, b) {
  const lin = (c) => { c /= 255; return c > 0.04045 ? ((c + 0.055) / 1.055) ** 2.4 : c / 12.92; };
  const [R, G, B] = [lin(r), lin(g), lin(b)];
  const X = R * 0.4124 + G * 0.3576 + B * 0.1805;
  const Y = R * 0.2126 + G * 0.7152 + B * 0.0722;
  const Z = R * 0.0193 + G * 0.1192 + B * 0.9505;
  const t = X + Y + Z;
  return t ? { x: +(X / t).toFixed(4), y: +(Y / t).toFixed(4) } : { x: 0.3127, y: 0.329 };
}

export function xyToHsv(x, y) {
  if (!y) return { h: 0, s: 0, v: 1 };
  const X = x / y, Z = (1 - x - y) / y;
  let rgb = [X * 3.2406 - 1.5372 - Z * 0.4986, -X * 0.9689 + 1.8758 + Z * 0.0415, X * 0.0557 - 0.204 + Z * 1.057];
  rgb = rgb.map((c) => Math.max(0, c));
  const m = Math.max(...rgb) || 1;
  rgb = rgb.map((c) => { c /= m; return 255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055); });
  return rgbToHsv(...rgb);
}

// Approximate on-screen colour of a white temperature.
export function kelvinToRgb(k) {
  const t = clamp(k, 1500, 9000) / 100;
  const r = t <= 66 ? 255 : 329.7 * (t - 60) ** -0.1332;
  const g = t <= 66 ? 99.47 * Math.log(t) - 161.12 : 288.12 * (t - 60) ** -0.0755;
  const b = t >= 66 ? 255 : t <= 19 ? 0 : 138.52 * Math.log(t - 10) - 305.04;
  return [r, g, b].map((c) => Math.round(clamp(c, 0, 255)));
}

export function stateRgb(s) {
  return s.mode === 'color' ? hsvToRgb(s.h ?? 0, s.s ?? 0) : kelvinToRgb(s.k ?? 2900);
}
