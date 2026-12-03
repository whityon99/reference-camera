/* StackCam – main app (camera mode, editor, export, persistence). No external dependencies. */
(() => {
  'use strict';

  const $ = s => document.querySelector(s);
  const $$ = s => Array.from(document.querySelectorAll(s));
  const MAX_SIDE = 1600;          // stored photo long edge (keeps localStorage usage reasonable)
  const JPEG_Q = 0.88;
  const HOLD_MS = 550;

  const state = {
    layers: [],                   // {id, w, h, canvas, mask:Uint8ClampedArray|null, visible, cutout}
    settings: { opacity: 0.5, overlay: true, facing: 'environment' },
    screen: 'camera',
    stream: null,
  };

  /* =========================================================
   * Utilities
   * ========================================================= */
  function mkCanvas(w, h) {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    c.getContext('2d', { willReadFrequently: true });
    return c;
  }
  const ctx2d = c => c.getContext('2d', { willReadFrequently: true });
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

  function loadImage(src) {
    return new Promise((res, rej) => {
      const im = new Image();
      im.onload = () => res(im);
      im.onerror = rej;
      im.src = src;
    });
  }
  function fitSize(w, h, max) {
    const s = Math.min(1, max / Math.max(w, h));
    return { w: Math.round(w * s), h: Math.round(h * s) };
  }
  function toBlob(canvas, type = 'image/png', q) {
    return new Promise(res => canvas.toBlob(res, type, q));
  }
  function download(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
  }
  let toastTimer;
  function toast(msg, ms = 2600) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), ms);
  }
  function busy(on, text = 'Working…') {
    $('#busyText').textContent = text;
    $('#busy').classList.toggle('hidden', !on);
  }
  const nextFrame = () => new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));
  function stamp() {
    const d = new Date(), p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
  }

  /* =========================================================
   * Layers & persistence
   * ========================================================= */
  function maskToDataURL(mask, w, h) {
    const c = mkCanvas(w, h), x = ctx2d(c), id = x.createImageData(w, h), d = id.data;
    for (let i = 0, j = 0; i < mask.length; i++, j += 4) { d[j] = d[j + 1] = d[j + 2] = mask[i]; d[j + 3] = 255; }
    x.putImageData(id, 0, 0);
    return c.toDataURL('image/png');
  }
  function readMask(img, w, h) {
    const c = mkCanvas(w, h), x = ctx2d(c);
    x.drawImage(img, 0, 0, w, h);
    const d = x.getImageData(0, 0, w, h).data, m = new Uint8ClampedArray(w * h);
    for (let i = 0, j = 0; i < m.length; i++, j += 4) m[i] = d[j];
    return m;
  }

  function persistMeta() {
    Store.saveMeta({
      layers: state.layers.map(l => ({ id: l.id, visible: l.visible })),
      settings: state.settings
    });
  }
  function persistLayerImage(l) {
    const ok = Store.set('img.' + l.id, l.canvas.toDataURL('image/jpeg', JPEG_Q));
    if (!ok) toast('Storage is full – this photo is kept for this session only. Export, then delete older photos.', 5000);
    return ok;
  }
  function persistLayerMask(l) {
    if (!l.mask) { Store.remove('mask.' + l.id); return true; }
    const ok = Store.set('mask.' + l.id, maskToDataURL(l.mask, l.w, l.h));
    if (!ok) toast('Storage is full – the edit could not be saved permanently.', 4000);
    return ok;
  }

  async function loadAll() {
    const meta = Store.meta();
    Object.assign(state.settings, meta.settings || {});
    for (const m of meta.layers) {
      const src = Store.get('img.' + m.id);
      if (!src) continue;
      try {
        const img = await loadImage(src);
        const c = mkCanvas(img.naturalWidth, img.naturalHeight);
        ctx2d(c).drawImage(img, 0, 0);
        let mask = null;
        const ms = Store.get('mask.' + m.id);
        if (ms) mask = readMask(await loadImage(ms), c.width, c.height);
        state.layers.push({ id: m.id, w: c.width, h: c.height, canvas: c, mask, visible: m.visible !== false, cutout: null });
      } catch (e) { console.warn('Could not restore layer', m.id, e); }
    }
  }

  function addLayer(canvas) {
    const l = { id: uid(), w: canvas.width, h: canvas.height, canvas, mask: null, visible: true, cutout: null };
    state.layers.push(l);
    persistLayerImage(l);
    persistMeta();
    return l;
  }
  function deleteLayer(idx) {
    const [l] = state.layers.splice(idx, 1);
    if (!l) return;
    Store.remove('img.' + l.id);
    Store.remove('mask.' + l.id);
    persistMeta();
  }

  function getCutout(l) {
    if (l.cutout) return l.cutout;
    if (!l.mask) { l.cutout = l.canvas; return l.cutout; }
    const c = mkCanvas(l.w, l.h), id = ctx2d(l.canvas).getImageData(0, 0, l.w, l.h), d = id.data, m = l.mask;
    for (let i = 0, j = 3; i < m.length; i++, j += 4) d[j] = m[i];
    ctx2d(c).putImageData(id, 0, 0);
    l.cutout = c;
    return c;
  }
  function baseSize() {
    const b = state.layers[0];
    return b ? { w: b.w, h: b.h } : null;
  }
  /** composite of visible layers [from, to) at background size */
  function composite(to = state.layers.length, opts = {}) {
    const bs = baseSize();
    if (!bs) return null;
    const c = opts.canvas || mkCanvas(bs.w, bs.h);
    if (c.width !== bs.w || c.height !== bs.h) { c.width = bs.w; c.height = bs.h; }
    const x = ctx2d(c);
    x.clearRect(0, 0, bs.w, bs.h);
    for (let i = 0; i < to; i++) {
      const l = state.layers[i];
      if (!l.visible && !opts.includeHidden) continue;
      x.drawImage(getCutout(l), 0, 0, bs.w, bs.h);
    }
    return c;
  }

  /* =========================================================
   * Thumbnail strip
   * ========================================================= */
  function renderStrip(newId) {
    const strip = $('#strip');
    strip.innerHTML = '';
    if (!state.layers.length) {
      strip.innerHTML = '<span class="empty">No photos yet</span>';
      return;
    }
    state.layers.forEach((l, i) => {
      const b = document.createElement('button');
      b.className = 'thumb' + (l.visible ? '' : ' hidden-layer') + (l.id === newId ? ' new' : '');
      b.title = i === 0 ? 'Background photo – tap to edit' : `Photo ${i + 1} – tap to edit / remove background`;
      const th = 54 * (window.devicePixelRatio || 1);
      const c = document.createElement('canvas');
      c.height = th; c.width = Math.round(th * l.w / l.h);
      c.getContext('2d').drawImage(getCutout(l), 0, 0, c.width, c.height);
      b.appendChild(c);
      const badge = document.createElement('span');
      badge.className = 'badge' + (i === 0 ? ' bg' : '');
      badge.textContent = i === 0 ? 'BG' : String(i + 1);
      b.appendChild(badge);
      if (l.mask) {
        const f = document.createElement('span');
        f.className = 'flag'; f.textContent = 'cut';
        b.appendChild(f);
      }
      b.addEventListener('click', () => openEditor(i));
      strip.appendChild(b);
    });
    if (newId) strip.scrollLeft = strip.scrollWidth;
  }

  /* =========================================================
   * Camera mode
   * ========================================================= */
  const video = $('#video');
  const overlay = $('#overlay');

  async function startCamera() {
    stopCamera();
    const msg = $('#camMsg');
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      $('#camMsgText').textContent = 'Camera is not available here. Open the app over HTTPS (e.g. GitHub Pages) or use the import button.';
      msg.classList.remove('hidden');
      $('#shutter').disabled = true;
      return;
    }
    try {
      state.stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: state.settings.facing }, width: { ideal: 1920 }, height: { ideal: 1920 } }
      });
      video.srcObject = state.stream;
      await video.play().catch(() => {});
      msg.classList.add('hidden');
      $('#shutter').disabled = false;
    } catch (e) {
      console.warn(e);
      $('#camMsgText').textContent = 'Could not start the camera (' + (e.name || 'error') + '). Allow camera access and retry, or import a photo.';
      msg.classList.remove('hidden');
      $('#shutter').disabled = true;
    }
    layoutStage();
  }
  function stopCamera() {
    if (state.stream) state.stream.getTracks().forEach(t => t.stop());
    state.stream = null;
    video.srcObject = null;
  }

  /** stage = contain-fit box with the camera's aspect ratio; video + overlay fill it exactly */
  function layoutStage() {
    const vp = $('#viewport').getBoundingClientRect();
    let aw = video.videoWidth, ah = video.videoHeight;
    const bs = baseSize();
    if (!aw || !ah) { if (bs) { aw = bs.w; ah = bs.h; } else { aw = 3; ah = 4; } }
    const s = Math.min(vp.width / aw, vp.height / ah);
    const w = aw * s, h = ah * s;
    const st = $('#stage').style;
    st.width = w + 'px'; st.height = h + 'px';
    st.left = (vp.width - w) / 2 + 'px'; st.top = (vp.height - h) / 2 + 'px';
    updateHint();
  }

  function updateOverlay() {
    const has = state.layers.length > 0;
    if (has) composite(state.layers.length, { canvas: overlay });
    overlay.style.display = has && state.settings.overlay ? 'block' : 'none';
    overlay.style.opacity = state.settings.opacity;
    $('#btnGhost').classList.toggle('off', !state.settings.overlay);
    updateHint();
  }

  function updateHint() {
    const h = $('#hint');
    h.classList.remove('warn');
    const n = state.layers.length;
    const bs = baseSize();
    if (bs && video.videoWidth) {
      const a = video.videoWidth / video.videoHeight, b = bs.w / bs.h;
      if (Math.abs(a - b) / b > 0.03) {
        h.textContent = 'Camera orientation differs from the background photo – rotate the phone to match.';
        h.classList.add('warn');
        return;
      }
    }
    if (!n) h.textContent = 'Step 1: take the background photo';
    else if (n === 1) h.textContent = 'Line up with the ghost image';
    else h.textContent = 'Tap a photo above to remove its background · keep shooting new poses';
  }

  async function capture() {
    if (!video.videoWidth) return;
    const { w, h } = fitSize(video.videoWidth, video.videoHeight, MAX_SIDE);
    const c = mkCanvas(w, h);
    ctx2d(c).drawImage(video, 0, 0, w, h);
    const f = $('#flash');
    f.classList.remove('go'); void f.offsetWidth; f.classList.add('go');
    if (navigator.vibrate) navigator.vibrate(20);
    const l = addLayer(c);
    renderStrip(l.id);
    updateOverlay();
    layoutStage();
  }

  async function importFile(file) {
    if (!file) return;
    try {
      const url = URL.createObjectURL(file);
      const img = await loadImage(url);
      URL.revokeObjectURL(url);
      const { w, h } = fitSize(img.naturalWidth, img.naturalHeight, MAX_SIDE);
      const c = mkCanvas(w, h);
      ctx2d(c).drawImage(img, 0, 0, w, h);
      const l = addLayer(c);
      renderStrip(l.id);
      updateOverlay();
      layoutStage();
      toast(state.layers.length === 1 ? 'Imported as background photo' : 'Photo imported');
    } catch (e) { toast('Could not read that image'); }
  }

  /* =========================================================
   * Editor
   * ========================================================= */
  const edCanvas = $('#edCanvas');
  const ed = {
    open: false, idx: -1, layer: null, w: 0, h: 0,
    orig: null, mask: null, sel: null, selEdges: null,
    viewCanvas: null, viewData: null, selCanvas: null, selData: null, bgCanvas: null,
    tool: 'select', selMode: 'new', brush: 40, showBg: false,
    view: { s: 1, tx: 0, ty: 0 },
    undo: [], redo: [],
    dirty: true, phase: 0,
    pointers: new Map(), gesture: null, cursor: null,
  };
  let checker = null;

  function openEditor(idx) {
    const l = state.layers[idx];
    if (!l) return;
    stopCamera();
    state.screen = 'editor';
    $('#camera').classList.remove('active');
    $('#editor').classList.add('active');

    Object.assign(ed, { open: true, idx, layer: l, w: l.w, h: l.h, undo: [], redo: [], sel: null, selEdges: null, gesture: null });
    ed.orig = ctx2d(l.canvas).getImageData(0, 0, l.w, l.h);
    ed.mask = l.mask ? l.mask.slice() : new Uint8ClampedArray(l.w * l.h).fill(255);
    ed.viewCanvas = mkCanvas(l.w, l.h);
    ed.viewData = ctx2d(ed.viewCanvas).createImageData(l.w, l.h);
    ed.selCanvas = mkCanvas(l.w, l.h);
    ed.selData = ctx2d(ed.selCanvas).createImageData(l.w, l.h);
    ed.showBg = false;
    ed.bgCanvas = null;
    if (idx > 0) {
      const below = composite(idx);
      if (below) { ed.bgCanvas = below; }
    }
    $('#edTitle').textContent = idx === 0 ? 'Background photo' : `Photo ${idx + 1}`;
    $('#edBg').disabled = !ed.bgCanvas;
    $('#btnAuto').disabled = idx === 0;
    refreshEditorButtons();
    sizeEdCanvas();
    rebuildView();
    fitView();
    updateSelBar();
    $('#edHint').textContent = idx === 0
      ? 'Draw around an object, or press & hold on it to select'
      : 'Press & hold on your friend to cut them out · or draw around them · or tap Auto';
    setTimeout(() => { if (ed.open) $('#edHint').textContent = ''; }, 6000);
    ed.dirty = true;
    requestAnimationFrame(edLoop);
  }

  function closeEditor() {
    commitMask(true);
    ed.open = false;
    ed.orig = ed.viewData = ed.selData = null;
    state.screen = 'camera';
    $('#editor').classList.remove('active');
    $('#camera').classList.add('active');
    renderStrip();
    updateOverlay();
    startCamera();
  }

  let saveTimer = null;
  function commitMask(immediate) {
    if (!ed.layer) return;
    clearTimeout(saveTimer);
    const run = () => {
      const l = ed.layer;
      let full = true;
      for (let i = 0; i < ed.mask.length; i++) if (ed.mask[i] !== 255) { full = false; break; }
      l.mask = full ? null : ed.mask.slice();
      l.cutout = null;
      persistLayerMask(l);
    };
    if (immediate) run(); else saveTimer = setTimeout(run, 700);
  }

  function refreshEditorButtons() {
    $('#edUndo').disabled = !ed.undo.length;
    $('#edRedo').disabled = !ed.redo.length;
    $('#edBg').classList.toggle('on', ed.showBg);
    $('#edVisible').classList.toggle('off', !ed.layer.visible);
  }

  /* ---------- undo ---------- */
  function snapshot() { return { mask: ed.mask.slice(), sel: ed.sel ? ed.sel.slice() : null }; }
  function pushUndo() {
    ed.undo.push(snapshot());
    if (ed.undo.length > 20) ed.undo.shift();
    ed.redo = [];
    refreshEditorButtons();
  }
  function restore(s) {
    ed.mask = s.mask;
    setSel(s.sel, true);
    rebuildView();
    commitMask();
  }
  function undo() { if (!ed.undo.length) return; ed.redo.push(snapshot()); restore(ed.undo.pop()); refreshEditorButtons(); }
  function redo() { if (!ed.redo.length) return; ed.undo.push(snapshot()); restore(ed.redo.pop()); refreshEditorButtons(); }

  /* ---------- rendering ---------- */
  function sizeEdCanvas() {
    const r = $('#edViewport').getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
    edCanvas.width = Math.max(1, Math.round(r.width * dpr));
    edCanvas.height = Math.max(1, Math.round(r.height * dpr));
    ed.vw = r.width; ed.vh = r.height;
    ed.dirty = true;
  }
  function fitView() {
    const pad = 12;
    const s = Math.min((ed.vw - pad * 2) / ed.w, (ed.vh - pad * 2) / ed.h);
    ed.view = { s, tx: (ed.vw - ed.w * s) / 2, ty: (ed.vh - ed.h * s) / 2 };
    if (ed.sel) computeEdges();
    ed.dirty = true;
  }

  /** rebuild the displayed layer (removed areas shown faint unless previewing on background) */
  function rebuildView(rect) {
    const w = ed.w, d = ed.viewData.data, o = ed.orig.data, m = ed.mask;
    const ghost = ed.showBg ? 0 : 55;
    const x0 = rect ? Math.max(0, rect.x0) : 0, y0 = rect ? Math.max(0, rect.y0) : 0;
    const x1 = rect ? Math.min(w, rect.x1) : w, y1 = rect ? Math.min(ed.h, rect.y1) : ed.h;
    if (x1 <= x0 || y1 <= y0) return;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const i = y * w + x, j = i * 4;
        d[j] = o[j]; d[j + 1] = o[j + 1]; d[j + 2] = o[j + 2];
        d[j + 3] = m[i] > ghost ? m[i] : ghost;
      }
    }
    ctx2d(ed.viewCanvas).putImageData(ed.viewData, 0, 0, x0, y0, x1 - x0, y1 - y0);
    ed.dirty = true;
  }

  function setSel(sel, noUndo) {
    ed.sel = sel;
    if (sel) {
      let any = false;
      for (let i = 0; i < sel.length; i++) if (sel[i] > 8) { any = true; break; }
      if (!any) ed.sel = null;
    }
    computeEdges();
    updateSelBar();
    ed.dirty = true;
  }

  function computeEdges() {
    const d = ed.selData.data;
    d.fill(0);
    if (!ed.sel) { ed.selEdges = null; ctx2d(ed.selCanvas).putImageData(ed.selData, 0, 0); return; }
    const w = ed.w, h = ed.h, sel = ed.sel;
    for (let i = 0, j = 0; i < sel.length; i++, j += 4) {
      if (sel[i]) { d[j] = 30; d[j + 1] = 160; d[j + 2] = 255; d[j + 3] = sel[i] * 0.33; }
    }
    // outline thickness ≈ 2 screen px
    const t = Math.max(1, Math.min(8, Math.round(1.2 / ed.view.s)));
    const bin = Seg.threshold(sel);
    const inner = Seg.erode(bin, w, h, t);
    const edges = [];
    for (let i = 0; i < bin.length; i++) if (bin[i] && !inner[i]) edges.push(i);
    ed.selEdges = Int32Array.from(edges);
    ed.edgeT = t;
    paintAnts();
  }
  function paintAnts() {
    if (!ed.selEdges) return;
    const d = ed.selData.data, w = ed.w, e = ed.selEdges, k = 4 * ed.edgeT;
    for (let n = 0; n < e.length; n++) {
      const i = e[n], x = i % w, y = (i / w) | 0;
      const on = (Math.floor((x + y) / k) + ed.phase) & 1;
      const j = i * 4, v = on ? 255 : 20;
      d[j] = v; d[j + 1] = v; d[j + 2] = v; d[j + 3] = 255;
    }
    ctx2d(ed.selCanvas).putImageData(ed.selData, 0, 0);
    ed.dirty = true;
  }

  let lastAnts = 0;
  function edLoop(ts) {
    if (!ed.open) return;
    if (ed.selEdges && ts - lastAnts > 160) { lastAnts = ts; ed.phase ^= 1; paintAnts(); }
    if (ed.dirty) { draw(); ed.dirty = false; }
    requestAnimationFrame(edLoop);
  }

  function draw() {
    const c = edCanvas.getContext('2d'), dpr = window.devicePixelRatio || 1, v = ed.view;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.fillStyle = '#0b0b0b';
    c.fillRect(0, 0, edCanvas.width, edCanvas.height);

    // checkerboard behind image (screen space)
    if (!checker) {
      const p = document.createElement('canvas'); p.width = p.height = 16;
      const pc = p.getContext('2d');
      pc.fillStyle = '#3a3a3a'; pc.fillRect(0, 0, 16, 16);
      pc.fillStyle = '#262626'; pc.fillRect(0, 0, 8, 8); pc.fillRect(8, 8, 8, 8);
      checker = c.createPattern(p, 'repeat');
    }
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.fillStyle = checker;
    c.fillRect(v.tx, v.ty, ed.w * v.s, ed.h * v.s);

    c.setTransform(dpr * v.s, 0, 0, dpr * v.s, dpr * v.tx, dpr * v.ty);
    c.imageSmoothingEnabled = v.s < 2;
    if (ed.showBg && ed.bgCanvas) c.drawImage(ed.bgCanvas, 0, 0, ed.w, ed.h);
    c.drawImage(ed.viewCanvas, 0, 0);
    if (ed.sel) c.drawImage(ed.selCanvas, 0, 0);

    // in-progress lasso
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    const g = ed.gesture;
    if (g && g.type === 'lasso' && g.pts.length > 1) {
      c.beginPath();
      g.pts.forEach((p, i) => {
        const sx = p.x * v.s + v.tx, sy = p.y * v.s + v.ty;
        i ? c.lineTo(sx, sy) : c.moveTo(sx, sy);
      });
      c.lineWidth = 3; c.strokeStyle = 'rgba(0,0,0,.6)'; c.setLineDash([]); c.stroke();
      c.lineWidth = 1.5; c.strokeStyle = ed.selMode === 'sub' ? '#ff6b6b' : '#fff'; c.setLineDash([6, 4]); c.stroke();
      c.setLineDash([]);
    }
    // brush cursor
    if (ed.cursor && (ed.tool === 'erase' || ed.tool === 'restore')) {
      c.beginPath();
      c.arc(ed.cursor.x, ed.cursor.y, ed.brush / 2, 0, Math.PI * 2);
      c.lineWidth = 2; c.strokeStyle = 'rgba(0,0,0,.6)'; c.stroke();
      c.lineWidth = 1; c.strokeStyle = ed.tool === 'erase' ? '#ff6b6b' : '#7dff8a'; c.stroke();
    }
  }

  /* ---------- selection helpers ---------- */
  function combineSel(add) {
    const cur = ed.sel, mode = ed.selMode;
    if (mode === 'new' || (!cur && mode === 'add')) return add;
    if (!cur) return null;              // subtract from nothing
    const out = new Uint8ClampedArray(cur.length);
    if (mode === 'add') for (let i = 0; i < out.length; i++) out[i] = Math.max(cur[i], add[i]);
    else for (let i = 0; i < out.length; i++) out[i] = cur[i] * (255 - add[i]) / 255;
    return out;
  }
  function polygonAlpha(pts) {
    const c = mkCanvas(ed.w, ed.h), x = ctx2d(c);
    x.fillStyle = '#fff';
    x.beginPath();
    pts.forEach((p, i) => i ? x.lineTo(p.x, p.y) : x.moveTo(p.x, p.y));
    x.closePath();
    x.fill();
    const d = x.getImageData(0, 0, ed.w, ed.h).data, a = new Uint8ClampedArray(ed.w * ed.h);
    for (let i = 0, j = 3; i < a.length; i++, j += 4) a[i] = d[j];
    return a;
  }
  function applyLasso(pts) {
    if (pts.length < 3) return;
    let area = 0;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length];
      area += a.x * b.y - b.x * a.y;
    }
    if (Math.abs(area) / 2 < 25) return;
    pushUndo();
    setSel(combineSel(polygonAlpha(pts)));
    if (ed.sel) $('#edHint').textContent = 'Tip: press & hold inside the selection to snap it to the object';
  }

  function refImageData() {
    if (ed.idx === 0) return null;
    const base = state.layers[0];
    const c = mkCanvas(ed.w, ed.h);
    ctx2d(c).drawImage(base.canvas, 0, 0, ed.w, ed.h);
    return ctx2d(c).getImageData(0, 0, ed.w, ed.h).data;
  }

  async function holdCut(pt) {
    if (navigator.vibrate) navigator.vibrate(30);
    busy(true, 'Cutting out object…');
    await nextFrame();
    try {
      const inSel = ed.sel && ed.sel[Math.round(pt.y) * ed.w + Math.round(pt.x)] >= 128;
      const res = Seg.autoCut({
        rgba: ed.orig.data, ref: refImageData(), w: ed.w, h: ed.h,
        seed: pt, roi: inSel ? ed.sel : null
      });
      if (!res) { toast('Could not find an object there – try drawing around it'); return; }
      pushUndo();
      if (inSel) setSel(res.alpha);
      else setSel(combineSel(res.alpha));
      toast(res.method === 'diff'
        ? 'Object selected (compared with the background photo)'
        : 'Object selected – refine with the lasso or brushes if needed');
    } finally { busy(false); }
  }

  async function autoAll() {
    if (ed.idx === 0) { toast('Auto works on photos taken after the background photo'); return; }
    busy(true, 'Finding everything new…');
    await nextFrame();
    try {
      const res = Seg.autoCutAll({ rgba: ed.orig.data, ref: refImageData(), w: ed.w, h: ed.h });
      if (!res) { toast('Nothing different from the background photo was found'); return; }
      pushUndo();
      setSel(combineSel(res.alpha));
      toast('Selected – tap “Remove background” to keep it');
    } finally { busy(false); }
  }

  function updateSelBar() { $('#selBar').classList.toggle('hidden', !ed.sel); }

  function keepSelection() {          // "Remove background": keep only the selected object
    if (!ed.sel) return;
    pushUndo();
    const m = ed.mask, s = ed.sel;
    for (let i = 0; i < m.length; i++) if (s[i] < m[i]) m[i] = s[i];
    setSel(null);
    rebuildView();
    commitMask();
    toast('Background removed');
  }
  function eraseSelection() {
    if (!ed.sel) return;
    pushUndo();
    const m = ed.mask, s = ed.sel;
    for (let i = 0; i < m.length; i++) m[i] = m[i] * (255 - s[i]) / 255;
    setSel(null);
    rebuildView();
    commitMask();
  }
  function invertSelection() {
    if (!ed.sel) return;
    pushUndo();
    const s = ed.sel, o = new Uint8ClampedArray(s.length);
    for (let i = 0; i < s.length; i++) o[i] = 255 - s[i];
    setSel(o);
  }

  /* ---------- brushes ---------- */
  function paintStamp(cx, cy, r, restoreMode, rect) {
    const w = ed.w, h = ed.h, m = ed.mask, soft = Math.max(1, r * 0.25);
    const x0 = Math.max(0, Math.floor(cx - r)), x1 = Math.min(w - 1, Math.ceil(cx + r));
    const y0 = Math.max(0, Math.floor(cy - r)), y1 = Math.min(h - 1, Math.ceil(cy + r));
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const d = Math.hypot(x - cx, y - cy);
      if (d > r) continue;
      const a = d < r - soft ? 1 : (r - d) / soft;
      const i = y * w + x;
      if (restoreMode) m[i] = m[i] + (255 - m[i]) * a;
      else m[i] = m[i] * (1 - a);
    }
    rect.x0 = Math.min(rect.x0, x0); rect.y0 = Math.min(rect.y0, y0);
    rect.x1 = Math.max(rect.x1, x1 + 1); rect.y1 = Math.max(rect.y1, y1 + 1);
  }
  function paintLine(a, b) {
    const r = ed.brush / 2 / ed.view.s;
    const dist = Math.hypot(b.x - a.x, b.y - a.y), step = Math.max(1, r / 4);
    const n = Math.max(1, Math.ceil(dist / step));
    const rect = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
    for (let k = 1; k <= n; k++) {
      const t = k / n;
      paintStamp(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, r, ed.tool === 'restore', rect);
    }
    rebuildView(rect);
  }

  /* ---------- pointer input ---------- */
  function toImg(e) {
    const r = edCanvas.getBoundingClientRect();
    const sx = e.clientX - r.left, sy = e.clientY - r.top;
    return { sx, sy, x: (sx - ed.view.tx) / ed.view.s, y: (sy - ed.view.ty) / ed.view.s };
  }
  function clampPt(p) { return { x: Math.max(0, Math.min(ed.w - 1, p.x)), y: Math.max(0, Math.min(ed.h - 1, p.y)) }; }
  function showRing(e, on) {
    const ring = $('#holdRing');
    ring.classList.remove('go');
    if (on) {
      const r = $('#edViewport').getBoundingClientRect();
      ring.style.left = (e.clientX - r.left) + 'px';
      ring.style.top = (e.clientY - r.top) + 'px';
      void ring.offsetWidth;
      ring.classList.add('go');
    }
  }
  function cancelGesture() {
    const g = ed.gesture;
    if (!g) return;
    clearTimeout(g.timer);
    showRing(null, false);
    if (g.type === 'brush' && g.painted) {           // revert partial stroke
      const s = ed.undo.pop();
      if (s) { ed.mask = s.mask; rebuildView(); }
      refreshEditorButtons();
    }
    ed.gesture = null;
    ed.dirty = true;
  }

  function onDown(e) {
    if (!ed.open) return;
    edCanvas.setPointerCapture(e.pointerId);
    const p = toImg(e);
    ed.pointers.set(e.pointerId, p);

    // two fingers -> pinch / pan
    if (ed.pointers.size === 2) {
      cancelGesture();
      const [a, b] = [...ed.pointers.values()];
      ed.gesture = {
        type: 'pinch', d0: Math.hypot(a.sx - b.sx, a.sy - b.sy) || 1,
        m0: { x: (a.sx + b.sx) / 2, y: (a.sy + b.sy) / 2 }, v0: { ...ed.view }
      };
      return;
    }
    if (ed.pointers.size > 2) return;

    // mouse middle/right button or space -> pan
    if (e.pointerType === 'mouse' && (e.button === 1 || e.button === 2 || spaceDown)) {
      ed.gesture = { type: 'pan', s0: { x: p.sx, y: p.sy }, v0: { ...ed.view } };
      return;
    }

    if (ed.tool === 'select') {
      const g = { type: 'press', start: p, pts: [clampPt(p)] };
      g.timer = setTimeout(() => {
        if (ed.gesture !== g) return;
        showRing(null, false);
        ed.gesture = { type: 'done' };
        const pt = clampPt(p);
        if (p.x >= 0 && p.y >= 0 && p.x < ed.w && p.y < ed.h) holdCut(pt);
      }, HOLD_MS);
      ed.gesture = g;
      showRing(e, true);
    } else {
      pushUndo();
      ed.gesture = { type: 'brush', last: p, painted: true };
      paintLine(p, p);
    }
  }

  function onMove(e) {
    if (!ed.open) return;
    const p = toImg(e);
    ed.cursor = { x: p.sx, y: p.sy };
    if (!ed.pointers.has(e.pointerId)) { ed.dirty = true; return; }
    ed.pointers.set(e.pointerId, p);
    const g = ed.gesture;
    if (!g) { ed.dirty = true; return; }

    if (g.type === 'pinch' && ed.pointers.size >= 2) {
      const [a, b] = [...ed.pointers.values()];
      const d = Math.hypot(a.sx - b.sx, a.sy - b.sy) || 1;
      const m = { x: (a.sx + b.sx) / 2, y: (a.sy + b.sy) / 2 };
      zoomTo(g.v0.s * d / g.d0, g.m0, m, g.v0);
    } else if (g.type === 'pan') {
      ed.view.tx = g.v0.tx + p.sx - g.s0.x;
      ed.view.ty = g.v0.ty + p.sy - g.s0.y;
    } else if (g.type === 'press') {
      if (Math.hypot(p.sx - g.start.sx, p.sy - g.start.sy) > 10) {
        clearTimeout(g.timer);
        showRing(null, false);
        g.type = 'lasso';
      }
    }
    if (g.type === 'lasso') {
      const last = g.pts[g.pts.length - 1], q = clampPt(p);
      if (Math.hypot((q.x - last.x) * ed.view.s, (q.y - last.y) * ed.view.s) > 2) g.pts.push(q);
    } else if (g.type === 'brush') {
      paintLine(g.last, p);
      g.last = p;
    }
    ed.dirty = true;
  }

  function onUp(e) {
    if (!ed.pointers.has(e.pointerId)) return;
    ed.pointers.delete(e.pointerId);
    const g = ed.gesture;
    if (!g) return;
    if (g.type === 'pinch') {
      if (ed.pointers.size === 0) { ed.gesture = null; if (ed.sel) computeEdges(); }
      return;
    }
    if (ed.pointers.size) return;
    clearTimeout(g.timer);
    showRing(null, false);
    if (g.type === 'lasso') applyLasso(g.pts);
    else if (g.type === 'brush') commitMask();
    else if (g.type === 'pan' && ed.sel) computeEdges();
    ed.gesture = null;
    ed.dirty = true;
  }

  function zoomTo(s, anchorFrom, anchorTo, v0) {
    const fit = Math.min(ed.vw / ed.w, ed.vh / ed.h);
    s = Math.max(fit * 0.5, Math.min(fit * 16, s));
    const ix = (anchorFrom.x - v0.tx) / v0.s, iy = (anchorFrom.y - v0.ty) / v0.s;
    ed.view = { s, tx: anchorTo.x - ix * s, ty: anchorTo.y - iy * s };
    ed.dirty = true;
  }

  let spaceDown = false;
  let wheelTimer;
  function onWheel(e) {
    if (!ed.open) return;
    e.preventDefault();
    const p = toImg(e);
    const f = Math.exp(-e.deltaY * 0.0015);
    zoomTo(ed.view.s * f, { x: p.sx, y: p.sy }, { x: p.sx, y: p.sy }, { ...ed.view });
    clearTimeout(wheelTimer);
    wheelTimer = setTimeout(() => { if (ed.sel) computeEdges(); }, 200);
  }

  /* =========================================================
   * Export
   * ========================================================= */
  function layerFileName(i) { return `layer-${String(i + 1).padStart(2, '0')}${i === 0 ? '-background' : ''}.png`; }
  async function layerBlob(i) {
    const bs = baseSize(), l = state.layers[i];
    const c = mkCanvas(bs.w, bs.h);
    ctx2d(c).drawImage(getCutout(l), 0, 0, bs.w, bs.h);   // 100% opacity
    return toBlob(c, 'image/png');
  }
  async function compositeBlob() { return toBlob(composite(), 'image/png'); }

  function openExport() {
    if (!state.layers.length) { toast('Take a photo first'); return; }
    const list = $('#exportList');
    list.innerHTML = '';
    const addItem = (name, srcCanvas, getBlob) => {
      const row = document.createElement('div');
      row.className = 'export-item';
      const th = document.createElement('div');
      th.className = 'ex-thumb';
      const c = document.createElement('canvas');
      c.height = 96; c.width = Math.round(96 * srcCanvas.width / srcCanvas.height);
      c.getContext('2d').drawImage(srcCanvas, 0, 0, c.width, c.height);
      th.appendChild(c);
      const nm = document.createElement('span');
      nm.className = 'ex-name'; nm.textContent = name;
      const btn = document.createElement('button');
      btn.className = 'pill'; btn.textContent = 'Download';
      btn.addEventListener('click', async () => download(await getBlob(), name));
      row.append(th, nm, btn);
      list.appendChild(row);
    };
    addItem('composite.png', composite(), compositeBlob);
    state.layers.forEach((l, i) => addItem(layerFileName(i) + (l.visible ? '' : ' (hidden)'), getCutout(l), () => layerBlob(i)));
    const used = Store.usage() / 1048576;
    $('#storageInfo').textContent = `Saved in this browser: ${used.toFixed(1)} MB (browsers usually allow about 5 MB).`;
    $('#exportSheet').classList.remove('hidden');
  }

  async function exportZip() {
    busy(true, 'Preparing ZIP…');
    try {
      const files = [];
      for (let i = 0; i < state.layers.length; i++) files.push({ name: layerFileName(i), blob: await layerBlob(i) });
      files.push({ name: 'composite.png', blob: await compositeBlob() });
      download(await Zip.build(files), `stackcam-${stamp()}.zip`);
    } catch (e) {
      console.error(e);
      toast('Export failed');
    } finally { busy(false); }
  }

  /* =========================================================
   * Wiring
   * ========================================================= */
  function bind() {
    // camera
    $('#shutter').addEventListener('click', capture);
    $('#btnFlip').addEventListener('click', () => {
      state.settings.facing = state.settings.facing === 'environment' ? 'user' : 'environment';
      persistMeta();
      startCamera();
    });
    $('#camRetry').addEventListener('click', startCamera);
    $('#fileInput').addEventListener('change', e => { importFile(e.target.files[0]); e.target.value = ''; });
    const op = $('#opacity');
    op.value = Math.round(state.settings.opacity * 100);
    $('#opacityVal').textContent = op.value + '%';
    op.addEventListener('input', () => {
      state.settings.opacity = op.value / 100;
      $('#opacityVal').textContent = op.value + '%';
      overlay.style.opacity = state.settings.opacity;
    });
    op.addEventListener('change', persistMeta);
    $('#btnGhost').addEventListener('click', () => {
      state.settings.overlay = !state.settings.overlay;
      persistMeta();
      updateOverlay();
    });
    $('#btnClear').addEventListener('click', () => {
      if (!state.layers.length) return;
      if (!confirm('Delete all photos? Export first if you want to keep them.')) return;
      state.layers = [];
      Store.clearAll();
      persistMeta();
      renderStrip();
      updateOverlay();
      layoutStage();
    });
    video.addEventListener('loadedmetadata', layoutStage);
    video.addEventListener('resize', layoutStage);

    // export
    $('#btnExport').addEventListener('click', openExport);
    $('#exClose').addEventListener('click', () => $('#exportSheet').classList.add('hidden'));
    $('#exportSheet').addEventListener('click', e => { if (e.target.id === 'exportSheet') e.target.classList.add('hidden'); });
    $('#exZip').addEventListener('click', exportZip);
    $('#exComposite').addEventListener('click', async () => download(await compositeBlob(), `stackcam-${stamp()}-composite.png`));

    // editor top bar
    $('#edDone').addEventListener('click', closeEditor);
    $('#edUndo').addEventListener('click', undo);
    $('#edRedo').addEventListener('click', redo);
    $('#edBg').addEventListener('click', () => {
      ed.showBg = !ed.showBg;
      rebuildView();
      refreshEditorButtons();
    });
    $('#edVisible').addEventListener('click', () => {
      ed.layer.visible = !ed.layer.visible;
      persistMeta();
      refreshEditorButtons();
      toast(ed.layer.visible ? 'Layer visible in composite' : 'Layer hidden from composite');
    });
    $('#edDelete').addEventListener('click', () => {
      if (!confirm(ed.idx === 0 ? 'Delete the background photo? The next photo becomes the background.' : 'Delete this photo?')) return;
      clearTimeout(saveTimer);
      deleteLayer(ed.idx);
      ed.layer = null;
      ed.open = false;
      state.screen = 'camera';
      $('#editor').classList.remove('active');
      $('#camera').classList.add('active');
      renderStrip();
      updateOverlay();
      startCamera();
    });

    // tools
    $$('.tool[data-tool]').forEach(b => b.addEventListener('click', () => {
      $$('.tool[data-tool]').forEach(x => x.classList.toggle('active', x === b));
      ed.tool = b.dataset.tool;
      $('#selOpts').classList.toggle('hidden', ed.tool !== 'select');
      $('#brushOpts').classList.toggle('hidden', ed.tool === 'select');
      ed.dirty = true;
    }));
    $$('#selOpts button').forEach(b => b.addEventListener('click', () => {
      $$('#selOpts button').forEach(x => x.classList.toggle('active', x === b));
      ed.selMode = b.dataset.mode;
    }));
    $('#brushSize').addEventListener('input', e => { ed.brush = +e.target.value; ed.dirty = true; });
    $('#btnAuto').addEventListener('click', autoAll);
    $('#btnReset').addEventListener('click', () => {
      pushUndo();
      ed.mask.fill(255);
      setSel(null);
      rebuildView();
      commitMask();
      toast('Original photo restored (Undo to go back)');
    });
    $('#btnFit').addEventListener('click', fitView);
    $('#actKeep').addEventListener('click', keepSelection);
    $('#actDelete').addEventListener('click', eraseSelection);
    $('#actInvert').addEventListener('click', invertSelection);
    $('#actDeselect').addEventListener('click', () => { pushUndo(); setSel(null); });

    // canvas input
    edCanvas.addEventListener('pointerdown', onDown);
    edCanvas.addEventListener('pointermove', onMove);
    edCanvas.addEventListener('pointerup', onUp);
    edCanvas.addEventListener('pointercancel', e => { onUp(e); cancelGesture(); });
    edCanvas.addEventListener('pointerleave', () => { ed.cursor = null; ed.dirty = true; });
    edCanvas.addEventListener('wheel', onWheel, { passive: false });
    edCanvas.addEventListener('contextmenu', e => e.preventDefault());

    // keyboard (desktop)
    window.addEventListener('keydown', e => {
      if (e.code === 'Space') spaceDown = true;
      if (state.screen === 'camera' && (e.code === 'Space' || e.code === 'Enter') && !e.repeat && document.activeElement.tagName !== 'INPUT') { e.preventDefault(); capture(); }
      if (state.screen === 'editor') {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); }
        if (e.key === 'Escape') { if (ed.sel) { pushUndo(); setSel(null); } else closeEditor(); }
        if (e.key === 'Enter' && ed.sel) keepSelection();
      }
    });
    window.addEventListener('keyup', e => { if (e.code === 'Space') spaceDown = false; });

    window.addEventListener('resize', () => {
      if (state.screen === 'camera') layoutStage();
      else { sizeEdCanvas(); fitView(); }
    });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) { stopCamera(); if (ed.open) commitMask(true); }
      else if (state.screen === 'camera') startCamera();
    });
    window.addEventListener('pagehide', () => { if (ed.open) commitMask(true); });
  }

  async function init() {
    busy(true, 'Loading saved photos…');
    try { await loadAll(); } finally { busy(false); }
    bind();
    renderStrip();
    updateOverlay();
    layoutStage();
    startCamera();
    if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
      navigator.serviceWorker.register('./sw.js').catch(e => console.warn('SW failed', e));
    }
  }
  init();
})();
