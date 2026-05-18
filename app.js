/**
 * app.js — SG Reader UI Controller
 * Handles file loading, bitmap tree, image grid, lightbox, and export.
 */

'use strict';

/* ═══════════════════════════════════════════
   STATE
═══════════════════════════════════════════ */
const state = {
  sgFiles:       [],          // Array of { name, sgFile }
  activeSgIdx:   -1,          // which SG file is selected
  activeBitmap:  -1,          // which bitmap group is displayed
  fileMap555:    new Map(),   // key=lowercase-name → ArrayBuffer
  renderer:      null,        // SgImageRenderer
  renderedImages:[],          // [{imageIdx, canvas, rec}] for current view
  zoom:          2,
  viewMode:      'grid',      // 'grid' | 'list'
  checkerboard:  true,
  lightboxIdx:   -1,          // index into renderedImages
  selectionMode: false,
  selectedImages:new Set(),
};

/* ═══════════════════════════════════════════
   DOM REFS
═══════════════════════════════════════════ */
const $ = id => document.getElementById(id);

const els = {
  dropzone:        $('dropzone'),
  fileInputSg:     $('file-input-sg'),
  dropzone555:     $('dropzone-555'),
  fileInput555:    $('file-input-555'),
  section555:      $('section-555'),
  fileList:        $('file-list'),
  fileListItems:   $('file-list-items'),
  files555List:    $('files-555-list'),
  bitmapTree:      $('bitmap-tree'),
  bitmapList:      $('bitmap-list'),

  welcomeScreen:   $('welcome-screen'),
  viewer:          $('viewer'),

  imageGrid:       $('image-grid'),
  imageCount:      $('image-count'),
  bitmapInfoName:  $('bitmap-info-name'),
  bitmapInfoCount: $('bitmap-info-count'),
  bitmapInfoBar:   $('bitmap-info-bar'),

  progressWrap:    $('progress-wrap'),
  progressBar:     $('progress-bar'),
  progressLabel:   $('progress-label'),

  zoomSlider:      $('zoom-slider'),
  zoomLabelText:   $('zoom-label-text'),
  toggleChecker:   $('toggle-checkerboard'),
  btnViewGrid:     $('btn-view-grid'),
  btnViewList:     $('btn-view-list'),
  btnExportAll:    $('btn-export-all'),
  btnExportSelected:$('btn-export-selected'),
  exportSelCount:  $('export-selected-count'),
  btnSelectMode:   $('btn-select-mode'),
  btnOpenSg:       $('btn-open-sg'),
  btnWelcomeOpen:  $('btn-welcome-open'),

  lightbox:        $('lightbox'),
  lightboxBackdrop:$('lightbox-backdrop'),
  lightboxClose:   $('lightbox-close'),
  lightboxPrev:    $('lightbox-prev'),
  lightboxNext:    $('lightbox-next'),
  lightboxCanvas:  $('lightbox-canvas'),
  lbId:            $('lb-id'),
  lbSize:          $('lb-size'),
  lbType:          $('lb-type'),
  lbOffset:        $('lb-offset'),
  lbLength:        $('lb-length'),
  lbBitmap:        $('lb-bitmap'),
  lbExport:        $('lb-export'),

  toastArea:       $('toast-area'),
};

/* ═══════════════════════════════════════════
   INIT
═══════════════════════════════════════════ */
function init() {
  // SG file drop / open
  setupDropzone(els.dropzone, els.fileInputSg, handleSgFiles);
  els.btnOpenSg.addEventListener('click', () => els.fileInputSg.click());
  els.btnWelcomeOpen.addEventListener('click', () => els.fileInputSg.click());
  els.fileInputSg.addEventListener('change', e => handleSgFiles(e.target.files));

  // 555 file drop / open
  setupDropzone(els.dropzone555, els.fileInput555, handle555Files);
  els.fileInput555.addEventListener('change', e => handle555Files(e.target.files));

  // Toolbar controls
  els.zoomSlider.addEventListener('input', onZoomChange);
  els.toggleChecker.addEventListener('change', onCheckerChange);
  els.btnViewGrid.addEventListener('click', () => setViewMode('grid'));
  els.btnViewList.addEventListener('click', () => setViewMode('list'));
  els.btnExportAll.addEventListener('click', () => exportImages(state.renderedImages));
  els.btnExportSelected.addEventListener('click', () => exportImages(state.renderedImages.filter(r => state.selectedImages.has(r.imageIdx))));
  els.btnSelectMode.addEventListener('click', toggleSelectMode);

  // Lightbox
  els.lightboxBackdrop.addEventListener('click', closeLightbox);
  els.lightboxClose.addEventListener('click', closeLightbox);
  els.lightboxPrev.addEventListener('click', () => navigateLightbox(-1));
  els.lightboxNext.addEventListener('click', () => navigateLightbox(1));
  els.lbExport.addEventListener('click', exportLightboxImage);
  document.addEventListener('keydown', onKeyDown);
}

/* ═══════════════════════════════════════════
   DROPZONE SETUP
═══════════════════════════════════════════ */
function setupDropzone(zone, input, handler) {
  zone.addEventListener('click', () => input.click());
  zone.addEventListener('dragover', e => { e.preventDefault(); zone.classList.add('drag-over'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('drag-over'));
  zone.addEventListener('drop', e => {
    e.preventDefault();
    zone.classList.remove('drag-over');
    handler(e.dataTransfer.files);
  });
}

/* ═══════════════════════════════════════════
   SG FILE HANDLING
═══════════════════════════════════════════ */
async function handleSgFiles(fileList) {
  const files = Array.from(fileList).filter(f =>
    /\.(sg2|sg3)$/i.test(f.name)
  );
  if (!files.length) { toast('No .sg2 or .sg3 files found', 'warning'); return; }

  for (const file of files) {
    try {
      const buf  = await readFileBuffer(file);
      const sg   = new SgFile(buf, file.name);
      if (sg.error) {
        toast(`${file.name}: ${sg.error}`, 'error');
        continue;
      }
      // Avoid duplicates
      if (!state.sgFiles.find(f => f.name === file.name)) {
        state.sgFiles.push({ name: file.name, sgFile: sg });
        toast(`Loaded ${file.name} · ${sg.header.num_bitmap_records} bitmaps · ${sg.header.num_image_records} images`, 'success');
      }
    } catch (e) {
      toast(`Error reading ${file.name}: ${e.message}`, 'error');
    }
  }

  renderFileList();
  if (state.activeSgIdx === -1 && state.sgFiles.length > 0) {
    selectSgFile(0);
  } else {
    rebuildRenderer();
  }

  els.section555.style.display = '';
}

/* ═══════════════════════════════════════════
   555 FILE HANDLING
═══════════════════════════════════════════ */
async function handle555Files(fileList) {
  const files = Array.from(fileList).filter(f => /\.555$/i.test(f.name));
  if (!files.length) { toast('No .555 files found', 'warning'); return; }

  for (const file of files) {
    const buf = await readFileBuffer(file);
    const key = file.name.toLowerCase();
    state.fileMap555.set(key, buf);
    toast(`Added ${file.name} (${formatBytes(buf.byteLength)})`, 'success');
  }

  render555FileList();
  rebuildRenderer();

  // Refresh displayed images
  if (state.activeBitmap >= 0) {
    showBitmapImages(state.activeBitmap);
  }
}

/* ═══════════════════════════════════════════
   FILE LIST RENDERING
═══════════════════════════════════════════ */
function renderFileList() {
  els.fileList.style.display = '';
  els.fileListItems.innerHTML = '';

  state.sgFiles.forEach((entry, idx) => {
    const div = document.createElement('div');
    div.className = 'file-item' + (idx === state.activeSgIdx ? ' active' : '');
    div.innerHTML = `
      <span class="file-item-icon">📄</span>
      <span class="file-item-name" title="${entry.name}">${entry.name}</span>
      <span class="file-item-badge">${entry.sgFile.header.isSG2 ? 'SG2' : 'SG3'}</span>
    `;
    div.addEventListener('click', () => selectSgFile(idx));
    els.fileListItems.appendChild(div);
  });
}

function render555FileList() {
  els.files555List.innerHTML = '';
  for (const [name, buf] of state.fileMap555) {
    const div = document.createElement('div');
    div.className = 'file-555-item';
    div.innerHTML = `
      <span class="file-555-dot"></span>
      <span>${name}</span>
      <span style="margin-left:auto;color:var(--text-muted);font-size:10px">${formatBytes(buf.byteLength)}</span>
    `;
    els.files555List.appendChild(div);
  }
}

/* ═══════════════════════════════════════════
   SG FILE SELECTION
═══════════════════════════════════════════ */
function selectSgFile(idx) {
  state.activeSgIdx = idx;
  state.activeBitmap = -1;
  renderFileList();
  rebuildRenderer();
  buildBitmapTree();
  showViewer();
}

function rebuildRenderer() {
  if (state.activeSgIdx < 0) return;
  const sg = state.sgFiles[state.activeSgIdx].sgFile;
  state.renderer = new SgImageRenderer(sg, state.fileMap555);
}

/* ═══════════════════════════════════════════
   BITMAP TREE
═══════════════════════════════════════════ */
function buildBitmapTree() {
  const sg = state.sgFiles[state.activeSgIdx]?.sgFile;
  if (!sg) return;

  els.bitmapTree.style.display = '';
  els.bitmapList.innerHTML = '';

  sg.bitmaps.forEach((bmp, bmpIdx) => {
    const images = sg.imagesForBitmap(bmpIdx);
    const label  = sg.bitmapLabel(bmpIdx);

    const group = document.createElement('div');
    group.className = 'bitmap-group';

    const header = document.createElement('div');
    header.className = 'bitmap-group-header';
    header.innerHTML = `
      <svg class="bitmap-group-arrow" viewBox="0 0 20 20" fill="currentColor">
        <path fill-rule="evenodd" d="M7.293 14.707a1 1 0 010-1.414L10.586 10 7.293 6.707a1 1 0 011.414-1.414l4 4a1 1 0 010 1.414l-4 4a1 1 0 01-1.414 0z" clip-rule="evenodd"/>
      </svg>
      <span class="bitmap-group-name" title="${label}">${label}</span>
      <span class="bitmap-group-count">${images.length}</span>
    `;
    header.addEventListener('click', () => {
      // Mark active
      document.querySelectorAll('.bitmap-group-header').forEach(h => h.classList.remove('active', 'open'));
      header.classList.add('active', 'open');
      showBitmapImages(bmpIdx);
    });

    group.appendChild(header);
    els.bitmapList.appendChild(group);
  });

  // Auto-select first bitmap
  if (sg.bitmaps.length > 0) {
    const firstHeader = els.bitmapList.querySelector('.bitmap-group-header');
    if (firstHeader) { firstHeader.classList.add('active', 'open'); }
    showBitmapImages(0);
  }
}

/* ═══════════════════════════════════════════
   IMAGE GRID
═══════════════════════════════════════════ */
async function showBitmapImages(bitmapIdx) {
  state.activeBitmap = bitmapIdx;
  const sg = state.sgFiles[state.activeSgIdx]?.sgFile;
  if (!sg || !state.renderer) return;

  const images = sg.imagesForBitmap(bitmapIdx);
  const label  = sg.bitmapLabel(bitmapIdx);

  els.bitmapInfoName.textContent  = label;
  els.bitmapInfoCount.textContent = `${images.length} images`;
  els.imageCount.textContent      = `${images.length} images`;

  showViewer();
  els.imageGrid.innerHTML = '';
  state.renderedImages = [];
  clearSelection();

  if (images.length === 0) {
    els.imageGrid.innerHTML = '<div class="grid-empty">No images in this bitmap group.</div>';
    return;
  }

  // Show progress
  showProgress(true);

  // Render in batches for responsiveness
  const BATCH = 40;
  for (let start = 0; start < images.length; start += BATCH) {
    const batch = images.slice(start, start + BATCH);
    await new Promise(resolve => requestAnimationFrame(() => {
      batch.forEach(imgObj => {
        // global index in sg.images
        const globalIdx = sg.images.indexOf(imgObj);
        const result    = state.renderer.render(globalIdx);
        const cell      = buildImageCell(result, globalIdx, imgObj, sg);
        els.imageGrid.appendChild(cell);
        state.renderedImages.push({
          imageIdx: globalIdx,
          canvas:   result.canvas,
          rec:      imgObj.rec,
          bitmapLabel: label,
        });
      });

      const pct = Math.min(100, Math.round(((start + BATCH) / images.length) * 100));
      setProgress(pct, `Rendering… ${Math.min(start + BATCH, images.length)}/${images.length}`);
      resolve();
    }));
  }

  showProgress(false);
}

function buildImageCell(result, globalIdx, imgObj, sg) {
  const cell     = document.createElement('div');
  const rec      = imgObj.rec;
  const cellSize = rec.width * state.zoom || 64;
  const w        = Math.max(1, rec.width);
  const h        = Math.max(1, rec.height);
  const dispW    = w * state.zoom;
  const dispH    = h * state.zoom;

  cell.className = 'image-cell' + (result.error ? ' error' : '') + (state.checkerboard ? ' checkerboard' : '');
  cell.style.cssText = `width:${dispW + 2}px;`;

  if (result.canvas) {
    const cv       = document.createElement('canvas');
    cv.width       = dispW;
    cv.height      = dispH;
    cv.style.width  = dispW + 'px';
    cv.style.height = dispH + 'px';
    const ctx = cv.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(result.canvas, 0, 0, dispW, dispH);
    cell.appendChild(cv);
  } else {
    // Error placeholder
    const placeholder = document.createElement('div');
    placeholder.style.cssText = `width:${Math.max(32, dispW)}px;height:${Math.max(32, dispH)}px;display:flex;align-items:center;justify-content:center;font-size:18px;`;
    placeholder.textContent = '⚠';
    cell.appendChild(placeholder);
  }

  const info = document.createElement('div');
  info.className = 'image-cell-info';
  info.textContent = result.error
    ? `#${globalIdx} ⚠`
    : `#${globalIdx} ${w}×${h}`;
  info.title = result.error || `ID ${globalIdx} · ${w}×${h} · ${rec.typeName}`;
  cell.appendChild(info);

  if (!result.error) {
    cell.addEventListener('click', (e) => {
      if (state.selectionMode || e.ctrlKey || e.metaKey) {
        toggleImageSelection(globalIdx, cell);
      } else {
        openLightbox(state.renderedImages.indexOf(state.renderedImages.find(r => r.imageIdx === globalIdx)));
      }
    });
  }

  return cell;
}

/* ═══════════════════════════════════════════
   ZOOM / CHECKERBOARD / VIEW MODE
═══════════════════════════════════════════ */
function onZoomChange() {
  state.zoom = parseInt(els.zoomSlider.value);
  els.zoomLabelText.textContent = `${state.zoom}×`;
  if (state.activeBitmap >= 0) showBitmapImages(state.activeBitmap);
}

function onCheckerChange() {
  state.checkerboard = els.toggleChecker.checked;
  document.querySelectorAll('.image-cell').forEach(cell => {
    cell.classList.toggle('checkerboard', state.checkerboard);
  });
}

function setViewMode(mode) {
  state.viewMode = mode;
  els.imageGrid.classList.toggle('list-view', mode === 'list');
  els.btnViewGrid.dataset.active = mode === 'grid' ? 'true' : 'false';
  els.btnViewList.dataset.active = mode === 'list' ? 'true' : 'false';
}

/* ═══════════════════════════════════════════
   SELECTION
═══════════════════════════════════════════ */
function toggleSelectMode() {
  state.selectionMode = !state.selectionMode;
  els.btnSelectMode.dataset.active = state.selectionMode ? 'true' : 'false';
}

function toggleImageSelection(globalIdx, cell) {
  if (state.selectedImages.has(globalIdx)) {
    state.selectedImages.delete(globalIdx);
    cell.classList.remove('selected');
  } else {
    state.selectedImages.add(globalIdx);
    cell.classList.add('selected');
  }
  updateSelectionUI();
}

function updateSelectionUI() {
  const count = state.selectedImages.size;
  els.exportSelCount.textContent = count;
  els.btnExportSelected.style.display = count > 0 ? 'inline-flex' : 'none';
}

function clearSelection() {
  state.selectedImages.clear();
  document.querySelectorAll('.image-cell.selected').forEach(c => c.classList.remove('selected'));
  updateSelectionUI();
}

/* ═══════════════════════════════════════════
   LIGHTBOX
═══════════════════════════════════════════ */
function openLightbox(renderedIdx) {
  state.lightboxIdx = renderedIdx;
  updateLightbox();
  els.lightbox.style.display = 'flex';
  document.body.style.overflow = 'hidden';
}

function closeLightbox() {
  els.lightbox.style.display = 'none';
  document.body.style.overflow = '';
}

function navigateLightbox(dir) {
  const total = state.renderedImages.length;
  state.lightboxIdx = (state.lightboxIdx + dir + total) % total;
  updateLightbox();
}

function updateLightbox() {
  const entry = state.renderedImages[state.lightboxIdx];
  if (!entry) return;
  const { imageIdx, canvas, rec, bitmapLabel } = entry;

  // Draw onto lightbox canvas
  const lc = els.lightboxCanvas;
  if (canvas) {
    lc.width  = canvas.width;
    lc.height = canvas.height;
    const ctx = lc.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(canvas, 0, 0);
  } else {
    lc.width = 64; lc.height = 64;
    const ctx = lc.getContext('2d');
    ctx.fillStyle = '#f871711a';
    ctx.fillRect(0, 0, 64, 64);
    ctx.fillStyle = '#f87171';
    ctx.font = '28px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('⚠', 32, 40);
  }

  // Info panel
  els.lbId.textContent     = `#${imageIdx}`;
  els.lbSize.textContent   = `${rec.width} × ${rec.height}`;
  els.lbType.textContent   = rec.typeName;
  els.lbOffset.textContent = rec.offset.toLocaleString();
  els.lbLength.textContent = formatBytes(rec.length);
  els.lbBitmap.textContent = bitmapLabel;
}

function exportLightboxImage() {
  const entry = state.renderedImages[state.lightboxIdx];
  if (!entry?.canvas) { toast('No image to export', 'warning'); return; }
  downloadCanvas(entry.canvas, `sg_image_${entry.imageIdx}.png`);
  toast(`Saved sg_image_${entry.imageIdx}.png`, 'success');
}

/* ═══════════════════════════════════════════
   EXPORT IMAGES
═══════════════════════════════════════════ */
async function exportImages(imagesList) {
  const valid = imagesList.filter(r => r.canvas);
  if (!valid.length) { toast('No images to export', 'warning'); return; }

  try {
    // Try to use File System Access API if available
    if (window.showDirectoryPicker) {
      const dirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
      toast(`Exporting ${valid.length} images to folder...`, 'info');
      
      showProgress(true);
      for (let i = 0; i < valid.length; i++) {
        const item = valid[i];
        const fileHandle = await dirHandle.getFileHandle(`sg_${item.imageIdx}.png`, { create: true });
        const writable = await fileHandle.createWritable();
        
        const blob = await new Promise(res => item.canvas.toBlob(res, 'image/png'));
        await writable.write(blob);
        await writable.close();
        
        const pct = Math.round(((i + 1) / valid.length) * 100);
        setProgress(pct, `Exporting... ${i + 1}/${valid.length}`);
      }
      showProgress(false);
      toast(`Successfully exported ${valid.length} images`, 'success');
      clearSelection();
    } else {
      // Fallback for browsers without showDirectoryPicker
      toast(`Downloading ${valid.length} images…`, 'success');
      for (let i = 0; i < valid.length; i++) {
        await delay(50); // prevent browser from freezing
        downloadCanvas(valid[i].canvas, `sg_${valid[i].imageIdx}.png`);
      }
    }
  } catch (err) {
    if (err.name === 'AbortError') {
      toast('Export cancelled', 'info');
    } else {
      toast(`Export failed: ${err.message}`, 'error');
    }
    showProgress(false);
  }
}

/* ═══════════════════════════════════════════
   KEYBOARD NAVIGATION
═══════════════════════════════════════════ */
function onKeyDown(e) {
  if (els.lightbox.style.display !== 'none') {
    if (e.key === 'Escape')      closeLightbox();
    if (e.key === 'ArrowLeft')   navigateLightbox(-1);
    if (e.key === 'ArrowRight')  navigateLightbox(1);
  }
}

/* ═══════════════════════════════════════════
   SHOW / HIDE PANELS
═══════════════════════════════════════════ */
function showViewer() {
  els.welcomeScreen.style.display = 'none';
  els.viewer.style.display = 'flex';
}

/* ═══════════════════════════════════════════
   PROGRESS BAR
═══════════════════════════════════════════ */
function showProgress(visible) {
  els.progressWrap.style.display = visible ? 'block' : 'none';
  if (!visible) { els.progressBar.style.width = '0%'; }
}

function setProgress(pct, label) {
  els.progressBar.style.width = pct + '%';
  els.progressLabel.textContent = label;
}

/* ═══════════════════════════════════════════
   TOAST
═══════════════════════════════════════════ */
function toast(msg, type = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.innerHTML = `<span class="toast-dot"></span>${msg}`;
  els.toastArea.appendChild(el);
  setTimeout(() => {
    el.style.animation = 'toast-out .3s ease forwards';
    setTimeout(() => el.remove(), 320);
  }, 3200);
}

/* ═══════════════════════════════════════════
   UTILITIES
═══════════════════════════════════════════ */
function readFileBuffer(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload  = e => resolve(e.target.result);
    fr.onerror = () => reject(new Error('File read error'));
    fr.readAsArrayBuffer(file);
  });
}

function downloadCanvas(canvas, filename) {
  canvas.toBlob(blob => {
    const url = URL.createObjectURL(blob);
    const a   = document.createElement('a');
    a.href = url; a.download = filename; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
}

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

function delay(ms) { return new Promise(r => setTimeout(r, ms)); }

/* ═══════════════════════════════════════════
   BOOT
═══════════════════════════════════════════ */
init();
