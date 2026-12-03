/* StackCam – offline object cut-out algorithms (no ML model, no network).
 *
 * Masks are Uint8 arrays (w*h). "bin" arrays hold 0/1, "alpha" arrays hold 0..255.
 *
 * Two strategies are used by autoCut():
 *  1. DIFF  – compares the photo with the background photo (layer 1). Because the camera man
 *             lines up every shot with the ghost overlay, anything that is different (the
 *             friend) stands out. A global shift is estimated first to absorb hand shake.
 *  2. COLOR – when there is no background reference (or diff finds nothing) a small colour
 *             model is built: foreground colours around the press point / inside the lasso and
 *             background colours from the image border / a ring outside the lasso (mini GrabCut).
 */
const Seg = (() => {

  /* ---------------- basic helpers ---------------- */
  function planes(rgba, n) {
    const r = new Uint8ClampedArray(n), g = new Uint8ClampedArray(n), b = new Uint8ClampedArray(n);
    for (let i = 0, j = 0; i < n; i++, j += 4) { r[i] = rgba[j]; g[i] = rgba[j + 1]; b[i] = rgba[j + 2]; }
    return { r, g, b };
  }

  /** separable box blur, edge-clamped */
  function blur(src, w, h, rad) {
    if (rad < 1) return src.slice();
    const tmp = new Uint8ClampedArray(w * h), out = new Uint8ClampedArray(w * h), div = 2 * rad + 1;
    for (let y = 0; y < h; y++) {
      const row = y * w; let s = 0;
      for (let k = -rad; k <= rad; k++) s += src[row + Math.min(w - 1, Math.max(0, k))];
      for (let x = 0; x < w; x++) {
        tmp[row + x] = s / div;
        s += src[row + Math.min(w - 1, x + rad + 1)] - src[row + Math.max(0, x - rad)];
      }
    }
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let k = -rad; k <= rad; k++) s += tmp[Math.min(h - 1, Math.max(0, k)) * w + x];
      for (let y = 0; y < h; y++) {
        out[y * w + x] = s / div;
        s += tmp[Math.min(h - 1, y + rad + 1) * w + x] - tmp[Math.max(0, y - rad) * w + x];
      }
    }
    return out;
  }
  function blurPlanes(p, w, h, r) { return { r: blur(p.r, w, h, r), g: blur(p.g, w, h, r), b: blur(p.b, w, h, r) }; }

  /** square dilation of a 0/1 mask, O(n) */
  function dilate(bin, w, h, r) {
    if (r <= 0) return bin.slice();
    const tmp = new Uint8Array(w * h), out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      const row = y * w; let c = 0;
      for (let k = 0; k <= Math.min(r, w - 1); k++) c += bin[row + k];
      for (let x = 0; x < w; x++) {
        tmp[row + x] = c > 0 ? 1 : 0;
        if (x + r + 1 < w) c += bin[row + x + r + 1];
        if (x - r >= 0) c -= bin[row + x - r];
      }
    }
    for (let x = 0; x < w; x++) {
      let c = 0;
      for (let k = 0; k <= Math.min(r, h - 1); k++) c += tmp[k * w + x];
      for (let y = 0; y < h; y++) {
        out[y * w + x] = c > 0 ? 1 : 0;
        if (y + r + 1 < h) c += tmp[(y + r + 1) * w + x];
        if (y - r >= 0) c -= tmp[(y - r) * w + x];
      }
    }
    return out;
  }
  function not(bin) { const o = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) o[i] = bin[i] ? 0 : 1; return o; }
  function erode(bin, w, h, r) { return r <= 0 ? bin.slice() : not(dilate(not(bin), w, h, r)); }
  function open(bin, w, h, r) { return dilate(erode(bin, w, h, r), w, h, r); }
  function close(bin, w, h, r) { return erode(dilate(bin, w, h, r), w, h, r); }
  function and(a, b) { const o = new Uint8Array(a.length); for (let i = 0; i < a.length; i++) o[i] = a[i] && b[i] ? 1 : 0; return o; }
  function count(bin) { let c = 0; for (let i = 0; i < bin.length; i++) c += bin[i]; return c; }
  function threshold(alpha, t = 128) { const o = new Uint8Array(alpha.length); for (let i = 0; i < alpha.length; i++) o[i] = alpha[i] >= t ? 1 : 0; return o; }

  /** 4-connected flood fill from seed index over pixels where bin==1 */
  function flood(bin, w, h, seed, visited) {
    const out = visited || new Uint8Array(w * h);
    const stack = new Int32Array(w * h); let sp = 0;
    if (!bin[seed] || out[seed]) return out;
    out[seed] = 1; stack[sp++] = seed;
    while (sp) {
      const i = stack[--sp], x = i % w;
      if (x > 0 && bin[i - 1] && !out[i - 1]) { out[i - 1] = 1; stack[sp++] = i - 1; }
      if (x < w - 1 && bin[i + 1] && !out[i + 1]) { out[i + 1] = 1; stack[sp++] = i + 1; }
      if (i >= w && bin[i - w] && !out[i - w]) { out[i - w] = 1; stack[sp++] = i - w; }
      if (i < w * (h - 1) && bin[i + w] && !out[i + w]) { out[i + w] = 1; stack[sp++] = i + w; }
    }
    return out;
  }

  /** connected components: returns {labels:Int32Array, sizes:number[]} (label 0 = none) */
  function label(bin, w, h) {
    const labels = new Int32Array(w * h), sizes = [0];
    const stack = new Int32Array(w * h);
    let L = 0;
    for (let s = 0; s < w * h; s++) {
      if (!bin[s] || labels[s]) continue;
      L++; let size = 0, sp = 0;
      labels[s] = L; stack[sp++] = s;
      while (sp) {
        const i = stack[--sp], x = i % w; size++;
        if (x > 0 && bin[i - 1] && !labels[i - 1]) { labels[i - 1] = L; stack[sp++] = i - 1; }
        if (x < w - 1 && bin[i + 1] && !labels[i + 1]) { labels[i + 1] = L; stack[sp++] = i + 1; }
        if (i >= w && bin[i - w] && !labels[i - w]) { labels[i - w] = L; stack[sp++] = i - w; }
        if (i < w * (h - 1) && bin[i + w] && !labels[i + w]) { labels[i + w] = L; stack[sp++] = i + w; }
      }
      sizes.push(size);
    }
    return { labels, sizes };
  }
  function keepComponents(bin, w, h, minSize) {
    const { labels, sizes } = label(bin, w, h);
    const out = new Uint8Array(w * h);
    for (let i = 0; i < out.length; i++) if (labels[i] && sizes[labels[i]] >= minSize) out[i] = 1;
    return out;
  }

  /** fills enclosed holes (zeros not connected to the border) */
  function fillHoles(bin, w, h) {
    const reach = new Uint8Array(w * h), stack = new Int32Array(w * h); let sp = 0;
    const push = i => { if (!bin[i] && !reach[i]) { reach[i] = 1; stack[sp++] = i; } };
    for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
    for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
    while (sp) {
      const i = stack[--sp], x = i % w;
      if (x > 0) push(i - 1);
      if (x < w - 1) push(i + 1);
      if (i >= w) push(i - w);
      if (i < w * (h - 1)) push(i + w);
    }
    const out = new Uint8Array(w * h);
    for (let i = 0; i < out.length; i++) out[i] = (bin[i] || !reach[i]) ? 1 : 0;
    return out;
  }

  /** nearest pixel (index) with bin==1 within radius r of (x,y), or -1 */
  function nearestOn(bin, w, h, x, y, r) {
    x = Math.round(x); y = Math.round(y);
    if (x >= 0 && y >= 0 && x < w && y < h && bin[y * w + x]) return y * w + x;
    let best = -1, bd = Infinity;
    for (let dy = -r; dy <= r; dy++) {
      const yy = y + dy; if (yy < 0 || yy >= h) continue;
      for (let dx = -r; dx <= r; dx++) {
        const xx = x + dx; if (xx < 0 || xx >= w) continue;
        const d = dx * dx + dy * dy;
        if (d < bd && d <= r * r && bin[yy * w + xx]) { bd = d; best = yy * w + xx; }
      }
    }
    return best;
  }

  /** 0/1 -> soft 0..255 alpha with slightly feathered edge */
  function feather(bin, w, h) {
    const a = new Uint8ClampedArray(w * h);
    for (let i = 0; i < a.length; i++) a[i] = bin[i] ? 255 : 0;
    return blur(blur(a, w, h, 1), w, h, 1);
  }

  function otsu(hist, total) {
    let sum = 0; for (let i = 0; i < 256; i++) sum += i * hist[i];
    let sumB = 0, wB = 0, max = 0, th = 0;
    for (let t = 0; t < 256; t++) {
      wB += hist[t]; if (!wB) continue;
      const wF = total - wB; if (!wF) break;
      sumB += t * hist[t];
      const mB = sumB / wB, mF = (sum - sumB) / wF, v = wB * wF * (mB - mF) * (mB - mF);
      if (v > max) { max = v; th = t; }
    }
    return th;
  }

  /* ---------------- DIFF strategy ---------------- */

  /** estimate global translation (dx,dy) so that ref(x+dx, y+dy) ≈ img(x, y) */
  function estimateShift(a, b, w, h) {
    const f = Math.max(1, Math.ceil(Math.max(w, h) / 240));
    const gw = Math.floor(w / f), gh = Math.floor(h / f);
    const A = new Float32Array(gw * gh), B = new Float32Array(gw * gh);
    for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
      let sa = 0, sb = 0;
      for (let yy = 0; yy < f; yy++) for (let xx = 0; xx < f; xx++) {
        const i = (y * f + yy) * w + x * f + xx; sa += a[i]; sb += b[i];
      }
      A[y * gw + x] = sa; B[y * gw + x] = sb;
    }
    const norm = arr => { let m = 0; for (const v of arr) m += v; m /= arr.length; for (let i = 0; i < arr.length; i++) arr[i] -= m; };
    norm(A); norm(B);
    const R = Math.min(14, Math.floor(Math.min(gw, gh) / 6));
    let best = { dx: 0, dy: 0, e: Infinity };
    for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
      let e = 0, n = 0;
      for (let y = R; y < gh - R; y += 1) {
        const ro = y * gw, rr = (y + dy) * gw + dx;
        for (let x = R; x < gw - R; x += 1) { e += Math.abs(A[ro + x] - B[rr + x]); n++; }
      }
      e /= n || 1;
      // tiny bias towards zero shift so flat images do not drift
      e *= 1 + 0.002 * (dx * dx + dy * dy);
      if (e < best.e) best = { dx, dy, e };
    }
    return { dx: best.dx * f, dy: best.dy * f };
  }

  /** per-pixel colour difference, tolerant to small local misalignment (±2px) */
  function diffMap(T, Rf, w, h, shift) {
    const n = w * h;
    // exposure compensation (auto-exposure often changes between shots)
    let tr = 0, tg = 0, tb = 0, rr = 0, rg = 0, rb = 0;
    for (let i = 0; i < n; i += 7) { tr += T.r[i]; tg += T.g[i]; tb += T.b[i]; rr += Rf.r[i]; rg += Rf.g[i]; rb += Rf.b[i]; }
    const cl = v => Math.min(1.6, Math.max(0.6, v));
    const gr = cl(rr / (tr || 1)), gg = cl(rg / (tg || 1)), gb = cl(rb / (tb || 1));
    const offs = [];
    for (const oy of [-2, 0, 2]) for (const ox of [-2, 0, 2]) offs.push([ox + shift.dx, oy + shift.dy]);
    const D = new Uint8ClampedArray(n);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        const r = T.r[i] * gr, g = T.g[i] * gg, b = T.b[i] * gb;
        let best = 9999;
        for (let k = 0; k < offs.length; k++) {
          const xx = x + offs[k][0], yy = y + offs[k][1];
          if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
          const j = yy * w + xx;
          const d = Math.abs(r - Rf.r[j]) + Math.abs(g - Rf.g[j]) + Math.abs(b - Rf.b[j]);
          if (d < best) best = d;
        }
        D[i] = best === 9999 ? 0 : best * 0.5;
      }
    }
    return D;
  }

  function diffBinary(ctx, roiBin) {
    const { w, h } = ctx;
    if (!ctx._D) {
      const T = ctx.blurred, Rf = blurPlanes(planes(ctx.ref, w * h), w, h, 2);
      const gt = new Uint8ClampedArray(w * h), gr = new Uint8ClampedArray(w * h);
      for (let i = 0; i < w * h; i++) { gt[i] = (T.r[i] + 2 * T.g[i] + T.b[i]) >> 2; gr[i] = (Rf.r[i] + 2 * Rf.g[i] + Rf.b[i]) >> 2; }
      const shift = estimateShift(gt, gr, w, h);
      ctx.shift = shift;
      ctx._D = diffMap(T, Rf, w, h, shift);
    }
    const D = ctx._D;
    const hist = new Float64Array(256); let total = 0;
    for (let i = 0; i < D.length; i++) if (!roiBin || roiBin[i]) { hist[D[i]]++; total++; }
    let t = otsu(hist, total);
    t = Math.min(70, Math.max(24, t));
    // hysteresis: weak differences are kept only when connected to strong ones
    const tw = Math.min(28, Math.max(14, t * 0.45));
    const r = Math.max(1, Math.round(Math.min(w, h) / 600));
    const strong = new Uint8Array(w * h), weak = new Uint8Array(w * h);
    const Ds = blur(D, w, h, 2 * r);   // smoother map for the weak level
    for (let i = 0; i < D.length; i++) {
      if (roiBin && !roiBin[i]) continue;
      if (Ds[i] > tw) weak[i] = 1;
      if (D[i] > t) strong[i] = 1;
    }
    const strongClean = open(strong, w, h, 2 * r);
    const weakClean = open(weak, w, h, r);
    const { labels, sizes } = label(weakClean, w, h);
    const keep = new Uint8Array(sizes.length);
    const near = dilate(strongClean, w, h, 4 * r);
    for (let i = 0; i < labels.length; i++) if (near[i] && labels[i]) keep[labels[i]] = 1;
    const bin = new Uint8Array(w * h);
    for (let i = 0; i < labels.length; i++) bin[i] = (strongClean[i] || (labels[i] && keep[labels[i]])) ? 1 : 0;
    return close(bin, w, h, 6 * r);
  }

  /* ---------------- COLOR strategy ---------------- */
  function sample(P, maskBin, max) {
    let c = count(maskBin); if (!c) return null;
    const step = Math.max(1, Math.floor(c / max));
    const out = []; let k = 0;
    for (let i = 0; i < maskBin.length; i++) if (maskBin[i]) { if (k++ % step === 0) out.push(P.r[i], P.g[i], P.b[i]); }
    return new Float32Array(out);
  }
  function kmeans(s, k, iters = 8) {
    const n = s.length / 3; k = Math.min(k, n);
    const C = new Float32Array(k * 3);
    for (let c = 0; c < k; c++) { const i = Math.floor((c + 0.5) * n / k) * 3; C[c * 3] = s[i]; C[c * 3 + 1] = s[i + 1]; C[c * 3 + 2] = s[i + 2]; }
    const asg = new Int32Array(n);
    for (let it = 0; it < iters; it++) {
      for (let i = 0; i < n; i++) {
        let bd = Infinity, bc = 0;
        for (let c = 0; c < k; c++) {
          const dr = s[i * 3] - C[c * 3], dg = s[i * 3 + 1] - C[c * 3 + 1], db = s[i * 3 + 2] - C[c * 3 + 2];
          const d = dr * dr + dg * dg + db * db; if (d < bd) { bd = d; bc = c; }
        }
        asg[i] = bc;
      }
      const sum = new Float64Array(k * 3), cnt = new Float64Array(k);
      for (let i = 0; i < n; i++) { const c = asg[i]; sum[c * 3] += s[i * 3]; sum[c * 3 + 1] += s[i * 3 + 1]; sum[c * 3 + 2] += s[i * 3 + 2]; cnt[c]++; }
      for (let c = 0; c < k; c++) if (cnt[c]) { C[c * 3] = sum[c * 3] / cnt[c]; C[c * 3 + 1] = sum[c * 3 + 1] / cnt[c]; C[c * 3 + 2] = sum[c * 3 + 2] / cnt[c]; }
    }
    return C;
  }
  function minDist(C, r, g, b) {
    let bd = Infinity;
    for (let c = 0; c < C.length; c += 3) {
      const dr = r - C[c], dg = g - C[c + 1], db = b - C[c + 2];
      const d = dr * dr + dg * dg + db * db; if (d < bd) bd = d;
    }
    return bd;
  }
  function borderBand(w, h, bw) {
    const o = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++)
      if (x < bw || y < bw || x >= w - bw || y >= h - bw) o[y * w + x] = 1;
    return o;
  }

  function colorBinary(ctx, seed, roiBin) {
    const { w, h } = ctx, P = ctx.blurred, md = Math.min(w, h);
    let fgS, bgS, cand;
    if (roiBin) {
      fgS = erode(roiBin, w, h, Math.round(md / 60));
      if (count(fgS) < 50) fgS = roiBin;
      const outer = dilate(roiBin, w, h, Math.round(md / 25)), inner = dilate(roiBin, w, h, Math.round(md / 120));
      bgS = and(outer, not(inner));
      cand = dilate(roiBin, w, h, Math.round(md / 120));
    } else {
      const R = Math.max(10, Math.round(md * 0.06));
      fgS = new Uint8Array(w * h);
      for (let y = Math.max(0, Math.round(seed.y) - R); y < Math.min(h, seed.y + R); y++)
        for (let x = Math.max(0, Math.round(seed.x) - R); x < Math.min(w, seed.x + R); x++)
          if ((x - seed.x) ** 2 + (y - seed.y) ** 2 <= R * R) fgS[y * w + x] = 1;
      bgS = and(borderBand(w, h, Math.max(4, Math.round(md * 0.04))), not(dilate(fgS, w, h, R)));
      cand = null;
    }
    if (count(bgS) < 50) bgS = borderBand(w, h, Math.max(4, Math.round(md * 0.04)));
    const fs = sample(P, fgS, 3000), bs = sample(P, bgS, 4000);
    if (!fs || !bs) return null;
    const FC = kmeans(fs, 5), BC = kmeans(bs, 6);
    const bin = new Uint8Array(w * h);
    for (let i = 0; i < bin.length; i++) {
      if (cand && !cand[i]) continue;
      const r = P.r[i], g = P.g[i], b = P.b[i];
      bin[i] = minDist(FC, r, g, b) < minDist(BC, r, g, b) ? 1 : 0;
    }
    const rr = Math.max(1, Math.round(md / 600));
    return close(open(bin, w, h, 2 * rr), w, h, 4 * rr);
  }

  /* ---------------- public API ---------------- */

  /**
   * opts: { rgba, ref (rgba|null), w, h, seed:{x,y}, roi (alpha selection|null) }
   * returns { alpha:Uint8ClampedArray, method:'diff'|'color' } or null
   */
  function autoCut(opts) {
    const { rgba, ref, w, h, seed } = opts;
    const n = w * h;
    const ctx = { w, h, ref, blurred: blurPlanes(planes(rgba, n), w, h, 2) };
    const roiBin = opts.roi ? dilate(threshold(opts.roi), w, h, Math.round(Math.min(w, h) / 100)) : null;
    const roiArea = roiBin ? count(roiBin) : n;
    const minSize = Math.max(30, roiArea * 0.0015);

    const finish = bin => {
      if (!bin) return null;
      let comp;
      if (roiBin) {
        comp = keepComponents(bin, w, h, Math.max(minSize, roiArea * 0.01));
      } else {
        const s = nearestOn(bin, w, h, seed.x, seed.y, Math.round(Math.min(w, h) / 30));
        if (s < 0) return null;
        comp = flood(bin, w, h, s);
      }
      if (count(comp) < minSize) return null;
      comp = fillHoles(comp, w, h);
      if (roiBin) comp = and(comp, roiBin);
      // reject "everything" results – nothing was really separated
      if (count(comp) > (roiBin ? roiArea * 0.995 : n * 0.9)) return null;
      return comp;
    };

    let res = null, method = null;
    if (ref) { res = finish(diffBinary(ctx, roiBin)); method = 'diff'; }
    if (!res) { res = finish(colorBinary(ctx, seed, roiBin)); method = 'color'; }
    if (!res) return null;
    return { alpha: feather(res, w, h), method };
  }

  /** seedless: everything that differs from the background photo */
  function autoCutAll(opts) {
    const { rgba, ref, w, h } = opts;
    if (!ref) return null;
    const ctx = { w, h, ref, blurred: blurPlanes(planes(rgba, w * h), w, h, 2) };
    let bin = diffBinary(ctx, null);
    bin = keepComponents(bin, w, h, w * h * 0.004);
    if (!count(bin)) return null;
    bin = fillHoles(bin, w, h);
    return { alpha: feather(bin, w, h), method: 'diff' };
  }

  return { autoCut, autoCutAll, dilate, erode, threshold, count, blur, _estimateShift: estimateShift };
})();
if (typeof module !== 'undefined') module.exports = Seg;
