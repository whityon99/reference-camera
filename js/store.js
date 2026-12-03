/* StackCam – localStorage persistence.
 * Each layer is stored under its own key so saving one photo never rewrites the others.
 *   stackcam.v1.meta        -> { layers:[{id, visible}], settings:{...} }
 *   stackcam.v1.img.<id>    -> JPEG data URL (original photo)
 *   stackcam.v1.mask.<id>   -> PNG data URL (grayscale mask, white = keep)  [optional]
 */
const Store = (() => {
  const P = 'stackcam.v1.';

  function meta() {
    try {
      const m = JSON.parse(localStorage.getItem(P + 'meta'));
      if (m && Array.isArray(m.layers)) return m;
    } catch (e) { /* ignore */ }
    return { layers: [], settings: {} };
  }
  function saveMeta(m) {
    try { localStorage.setItem(P + 'meta', JSON.stringify(m)); return true; }
    catch (e) { return false; }
  }
  /** returns true on success, false when storage is full */
  function set(key, value) {
    try { localStorage.setItem(P + key, value); return true; }
    catch (e) { return false; }
  }
  function get(key) { return localStorage.getItem(P + key); }
  function remove(key) { localStorage.removeItem(P + key); }
  function clearAll() {
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(P)) keys.push(k);
    }
    keys.forEach(k => localStorage.removeItem(k));
  }
  /** approx bytes used by this app (localStorage stores UTF-16) */
  function usage() {
    let n = 0;
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(P)) n += (k.length + (localStorage.getItem(k) || '').length) * 2;
    }
    return n;
  }
  return { meta, saveMeta, set, get, remove, clearAll, usage };
})();
