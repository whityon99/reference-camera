# StackCam – layered "clone yourself" camera (static, offline)

A pure static web app (HTML/CSS/JS, no build step, no CDN, no server). Host it on GitHub Pages.

## How to use
1. **Take the background photo** (e.g. the tower). It becomes layer `BG`.
2. The camera keeps running with everything taken so far shown as a **ghost overlay** (opacity slider, default 50%).
   Line up the tower with the ghost and shoot your friend's first pose.
3. **Tap the photo in the top bar** to open Edit mode and keep only your friend:
   - **Press & hold** on your friend → the object is cut out automatically (compares with the background photo).
   - **Lasso**: drag around the object. Use `New / + Add / − Subtract` to combine selections.
     Press & hold *inside* a lasso selection to snap it to the object edges.
   - **Auto**: selects everything that differs from the background photo.
   - Then tap **Remove background**. Touch up with **Erase / Restore** brushes. Undo/redo, Reset, pinch-zoom (wheel on desktop).
4. Tap **Done** → back to the camera, overlay is now *tower + friend pose 1*. Shoot pose 2, edit, repeat.
5. **Export** (⤓): download every layer separately as PNG at 100% opacity (transparent where removed,
   same size as the background) + `composite.png`, individually or as one ZIP.

Everything is saved in `localStorage`, so a reload continues where you left off.

## Deploy to GitHub Pages
1. Create a repo and upload all files in this folder (keep the folder structure).
2. Repo **Settings → Pages → Build and deployment → Deploy from a branch → `main` / root** → Save.
3. Open `https://<user>.github.io/<repo>/` on your phone and allow camera access.
   (Camera needs HTTPS – GitHub Pages provides it. Opening `index.html` from disk will not start the camera.)
4. Open it once online; after that it works offline (service worker). "Add to Home screen" installs it as an app.

When you change files later, bump `CACHE` in `sw.js` (e.g. `stackcam-v2`) so phones pick up the new version.

## Notes / limits
- The cut-out runs fully offline with classic image processing (background difference + colour model), not an AI model.
  It works best when the camera stays in the same position as the background photo (that's what the ghost overlay is for).
  For busy backgrounds, draw a rough lasso first, then press & hold inside it, then fix edges with the brushes.
- Photos are stored at max 1600 px (long edge). Browsers allow ~5 MB of localStorage, i.e. roughly 10–15 photos.
  The export sheet shows the current usage; export and delete old photos when it gets full.
- Keyboard (desktop): Space/Enter = shutter, Ctrl+Z / Ctrl+Shift+Z = undo/redo, Enter = Remove background,
  Esc = deselect / leave editor, middle/right-drag or Space+drag = pan, mouse wheel = zoom.

## Files
| File | Purpose |
|---|---|
| `index.html` | UI (camera + editor + export sheet) |
| `style.css` | Styles |
| `js/app.js` | Camera, layers, editor, export |
| `js/seg.js` | Offline cut-out algorithms (press & hold, lasso snap, auto) |
| `js/zip.js` | Tiny ZIP writer for "Download all" |
| `js/store.js` | localStorage persistence |
| `sw.js`, `manifest.webmanifest`, `icons/` | Offline support / installable PWA |
