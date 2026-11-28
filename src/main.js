import { askAshramSage, fetchFreeModels, generateStudyDeck } from './ai/openrouter.js';
import { SOUND_CATALOG, createSoundscape } from './audio/soundscape.js';
import { pickRandomThought } from './desk/thoughts.js';
import { loadDocumentIntoReader, renderMarkdownSafely, closeOpenMarkdownFences, escapeHtml } from './reader/docReader.js';
import {
  clearCachedBuiltinDocs,
  deleteAudioBytes,
  deleteDocBytes,
  getAshramStorageMode,
  getStorageBreakdown,
  initAshramStorage,
  readAudioBlob,
  readDocBytes,
  readMeta,
  writeAudioBytes,
  writeDocBytes,
  writeMeta,
} from './storage/opfs.js';
import { decryptVaultBytes } from './storage/vault.js';

const sound = createSoundscape();
let forest = null;
let forestLoadingPromise = null;
let pendingTod = 'night';
let pendingRain = 0;
let pendingWind = 0.15;
let pendingFire = 0;

async function ensureForestScene() {
  if (forest) return forest;
  if (!forestLoadingPromise) {
    forestLoadingPromise = import('./scene/forest3d.js').then(({ createForestScene }) => {
      forest = createForestScene(document.getElementById('forest-canvas'));
      forest.setTimeOfDay(pendingTod);
      forest.setRainIntensity(pendingRain);
      forest.setWindIntensity?.(pendingWind);
      forest.setFireIntensity?.(pendingFire);
      return forest;
    });
  }
  return forestLoadingPromise;
}

let library = [];
let notes = [];
let goals = [];
let studyDecks = {};
let activeDocId = null;
let activeReaderHandle = null;
let activeLoadToken = 0;
let readerScrollMode = true;
let config = { openrouterKey: '', model: 'openrouter/free', aiLang: 'en', focusMins: 25, focusedMins: 0, glassStyle: 'frosted', motionStyle: 'crisp', libCollapsed: false, aiCollapsed: false, libWidth: 250, aiWidth: 340, ambientMuted: false };
let chatsByDoc = {};
let chatHistory = [];
let aiBusy = false;
let aiAbortController = null;
let pendingQuote = '';
let lastStudyMode = 'flashcards';

// Artefact-style Haptics (Android Chrome vibration; silent no-op elsewhere)
const FEEL_PATTERNS = { tap: 6, tick: 4, toggle: 10, confirm: [8, 24, 12], reject: [18, 28, 18] };
function feel(kind = 'tap') {
  try { navigator.vibrate?.(FEEL_PATTERNS[kind] ?? 6); } catch { /* ignore */ }
}

// Timer state
let timerSecs = 25 * 60;
let timerInterval = null;

function refreshIcons() {
  window.lucide?.createIcons?.();
}

function toast(msg) {
  const box = document.getElementById('toast-box');
  const el = document.createElement('div');
  el.className = 'ash-toast';
  el.textContent = msg;
  box.appendChild(el);
  setTimeout(() => el.remove(), 3500);
}

function confirmAction(title, detail, { okLabel = 'Remove', icon = 'trash-2' } = {}) {
  const dlg = document.getElementById('confirm-modal');
  if (!dlg) return Promise.resolve(true);
  document.getElementById('confirm-title').innerHTML = `<i data-lucide="${icon}" class="zy-ico"></i> ${escapeHtml(title)}`;
  document.getElementById('confirm-detail').textContent = detail;
  const okBtn = document.getElementById('confirm-ok-btn');
  if (okBtn) okBtn.textContent = okLabel;
  refreshIcons();
  return new Promise((resolve) => {
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      dlg.removeEventListener('close', onClose);
      if (dlg.open) dlg.close();
      resolve(val);
    };
    const onClose = () => done(false);
    dlg.addEventListener('close', onClose);
    okBtn.onclick = () => { feel('reject'); done(true); };
    document.getElementById('confirm-cancel-btn').onclick = () => done(false);
    document.getElementById('confirm-cancel-x').onclick = () => done(false);
    dlg.showModal();
  });
}

function confirmDelete(title, detail) {
  return confirmAction(title, detail);
}

function getDocCategory(doc) {
  return doc?.category || 'My Uploads';
}

function getDocSubsubject(doc) {
  return doc?.subsubject || '';
}

function getDocTypeLabel(doc) {
  return doc?.docType || 'My Uploads';
}

function getLibraryCategories() {
  const map = new Map();
  for (const doc of library) {
    const cat = getDocCategory(doc);
    let entry = map.get(cat);
    if (!entry) {
      entry = { name: cat, docType: getDocTypeLabel(doc), docs: [], subs: new Set(), totalSize: 0 };
      map.set(cat, entry);
    }
    entry.docs.push(doc);
    if (doc.subsubject) entry.subs.add(doc.subsubject);
    entry.totalSize += doc.size || 0;
  }
  if (!map.has('Extra Docs')) {
    map.set('Extra Docs', { name: 'Extra Docs', docType: 'Extra Docs', docs: [], subs: new Set(), totalSize: 0 });
  }
  return [...map.values()];
}

function getCategorySubsubjects(catName, parentSub = '') {
  const map = new Map();
  const prefix = parentSub ? `${parentSub} · ` : '';
  for (const doc of library) {
    if (getDocCategory(doc) !== catName) continue;
    const sub = getDocSubsubject(doc);
    if (!sub) continue;
    let rest = sub;
    if (parentSub) {
      if (!sub.startsWith(prefix)) continue;
      rest = sub.slice(prefix.length);
    }
    const nextSeg = rest.split(' · ')[0];
    if (!nextSeg) continue;
    const fullPath = prefix + nextSeg;
    let entry = map.get(fullPath);
    if (!entry) {
      entry = { name: fullPath, label: nextSeg, docs: [], totalSize: 0 };
      map.set(fullPath, entry);
    }
    entry.docs.push(doc);
    entry.totalSize += doc.size || 0;
  }
  return [...map.values()];
}

function matchesSubsubject(doc, subPath) {
  if (!subPath) return true;
  const sub = getDocSubsubject(doc);
  return sub === subPath || sub.startsWith(`${subPath} · `);
}

function stepBackSubsubject(subPath) {
  if (!subPath) return null;
  const parts = subPath.split(' · ');
  return parts.length > 1 ? parts.slice(0, -1).join(' · ') : null;
}

function renderLibrary() {
  const listEl = document.getElementById('doc-list');
  if (!listEl) return;

  if (!activeLibCategory) {
    const cats = getLibraryCategories();
    listEl.innerHTML = cats.map((c) => `
      <button type="button" class="ash-doc-item" data-lib-cat="${escapeHtml(c.name)}">
        <div style="min-width:0;flex:1">
          <strong style="display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(c.name)}</strong>
          <small>${escapeHtml(c.docType)} · ${c.docs.length} ${c.docs.length === 1 ? 'note' : 'notes'}</small>
        </div>
        <span class="ash-muted">›</span>
      </button>
    `).join('');
    listEl.querySelectorAll('[data-lib-cat]').forEach((row) => {
      row.addEventListener('click', () => {
        activeLibCategory = row.dataset.libCat;
        activeLibSubsubject = null;
        renderLibrary();
      });
    });
    return;
  }

  const subs = getCategorySubsubjects(activeLibCategory, activeLibSubsubject || '');
  if (subs.length) {
    const backTarget = activeLibSubsubject ? (stepBackSubsubject(activeLibSubsubject) || activeLibCategory) : 'Categories';
    listEl.innerHTML = `
      <div class="ash-lib-cat-head">
        <button type="button" class="ash-chip" id="lib-cat-back">← ${escapeHtml(backTarget)}</button>
        <small class="ash-muted">${escapeHtml(activeLibSubsubject || activeLibCategory)}</small>
      </div>
      ${subs.map((s) => `
        <button type="button" class="ash-doc-item" data-lib-sub="${escapeHtml(s.name)}">
          <div style="min-width:0;flex:1">
            <strong style="display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(s.label)}</strong>
            <small>${s.docs.length} ${s.docs.length === 1 ? 'note' : 'notes'}</small>
          </div>
          <span class="ash-muted">›</span>
        </button>
      `).join('')}
    `;
    listEl.querySelector('#lib-cat-back')?.addEventListener('click', () => {
      if (activeLibSubsubject) activeLibSubsubject = stepBackSubsubject(activeLibSubsubject);
      else activeLibCategory = null;
      renderLibrary();
    });
    listEl.querySelectorAll('[data-lib-sub]').forEach((row) => {
      row.addEventListener('click', () => {
        activeLibSubsubject = row.dataset.libSub;
        renderLibrary();
      });
    });
    return;
  }

  const docs = library.filter((d) =>
    getDocCategory(d) === activeLibCategory && matchesSubsubject(d, activeLibSubsubject)
  );
  listEl.innerHTML = `
    <div class="ash-lib-cat-head">
      <button type="button" class="ash-chip" id="lib-cat-back">← ${activeLibSubsubject ? escapeHtml(activeLibCategory) : 'Categories'}</button>
      <small class="ash-muted">${escapeHtml(activeLibSubsubject || activeLibCategory)} (${docs.length})</small>
    </div>
    ${docs.map((doc) => `
      <div class="ash-doc-item ${doc.id === activeDocId ? 'active' : ''}" data-doc="${doc.id}">
        <div style="min-width:0;flex:1">
          <strong style="display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(doc.name)}</strong>
          <small>${doc.ext.toUpperCase()} · ${Math.max(1, Math.round(doc.size / 1024))} KB</small>
        </div>
        ${isDocLocked(doc)
          ? '<span class="ash-lock-badge" title="Locked — click to unlock"><i data-lucide="lock" class="zy-ico"></i></span>'
          : `<button type="button" class="ash-doc-dl" data-dl-doc="${doc.id}" title="Download ${escapeHtml(doc.name)}" aria-label="Download ${escapeHtml(doc.name)}"><i data-lucide="download" class="zy-ico"></i></button>`}
        ${!doc.builtin ? `<button class="ash-doc-del" data-del="${doc.id}" title="Remove from OPFS">✕</button>` : ''}
      </div>
    `).join('')}
  `;

  listEl.querySelector('#lib-cat-back')?.addEventListener('click', () => {
    if (activeLibSubsubject) activeLibSubsubject = stepBackSubsubject(activeLibSubsubject);
    else activeLibCategory = null;
    renderLibrary();
  });

  listEl.querySelectorAll('[data-doc]').forEach((row) => {
    row.addEventListener('click', (e) => {
      if (e.target.closest('[data-del], [data-dl-doc]')) return;
      openDocument(row.dataset.doc);
    });
  });

  listEl.querySelectorAll('[data-dl-doc]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      downloadDocument(btn.dataset.dlDoc, btn);
    });
  });

  listEl.querySelectorAll('[data-del]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.del;
      const doc = library.find((d) => d.id === id);
      if (!(await confirmDelete('Remove Book?', `Delete "${doc?.name || 'this book'}" from local storage?`))) return;
      await deleteDocBytes(id);
      library = library.filter((d) => d.id !== id);
      await writeMeta('library.json', library);
      if (activeDocId === id && library.length) {
        await openDocument(library[0].id);
      } else {
        renderLibrary();
      }
      toast('Removed from OPFS.');
    });
  });
}

function isAppLocked() {
  return Boolean(lockedManifestBytes);
}

function isDocLocked(doc) {
  return Boolean(doc && doc.builtin && doc.free === false && !doc.url);
}

async function promptUnlockFromAction(reason = '') {
  const ctxEl = document.getElementById('unlock-context-msg');
  if (ctxEl) {
    ctxEl.textContent = reason || 'Enter your access key below or contact the developer to unlock the full pack.';
  }
  const unlocked = await unlockLockedLibrary({ interactive: true });
  if (!Array.isArray(unlocked)) return false;
  const demoOnly = library.filter((d) => d.builtin && d.free);
  if (mergeBuiltinsIntoLibrary([...demoOnly, ...unlocked])) {
    await writeMeta('library.json', library);
  }
  applySceneMode(config.sceneMode || '3d');
  armForestAmbience();
  renderLibrary();
  renderDesk();
  toast(`Unlocked all ${unlocked.length} full-library PDFs & Pro features!`);
  return true;
}

async function downloadDocument(docId, btnEl = null) {
  const doc = library.find((d) => d.id === docId);
  if (!doc) return;
  if (isAppLocked() || isDocLocked(doc)) {
    const ok = await promptUnlockFromAction('Offline PDF Downloads are unlocked with your access key.');
    if (!ok) return;
  }
  if (btnEl) btnEl.disabled = true;
  try {
    const bytes = await readDocBytes(doc.id, doc.url || '', null, config.vaultCode || '');
    const mime = doc.ext?.toLowerCase() === 'pdf' ? 'application/pdf' : 'application/octet-stream';
    const blob = new Blob([bytes], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = doc.name || 'document.pdf';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    toast(`Downloaded ${doc.name}`);
  } catch (err) {
    toast(err.message || 'Download failed.');
  } finally {
    if (btnEl) btnEl.disabled = false;
  }
}

document.getElementById('reader-dl-btn')?.addEventListener('click', (e) => {
  if (activeDocId) downloadDocument(activeDocId, e.currentTarget);
});

async function openDocument(docId, { switchToReader = true } = {}) {
  const docMeta = library.find((d) => d.id === docId);
  if (!docMeta) return;
  if (isDocLocked(docMeta)) {
    const ok = await promptUnlockFromAction();
    if (!ok) return;
  }
  if (switchToReader) showDesk(false);
  const loadToken = ++activeLoadToken;
  activeDocId = docId;
  activeLibCategory = getDocCategory(docMeta);
  activeLibSubsubject = getDocSubsubject(docMeta) || null;
  if (aiAbortController) {
    aiAbortController.abort();
    aiAbortController = null;
  }
  loadDocChat(docId);
  if (config.lastDocId !== docId) {
    config.lastDocId = docId;
    writeMeta('config.json', config);
  }
  renderLibrary();

  if (activeReaderHandle?.destroy) {
    activeReaderHandle.destroy();
    activeReaderHandle = null;
  }

  document.getElementById('active-doc-title').textContent = docMeta.name;
  document.getElementById('active-doc-meta').textContent = `${docMeta.ext.toUpperCase()} · Stored in ${getAshramStorageMode()}`;

  const proseEl = document.getElementById('doc-content');
  const pdfStageEl = document.getElementById('pdf-stage');

  const setPdfLoader = (show, label = '', loaded = 0, total = 0) => {
    const loader = document.getElementById('pdf-loader');
    const lbl = document.getElementById('pdf-loader-label');
    const pctEl = document.getElementById('pdf-loader-pct');
    const bar = document.getElementById('pdf-loader-bar');
    const fill = document.getElementById('pdf-loader-fill');
    if (!loader) return;
    loader.hidden = !show;
    if (!show) return;
    if (lbl && label) lbl.textContent = label;
    if (total > 0) {
      const pct = Math.min(100, Math.round((loaded / total) * 100));
      bar?.classList.remove('indeterminate');
      if (fill) fill.style.width = `${pct}%`;
      if (pctEl) pctEl.textContent = `${pct}%`;
    } else if (loaded > 0) {
      bar?.classList.add('indeterminate');
      if (pctEl) pctEl.textContent = `${(loaded / (1024 * 1024)).toFixed(1)} MB`;
    } else {
      bar?.classList.add('indeterminate');
      if (pctEl) pctEl.textContent = '…';
    }
  };

  if (docMeta.url) {
    setPdfLoader(true, `Fetching ${docMeta.name}…`, 0, docMeta.size || 0);
  }

  try {
    const bytes = await readDocBytes(docId, docMeta.url || '', ({ loaded, total }) => {
      if (loadToken !== activeLoadToken) return;
      setPdfLoader(true, `Downloading ${docMeta.name}…`, loaded, total || docMeta.size || 0);
    }, config.vaultCode || '');
    if (loadToken !== activeLoadToken) return;
    if (docMeta.url) setPdfLoader(true, `Rendering ${docMeta.name}…`, 1, 1);
    activeReaderHandle = await loadDocumentIntoReader(
      docMeta,
      bytes,
      {
        proseEl,
        pdfStageEl,
        pdfCanvas: document.getElementById('pdf-canvas'),
        pageInfoEl: document.getElementById('page-num-badge'),
        zoomPctEl: document.getElementById('zoom-pct-badge'),
        readerBodyEl: document.getElementById('reader-body'),
      },
      {
        isStale: () => loadToken !== activeLoadToken,
        initialPage: docMeta.lastPage || 1,
        scrollMode: readerScrollMode,
        onPageChange: (pageNum) => {
          if (!readerScrollMode && docMeta.lastPage !== pageNum) {
            docMeta.lastPage = pageNum;
            writeMeta('library.json', library);
          }
        },
      }
    );
    const tocBtn = document.getElementById('toc-btn');
    if (tocBtn) tocBtn.hidden = !(activeReaderHandle?.toc?.length > 0);
    const fitBtn = document.getElementById('pdf-fit-btn');
    if (fitBtn) fitBtn.hidden = (docMeta.ext || '').toLowerCase() !== 'pdf';
    syncReadModeBtn();
    if (readerScrollMode && docMeta.lastScrollTop > 0) {
      requestAnimationFrame(() => { readerBodyEl.scrollTop = docMeta.lastScrollTop; });
    }
  } catch (err) {
    if (loadToken !== activeLoadToken) return;
    pdfStageEl.hidden = true;
    proseEl.hidden = false;
    proseEl.innerHTML = `<div class="ash-doc-error"><strong>Could not render ${escapeHtml(docMeta.name)}</strong><p>${escapeHtml(err.message || 'Corrupt or unsupported file.')}</p></div>`;
    toast(err.message || 'Failed to open document.');
  } finally {
    if (loadToken === activeLoadToken) setPdfLoader(false);
  }
}

// File Upload -> OPFS
['doc-upload', 'desk-head-upload'].forEach((id) => {
  document.getElementById(id)?.addEventListener('click', (e) => {
    if (isAppLocked()) {
      e.preventDefault();
      promptUnlockFromAction('Adding custom PDFs & Notes is unlocked with your access key.');
    }
  });
});

document.getElementById('doc-upload').addEventListener('change', async (e) => {
  if (isAppLocked()) {
    e.target.value = '';
    promptUnlockFromAction('Adding custom PDFs & Notes is unlocked with your access key.');
    return;
  }
  const files = [...(e.target.files || [])];
  if (!files.length) return;
  for (const file of files) {
    const ext = (file.name.split('.').pop() || '').toLowerCase();
    if (!['pdf', 'md', 'markdown', 'docx', 'txt'].includes(ext)) {
      toast(`Unsupported format: ${file.name}`);
      continue;
    }
    const id = `doc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const buf = new Uint8Array(await file.arrayBuffer());
    await writeDocBytes(id, buf);
    const meta = { id, name: file.name, ext, size: buf.byteLength, addedAt: Date.now() };
    library.unshift(meta);
    await writeMeta('library.json', library);
    await openDocument(id);
    toast(`Saved ${file.name} to OPFS.`);
  }
  e.target.value = '';
});

// Unified Bottom-Center Page, Zoom & Swipe Controls (All Doc Types)
async function turnPage(dir) {
  if (!activeReaderHandle) return;
  const moved = dir === 'next'
    ? await activeReaderHandle.nextPage?.()
    : await activeReaderHandle.prevPage?.();
  if (moved && config.pageSfx) {
    sound.playOneShot('page');
  }
}

document.getElementById('page-prev-btn').addEventListener('click', () => turnPage('prev'));
document.getElementById('page-next-btn').addEventListener('click', () => turnPage('next'));
document.getElementById('zoom-in-btn').addEventListener('click', () => activeReaderHandle?.zoom?.(0.2));
document.getElementById('zoom-out-btn').addEventListener('click', () => activeReaderHandle?.zoom?.(-0.2));

// Fit button — cycles: fit-width → fit-page → fit-width …
const FIT_MODES = ['width', 'page'];
const FIT_ICONS = { width: 'arrow-left-right', page: 'scan' };
const FIT_TITLES = { width: 'Fit to width', page: 'Fit to page' };
let fitModeIdx = 0; // 0=width, 1=page

function syncFitBtn() {
  const btn = document.getElementById('pdf-fit-btn');
  if (!btn) return;
  const m = FIT_MODES[fitModeIdx];
  btn.innerHTML = `<i data-lucide="${FIT_ICONS[m]}" class="zy-ico"></i>`;
  btn.title = FIT_TITLES[m];
  refreshIcons();
}

document.getElementById('pdf-fit-btn')?.addEventListener('click', async () => {
  if (!activeReaderHandle?.fit) return;
  const m = FIT_MODES[fitModeIdx];
  await activeReaderHandle.fit(m);
  fitModeIdx = (fitModeIdx + 1) % FIT_MODES.length;
  syncFitBtn();
});

// Scroll / Page-by-Page Toggle
function syncReadModeBtn() {
  const btn = document.getElementById('read-mode-btn');
  const pill = document.getElementById('reader-bottom-controls');
  if (!btn) return;
  const isScroll = readerScrollMode;
  btn.innerHTML = `<i data-lucide="${isScroll ? 'scroll-text' : 'book-open'}" class="zy-ico"></i>`;
  btn.title = isScroll ? 'Switch to page-by-page mode' : 'Switch to scroll mode';
  btn.classList.toggle('active', isScroll);
  // Collapse pill to just the toggle icon in scroll mode
  if (pill) pill.classList.toggle('collapsed', isScroll);
  // In scroll mode, the reader body should scroll freely
  document.getElementById('reader-body')?.classList.toggle('scroll-mode', isScroll);
  refreshIcons();
}

document.getElementById('read-mode-btn')?.addEventListener('click', () => {
  readerScrollMode = !readerScrollMode;
  if (activeReaderHandle?.setScrollMode) {
    activeReaderHandle.setScrollMode(readerScrollMode);
  }
  syncReadModeBtn();
});

// ── Pan / Select mode toggle ─────────────────────────────────────────────────
let readerPanMode = true;    // true = pan/pinch (default), false = select text
const readerBodyEl = document.getElementById('reader-body');

function syncInteractBtn() {
  const btn = document.getElementById('reader-interact-btn');
  if (!btn) return;
  btn.innerHTML = `<i data-lucide="${readerPanMode ? 'hand' : 'mouse-pointer'}" class="zy-ico"></i>`;
  btn.title = readerPanMode ? 'Pan mode — drag to scroll (click to switch to Select)' : 'Select mode — drag to select text (click to switch to Pan)';
  btn.classList.toggle('active', readerPanMode);
  readerBodyEl.classList.toggle('pan-mode', readerPanMode);
  refreshIcons();
}

document.getElementById('reader-interact-btn')?.addEventListener('click', () => {
  readerPanMode = !readerPanMode;
  syncInteractBtn();
});

// Mouse-drag panning (desktop)
let isPanning = false;
let panStartX = 0;
let panStartY = 0;
let panScrollLeft = 0;
let panScrollTop = 0;

readerBodyEl.addEventListener('mousedown', (e) => {
  if (!readerPanMode || e.button !== 0) return;
  isPanning = true;
  panStartX = e.clientX;
  panStartY = e.clientY;
  panScrollLeft = readerBodyEl.scrollLeft;
  panScrollTop = readerBodyEl.scrollTop;
  readerBodyEl.classList.add('panning');
  e.preventDefault();
});

window.addEventListener('mousemove', (e) => {
  if (!isPanning) return;
  readerBodyEl.scrollLeft = panScrollLeft - (e.clientX - panStartX);
  readerBodyEl.scrollTop  = panScrollTop  - (e.clientY - panStartY);
});

window.addEventListener('mouseup', () => {
  if (!isPanning) return;
  isPanning = false;
  readerBodyEl.classList.remove('panning');
});

// Touch panning (mobile) — overrides page-turn swipe when in pan mode
let panTouchStartX = 0;
let panTouchStartY = 0;
let panTouchScrollLeft = 0;
let panTouchScrollTop = 0;

readerBodyEl.addEventListener('touchstart', (e) => {
  if (!readerPanMode || e.touches.length !== 1) return;
  panTouchStartX = e.touches[0].clientX;
  panTouchStartY = e.touches[0].clientY;
  panTouchScrollLeft = readerBodyEl.scrollLeft;
  panTouchScrollTop  = readerBodyEl.scrollTop;
}, { passive: true });

readerBodyEl.addEventListener('touchmove', (e) => {
  if (!readerPanMode || e.touches.length !== 1) return;
  readerBodyEl.scrollLeft = panTouchScrollLeft - (e.touches[0].clientX - panTouchStartX);
  readerBodyEl.scrollTop  = panTouchScrollTop  - (e.touches[0].clientY - panTouchStartY);
}, { passive: true });

// Swipe Left/Right to Turn Pages Like a Real Book
let touchStartX = 0;
let touchStartY = 0;
readerBodyEl.addEventListener('touchstart', (e) => {
  if (e.touches.length !== 1) return;
  touchStartX = e.touches[0].clientX;
  touchStartY = e.touches[0].clientY;
}, { passive: true });
readerBodyEl.addEventListener('touchend', (e) => {
  if (readerPanMode) return;                    // pan mode handles its own touch
  if (e.changedTouches.length !== 1) return;
  const dx = e.changedTouches[0].clientX - touchStartX;
  const dy = e.changedTouches[0].clientY - touchStartY;
  if (Math.abs(dx) > 55 && Math.abs(dx) > Math.abs(dy) * 1.5) {
    turnPage(dx < 0 ? 'next' : 'prev');
  }
}, { passive: true });

// Keyboard Arrow Page Turn
window.addEventListener('keydown', (e) => {
  if (e.target.matches('input, textarea, select')) return;
  if (e.key === 'ArrowRight') turnPage('next');
  if (e.key === 'ArrowLeft') turnPage('prev');
});

// Auto-hide Reader bars on scroll down / tap (reclaim vertical reading space)
const readerWrapEl = document.getElementById('reader-wrap');
let lastReaderScrollTop = 0;
let scrollSaveTimer = null;
readerBodyEl.addEventListener('scroll', () => {
  const st = readerBodyEl.scrollTop;
  if (st > 40 && st - lastReaderScrollTop > 10) {
    readerWrapEl?.classList.add('bars-hidden');
  } else if (lastReaderScrollTop - st > 10 || st <= 16) {
    readerWrapEl?.classList.remove('bars-hidden');
  }
  lastReaderScrollTop = st;
  if (readerScrollMode && activeDocId) {
    clearTimeout(scrollSaveTimer);
    scrollSaveTimer = setTimeout(() => {
      const docMeta = library.find((d) => d.id === activeDocId);
      if (docMeta) {
        docMeta.lastScrollTop = Math.round(readerBodyEl.scrollTop);
        writeMeta('library.json', library);
      }
    }, 400);
  }
}, { passive: true });

readerBodyEl.addEventListener('click', (e) => {
  if (readerPanMode) return;
  if (e.target.closest('a, button, input, select, textarea')) return;
  if (window.getSelection()?.toString().trim()) return;
  readerWrapEl?.classList.toggle('bars-hidden');
});

function applyWorkspaceLayout(cfg = config) {
  const wsEl = document.getElementById('ash-workspace');
  if (!wsEl) return;
  wsEl.classList.toggle('lib-collapsed', Boolean(cfg.libCollapsed));
  wsEl.classList.toggle('ai-collapsed', Boolean(cfg.aiCollapsed));
  const libW = Math.min(420, Math.max(190, Number(cfg.libWidth) || 250));
  const aiW = Math.min(520, Math.max(260, Number(cfg.aiWidth) || 340));
  wsEl.style.setProperty('--lib-w', `${libW}px`);
  wsEl.style.setProperty('--ai-w', `${aiW}px`);
}

function initSidebarResizer(resizerId, side, minW, maxW) {
  const el = document.getElementById(resizerId);
  const wsEl = document.getElementById('ash-workspace');
  if (!el || !wsEl) return;
  let dragging = false;
  let startX = 0;
  let startW = 0;

  el.addEventListener('pointerdown', (e) => {
    if (window.innerWidth <= 1024) return;
    dragging = true;
    startX = e.clientX;
    const varName = side === 'left' ? '--lib-w' : '--ai-w';
    const fallback = side === 'left' ? 250 : 340;
    startW = parseFloat(wsEl.style.getPropertyValue(varName)) || Number(side === 'left' ? config.libWidth : config.aiWidth) || fallback;
    el.classList.add('dragging');
    el.setPointerCapture?.(e.pointerId);
    e.preventDefault();
  });

  el.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const dx = e.clientX - startX;
    const raw = side === 'left' ? startW + dx : startW - dx;
    const clamped = Math.round(Math.min(maxW, Math.max(minW, raw)));
    wsEl.style.setProperty(side === 'left' ? '--lib-w' : '--ai-w', `${clamped}px`);
    if (side === 'left') config.libWidth = clamped;
    else config.aiWidth = clamped;
  });

  const endDrag = () => {
    if (!dragging) return;
    dragging = false;
    el.classList.remove('dragging');
    writeMeta('config.json', config);
  };
  el.addEventListener('pointerup', endDrag);
  el.addEventListener('pointercancel', endDrag);
}

initSidebarResizer('resizer-left', 'left', 190, 420);
initSidebarResizer('resizer-right', 'right', 260, 520);

document.getElementById('reader-home-btn')?.addEventListener('click', () => showDesk(true));
document.getElementById('reader-lib-btn')?.addEventListener('click', () => {
  if (window.innerWidth <= 1024) {
    openLibrarySheet();
    return;
  }
  config.libCollapsed = !config.libCollapsed;
  applyWorkspaceLayout();
  writeMeta('config.json', config);
});
document.getElementById('reader-ai-btn')?.addEventListener('click', () => {
  if (window.innerWidth <= 1024) {
    openAiSage();
    return;
  }
  config.aiCollapsed = !config.aiCollapsed;
  applyWorkspaceLayout();
  writeMeta('config.json', config);
});
document.getElementById('reader-zen-btn')?.addEventListener('click', () => document.getElementById('toggle-zen-btn')?.click());

// Reader Theme Toggle (Parchment / Night Glass)
const readerThemeBtn = document.getElementById('reader-theme-btn');
readerThemeBtn.addEventListener('click', () => {
  const root = document.documentElement;
  const next = root.dataset.readerTheme === 'parchment' ? 'night' : 'parchment';
  root.dataset.readerTheme = next;
  readerThemeBtn.innerHTML = `<i data-lucide="${next === 'parchment' ? 'scroll-text' : 'moon'}" class="zy-ico"></i>`;
  refreshIcons();
  config.readerTheme = next;
  writeMeta('config.json', config);
});

// Zen Mode
document.getElementById('toggle-zen-btn').addEventListener('click', () => {
  if (isAppLocked()) {
    promptUnlockFromAction('True Fullscreen Zen PDF Mode is unlocked with your access key.');
    return;
  }
  const appEl = document.getElementById('ash-app');
  const entering = appEl.classList.toggle('zen-mode');
  if (entering) {
    document.documentElement.requestFullscreen?.().catch(() => {});
  } else if (document.fullscreenElement) {
    document.exitFullscreen?.().catch(() => {});
  }
});
document.addEventListener('fullscreenchange', () => {
  if (!document.fullscreenElement) {
    document.getElementById('ash-app')?.classList.remove('zen-mode');
  }
});

// Time of Day
const TOD_ORDER = [
  { id: 'dawn', icon: 'sunrise' },
  { id: 'day', icon: 'sun' },
  { id: 'dusk', icon: 'sunset' },
  { id: 'night', icon: 'moon' },
];
let currentTodIdx = 3;

function applyTod(tod) {
  const idx = TOD_ORDER.findIndex((x) => x.id === tod);
  if (idx >= 0) currentTodIdx = idx;
  document.querySelectorAll('[data-tod]').forEach((b) => b.classList.toggle('active', b.dataset.tod === tod));
  const cycleBtn = document.getElementById('tod-cycle-btn');
  if (cycleBtn) {
    cycleBtn.innerHTML = `<i data-lucide="${TOD_ORDER[currentTodIdx].icon}" class="zy-ico"></i>`;
    refreshIcons();
  }
  pendingTod = tod;
  forest?.setTimeOfDay(tod);
  if (tod !== config.tod) {
    config.tod = tod;
    writeMeta('config.json', config);
  }
  if (usingAutoAmbience && !config.ambientMuted) {
    sound.stopAll();
    startDefaultForestAmbience();
  }
}

document.querySelectorAll('[data-tod]').forEach((btn) => {
  btn.addEventListener('click', () => applyTod(btn.dataset.tod));
});
document.getElementById('tod-cycle-btn')?.addEventListener('click', () => {
  currentTodIdx = (currentTodIdx + 1) % TOD_ORDER.length;
  applyTod(TOD_ORDER[currentTodIdx].id);
});

// Soundboard Mixer (Tabletopy-style category grid)
let activeSoundCat = 'nature';
let customTracks = [];
let ambienceArmed = false;
let usingAutoAmbience = false;

const TOD_AMBIENCE = {
  dawn: { birds: 38, leaves: 30, wind: 22 },
  day: { river: 32, birds: 32, leaves: 28 },
  dusk: { crickets: 30, wind: 25, fire: 35 },
  night: { crickets: 28, frogs: 24, fire: 32 },
};

function syncAudioBtnState() {
  const st = sound.getState();
  const hasLive = Object.values(st.channels).some((c) => c.active);
  const audioBtn = document.getElementById('toggle-audio-btn');
  const muteBtn = document.getElementById('mute-audio-btn');
  if (audioBtn) audioBtn.classList.toggle('audio-live', hasLive);
  if (muteBtn) {
    muteBtn.classList.toggle('audio-live', hasLive);
    muteBtn.classList.toggle('audio-armed', ambienceArmed && !hasLive && !config.ambientMuted);
    muteBtn.innerHTML = `<i data-lucide="${hasLive ? 'volume-2' : 'volume-x'}" class="zy-ico"></i>`;
    muteBtn.title = hasLive ? 'Mute Forest Ambience' : (ambienceArmed && !config.ambientMuted ? 'Tap anywhere for Forest Ambience' : 'Play Forest Ambience');
    refreshIcons();
  }
}

async function startDefaultForestAmbience() {
  usingAutoAmbience = true;
  const preset = TOD_AMBIENCE[config.tod || 'night'] || TOD_AMBIENCE.night;
  for (const [id, vol] of Object.entries(preset)) {
    await sound.setChannel(id, true, vol);
  }
  syncRainVisual();
  syncAudioBtnState();
  renderSoundboard();
}

function armForestAmbience() {
  if (config.ambientMuted || ambienceArmed) return;
  ambienceArmed = true;
  syncAudioBtnState();
  const unlock = async (e) => {
    window.removeEventListener('pointerdown', unlock);
    window.removeEventListener('keydown', unlock);
    ambienceArmed = false;
    if (config.ambientMuted) {
      syncAudioBtnState();
      return;
    }
    if (e?.target?.closest?.('#mute-audio-btn, #stop-all-audio-btn')) {
      syncAudioBtnState();
      return;
    }
    const hasLive = Object.values(sound.getState().channels).some((c) => c.active);
    if (!hasLive) {
      await startDefaultForestAmbience();
    } else {
      syncAudioBtnState();
    }
  };
  window.addEventListener('pointerdown', unlock, { once: true, passive: true });
  window.addEventListener('keydown', unlock, { once: true, passive: true });
}

function syncRainVisual() {
  const st = sound.getState();
  const rainCh = st.channels.rain;
  const roofCh = st.channels.rain_roof;
  const rVol = Math.max(rainCh?.active ? rainCh.vol : 0, roofCh?.active ? roofCh.vol : 0);
  pendingRain = rVol / 100;
  pendingWind = (st.channels.wind?.active ? st.channels.wind.vol : 15) / 100;
  pendingFire = (st.channels.fire?.active ? st.channels.fire.vol : 0) / 100;
  forest?.setRainIntensity(pendingRain);
  forest?.setWindIntensity?.(pendingWind);
  forest?.setFireIntensity?.(pendingFire);
}

function renderSoundboard() {
  const grid = document.getElementById('sound-grid');
  if (!grid) return;
  const st = sound.getState();
  const builtinItems = SOUND_CATALOG.filter((s) => s.cat === activeSoundCat);
  const items = activeSoundCat === 'music'
    ? [...builtinItems, ...customTracks.map((t) => ({ id: t.id, cat: 'music', icon: 'music-2', label: t.label, custom: true }))]
    : builtinItems;

  const uploadHeader = activeSoundCat === 'music'
    ? `<div class="ash-sound-upload-row">
         <button type="button" class="ash-chip" id="custom-audio-add-btn" ${customTracks.length >= 10 ? 'disabled' : ''}>
           <i data-lucide="plus" class="zy-ico"></i> Add Music (${customTracks.length}/10)
         </button>
         <input type="file" id="custom-audio-upload" accept="audio/*" hidden />
       </div>`
    : '';

  grid.innerHTML = uploadHeader + items.map((s) => {
    if (s.oneShot) {
      return `
        <button type="button" class="ash-sound-tile" data-oneshot="${s.id}">
          <span class="tile-icon"><i data-lucide="${s.icon}" class="zy-ico"></i></span>
          <span class="tile-label">${escapeHtml(s.label)}</span>
        </button>
      `;
    }
    const ch = st.channels[s.id] || { active: false, vol: 40 };
    return `
      <div class="ash-sound-tile ${ch.active ? 'active' : ''}" data-tile="${s.id}" role="button" tabindex="0">
        ${s.custom ? `<button type="button" class="ash-tile-del" data-del-audio="${s.id}" title="Remove track" aria-label="Remove ${escapeHtml(s.label)}">✕</button>` : ''}
        <span class="tile-icon"><i data-lucide="${s.icon}" class="zy-ico"></i></span>
        <span class="tile-label">${escapeHtml(s.label)}</span>
        ${ch.active ? `<input type="range" min="0" max="100" value="${ch.vol}" data-tvol="${s.id}" aria-label="${escapeHtml(s.label)} volume" />` : ''}
      </div>
    `;
  }).join('');
  refreshIcons();

  document.getElementById('custom-audio-add-btn')?.addEventListener('click', () => {
    if (customTracks.length >= 10) {
      toast('Maximum of 10 custom tracks reached.');
      return;
    }
    document.getElementById('custom-audio-upload')?.click();
  });

  document.getElementById('custom-audio-upload')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (customTracks.length >= 10) {
      toast('Maximum of 10 custom tracks reached.');
      return;
    }
    try {
      const buf = await file.arrayBuffer();
      const id = `custom_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const label = file.name.replace(/\.[^.]+$/, '').slice(0, 28) || 'Custom Track';
      await writeAudioBytes(id, new Uint8Array(buf));
      customTracks.push({ id, label });
      await writeMeta('custom_audio.json', customTracks);
      sound.registerCustomTrack(id, () => readAudioBlob(id));
      renderSoundboard();
      toast(`Added "${label}" to Music.`);
    } catch (err) {
      toast(err.message || 'Failed to save audio track.');
    }
  });

  grid.querySelectorAll('[data-del-audio]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = btn.dataset.delAudio;
      const track = customTracks.find((t) => t.id === id);
      if (!track) return;
      if (!(await confirmDelete(`Remove "${track.label}" from Ashram Music?`))) return;
      sound.unregisterCustomTrack(id);
      await deleteAudioBytes(id);
      customTracks = customTracks.filter((t) => t.id !== id);
      await writeMeta('custom_audio.json', customTracks);
      renderSoundboard();
      toast(`Removed "${track.label}".`);
    });
  });

  grid.querySelectorAll('[data-oneshot]').forEach((btn) => {
    btn.addEventListener('click', () => sound.playOneShot(btn.dataset.oneshot));
  });

  grid.querySelectorAll('[data-tile]').forEach((tile) => {
    tile.addEventListener('click', async (e) => {
      if (e.target.matches('input[type="range"]') || e.target.closest('[data-del-audio]')) return;
      usingAutoAmbience = false;
      const active = await sound.toggleChannel(tile.dataset.tile);
      if (active && config.ambientMuted) {
        config.ambientMuted = false;
        writeMeta('config.json', config);
      }
      syncRainVisual();
      syncAudioBtnState();
      renderSoundboard();
    });
  });

  grid.querySelectorAll('[data-tvol]').forEach((slider) => {
    slider.addEventListener('input', () => {
      sound.setVolume(slider.dataset.tvol, Number(slider.value));
      syncRainVisual();
    });
  });

  const loadMixBtn = document.getElementById('load-mix-btn');
  if (loadMixBtn) loadMixBtn.hidden = !config.customMix;
}

document.querySelectorAll('[data-scat]').forEach((btn) => {
  btn.addEventListener('click', () => {
    activeSoundCat = btn.dataset.scat;
    document.querySelectorAll('[data-scat]').forEach((b) => b.classList.toggle('active', b.dataset.scat === activeSoundCat));
    renderSoundboard();
  });
});

document.getElementById('vol-master')?.addEventListener('input', (e) => {
  const v = Number(e.target.value);
  document.getElementById('val-master').textContent = `${v}%`;
  sound.setVolume('master', v);
});

const PRESETS = {
  monsoon: { rain: 75, thunder: 40, wind: 45 },
  lantern: { fire: 70, crickets: 35, pad: 35 },
  dawn: { birds: 60, wind: 35, chimes: 45 },
  ocean: { ocean: 75, wind: 30, binaural: 25 },
};

document.querySelectorAll('[data-preset]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const p = PRESETS[btn.dataset.preset];
    if (!p) return;
    usingAutoAmbience = false;
    sound.stopAll();
    for (const [id, vol] of Object.entries(p)) {
      await sound.setChannel(id, true, vol);
    }
    if (config.ambientMuted) {
      config.ambientMuted = false;
      writeMeta('config.json', config);
    }
    syncRainVisual();
    syncAudioBtnState();
    renderSoundboard();
  });
});

document.getElementById('stop-all-audio-btn')?.addEventListener('click', async () => {
  usingAutoAmbience = false;
  sound.stopAll();
  config.ambientMuted = true;
  await writeMeta('config.json', config);
  syncRainVisual();
  syncAudioBtnState();
  renderSoundboard();
});

document.getElementById('mute-audio-btn')?.addEventListener('click', async () => {
  if (isAppLocked()) {
    promptUnlockFromAction('30-Sound Forest Ambience Mixer is unlocked with your access key.');
    return;
  }
  const hasLive = Object.values(sound.getState().channels).some((c) => c.active);
  if (hasLive) {
    usingAutoAmbience = false;
    sound.stopAll();
    config.ambientMuted = true;
    await writeMeta('config.json', config);
    syncRainVisual();
    syncAudioBtnState();
    renderSoundboard();
    toast('Forest ambience muted.');
  } else {
    config.ambientMuted = false;
    await writeMeta('config.json', config);
    await startDefaultForestAmbience();
    toast('Forest ambience on.');
  }
});

document.getElementById('save-mix-btn')?.addEventListener('click', async () => {
  config.customMix = sound.getState();
  await writeMeta('config.json', config);
  renderSoundboard();
  toast('Custom sound mix saved to OPFS.');
});

document.getElementById('load-mix-btn')?.addEventListener('click', async () => {
  if (!config.customMix) return;
  sound.stopAll();
  if (typeof config.customMix.master === 'number') {
    sound.setVolume('master', config.customMix.master);
    document.getElementById('vol-master').value = config.customMix.master;
    document.getElementById('val-master').textContent = `${config.customMix.master}%`;
  }
  for (const [id, ch] of Object.entries(config.customMix.channels || {})) {
    if (ch.active) await sound.setChannel(id, true, ch.vol);
  }
  syncRainVisual();
  renderSoundboard();
  toast('Loaded your OPFS mix.');
});

document.getElementById('bowl-btn').addEventListener('click', () => {
  if (isAppLocked()) {
    promptUnlockFromAction('Soundboard & Singing Bowl are unlocked with your access key.');
    return;
  }
  sound.playOneShot('bowl');
});

// Pomodoro Timer
function renderTimer() {
  const m = Math.floor(timerSecs / 60);
  const s = timerSecs % 60;
  const txt = `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  document.getElementById('timer-display').textContent = txt;
  const rDisp = document.getElementById('reader-timer-display');
  if (rDisp) rDisp.textContent = txt;
  const dDisp = document.getElementById('dash-focus-val');
  if (dDisp) dDisp.textContent = txt;
}
function setTimerBtnIcon(name) {
  ['timer-toggle', 'reader-timer-toggle'].forEach((id) => {
    const btn = document.getElementById(id);
    if (btn) btn.innerHTML = `<i data-lucide="${name}" class="zy-ico"></i>`;
  });
  refreshIcons();
}

document.getElementById('reader-timer-toggle')?.addEventListener('click', () => {
  document.getElementById('timer-toggle')?.click();
});

document.getElementById('timer-toggle').addEventListener('click', () => {
  if (timerInterval) {
    clearInterval(timerInterval);
    timerInterval = null;
    setTimerBtnIcon('play');
  } else {
    setTimerBtnIcon('pause');
    timerInterval = setInterval(() => {
      timerSecs -= 1;
      renderTimer();
      if (timerSecs <= 0) {
        clearInterval(timerInterval);
        timerInterval = null;
        setTimerBtnIcon('play');
        sound.playOneShot('bowl');
        config.focusedMins = (config.focusedMins || 0) + (config.focusMins || 25);
        writeMeta('config.json', config);
        renderGoals();
        toast('Focus session complete. Singing bowl rung.');
        timerSecs = (config.focusMins || 25) * 60;
        renderTimer();
      }
    }, 1000);
  }
});
document.getElementById('timer-reset').addEventListener('click', () => {
  clearInterval(timerInterval);
  timerInterval = null;
  setTimerBtnIcon('play');
  timerSecs = (config.focusMins || 25) * 60;
  renderTimer();
});

// Separate Soundscape Dialog & AI Sage Sheet/Panel
const libraryPanel = document.getElementById('library-panel');
const aiPanel = document.getElementById('ai-panel');
const sheetBackdrop = document.getElementById('sheet-backdrop');
const audioModal = document.getElementById('audio-modal');

function closeSheets() {
  libraryPanel.classList.remove('sheet-open');
  aiPanel.classList.remove('sheet-open');
  sheetBackdrop.hidden = true;
}

function openLibrarySheet() {
  aiPanel.classList.remove('sheet-open');
  libraryPanel.classList.add('sheet-open');
  sheetBackdrop.hidden = false;
}

function openAiSage() {
  if (window.innerWidth <= 1024) {
    libraryPanel.classList.remove('sheet-open');
    aiPanel.classList.add('sheet-open');
    sheetBackdrop.hidden = false;
  } else if (config.aiCollapsed) {
    config.aiCollapsed = false;
    applyWorkspaceLayout();
    writeMeta('config.json', config);
  }
  setTimeout(() => document.getElementById('ai-input')?.focus(), 50);
}

document.getElementById('toggle-library-btn').addEventListener('click', openLibrarySheet);
document.getElementById('fab-ai-sage')?.addEventListener('click', () => {
  if (isAppLocked()) {
    promptUnlockFromAction('AI Sage (Exam Qs, Hinglish & Summaries) is unlocked with your access key.');
    return;
  }
  openAiSage();
});
document.getElementById('close-library-btn').addEventListener('click', closeSheets);
document.getElementById('close-ai-btn')?.addEventListener('click', closeSheets);
sheetBackdrop.addEventListener('click', closeSheets);

document.getElementById('toggle-audio-btn')?.addEventListener('click', () => {
  if (isAppLocked()) {
    promptUnlockFromAction('30-Sound Forest Ambience Mixer is unlocked with your access key.');
    return;
  }
  audioModal.showModal();
});
document.getElementById('close-audio-btn')?.addEventListener('click', () => audioModal.close());
audioModal?.addEventListener('click', (e) => {
  if (e.target === audioModal) audioModal.close();
});

// AI Sage Chat
const SAGE_WELCOME = 'Peace, traveler. Open any PDF, Markdown, or DOCX scroll — I read the page currently open on your screen.';

function getChatKey(docId = activeDocId) {
  return docId || '_default';
}

function setAiModelBadge(modelUsed = '') {
  const badge = document.getElementById('ai-model-badge');
  if (!badge) return;
  const short = String(modelUsed || '').split('/').pop().replace(/:free$/, '');
  badge.textContent = short;
  badge.title = modelUsed || '';
  badge.hidden = !short;
}

function setQuoteChip(quote = '') {
  pendingQuote = String(quote || '').trim();
  const chip = document.getElementById('ai-quote-chip');
  const txt = document.getElementById('ai-quote-text');
  const inp = document.getElementById('ai-input');
  if (txt) txt.textContent = pendingQuote ? `Quote: "${pendingQuote}"` : '';
  if (chip) chip.hidden = !pendingQuote;
  if (inp) inp.required = !pendingQuote;
  if (pendingQuote && inp) inp.focus();
}

function buildMsgFooterHtml(modelUsed = '') {
  return `
    <div class="ash-msg-foot">
      <span class="ash-msg-model">${modelUsed ? `— ${escapeHtml(modelUsed)}` : ''}</span>
      <span class="ash-msg-actions">
        <button type="button" class="ash-msg-act-btn" data-msg-act="copy" title="Copy reply"><i data-lucide="copy" class="zy-ico"></i> Copy</button>
        <button type="button" class="ash-msg-act-btn" data-msg-act="note" title="Save to Notes"><i data-lucide="bookmark" class="zy-ico"></i> Note</button>
      </span>
    </div>
  `;
}

function appendChatMsg(role, text, modelUsed = '', withActions = true) {
  const box = document.getElementById('ai-chat-box');
  const div = document.createElement('div');
  const targetDocId = activeDocId;
  div.className = `ash-msg ${role}`;
  div.dataset.rawText = text;
  if (role === 'assistant') {
    div.classList.add('ash-msg-md');
    div.textContent = text;
    renderMarkdownSafely(text).then((html) => {
      if (activeDocId !== targetDocId) return;
      div.innerHTML = html + (withActions ? buildMsgFooterHtml(modelUsed) : '');
      refreshIcons();
      box.scrollTop = box.scrollHeight;
    });
  } else {
    div.textContent = text;
  }
  box.appendChild(div);
  box.scrollTop = box.scrollHeight;
  return div;
}

function saveDocChat() {
  chatsByDoc[getChatKey()] = chatHistory.slice(-30);
  writeMeta('chats.json', chatsByDoc);
}

function loadDocChat(docId = activeDocId) {
  const box = document.getElementById('ai-chat-box');
  if (!box) return;
  box.innerHTML = '';
  const saved = chatsByDoc[getChatKey(docId)];
  chatHistory = Array.isArray(saved) ? saved.map((m) => ({ ...m })) : [];
  if (!chatHistory.length) {
    appendChatMsg('assistant', SAGE_WELCOME, '', false);
    setAiModelBadge('');
    return;
  }
  let lastModel = '';
  for (const m of chatHistory) {
    if (m.modelUsed) lastModel = m.modelUsed;
    appendChatMsg(m.role, m.content, m.modelUsed || '', m.role === 'assistant');
  }
  setAiModelBadge(lastModel);
}

function extractFollowups(text = '') {
  const src = String(text || '');
  const fullMatch = src.match(/\n?<<FOLLOWUPS:\s*([\s\S]*?)>>\s*$/i);
  let followups = [];
  if (fullMatch) {
    followups = fullMatch[1]
      .split('|')
      .map((s) => s.trim().replace(/^["']|["']$/g, '').trim())
      .filter(Boolean)
      .slice(0, 3);
  }
  const cleanText = src.replace(/\n?<<FOLLOWUPS:[\s\S]*$/i, '').trimEnd();
  return { cleanText, followups };
}

function buildFollowupsHtml(followups = []) {
  if (!followups.length) return '';
  return `<div class="ash-followups">${followups
    .map((q) => `<button type="button" class="ash-followup-chip" data-followup="${escapeHtml(q)}">${escapeHtml(q)}</button>`)
    .join('')}</div>`;
}

function syncAiLangBtn() {
  const btn = document.getElementById('ai-lang-btn');
  if (!btn) return;
  const isHinglish = config.aiLang === 'hinglish';
  btn.textContent = isHinglish ? 'Hinglish' : 'EN';
  btn.classList.toggle('active', isHinglish);
}

function setAiBusyState(busy) {
  aiBusy = busy;
  const sendBtn = document.getElementById('ai-send-btn');
  if (sendBtn) {
    sendBtn.disabled = false;
    sendBtn.type = busy ? 'button' : 'submit';
    sendBtn.textContent = busy ? 'Stop' : 'Ask';
  }
  ['ai-summarize-btn', 'ai-keytakeaways-btn', 'ai-examqs-btn', 'explain-selection-btn'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.disabled = busy;
  });
}

async function runSage(prompt) {
  if (isAppLocked()) {
    promptUnlockFromAction('AI Sage (Exam Qs, Hinglish & Summaries) is unlocked with your access key.');
    return;
  }
  if (aiBusy) return;
  const targetDocId = activeDocId;
  const docMeta = library.find((d) => d.id === targetDocId);
  const docTitle = docMeta ? docMeta.name : 'Ashram Scroll';
  const docText = (await activeReaderHandle?.getVisibleText?.()) || activeReaderHandle?.extractedText || '';
  if (activeDocId !== targetDocId) return;
  if (!activeReaderHandle && !docText) {
    toast('Open a document first before asking AI Sage.');
    return;
  }
  const viewLabel = activeReaderHandle?.getViewKey?.() || '';

  openAiSage();
  const box = document.getElementById('ai-chat-box');
  box.querySelectorAll('.ash-followups').forEach((el) => el.remove());
  if (!chatHistory.length && box.children.length === 1) box.innerHTML = '';

  const historySnapshot = chatHistory.map(({ role, content }) => ({ role, content }));
  appendChatMsg('user', prompt);
  setAiBusyState(true);

  const msgEl = document.createElement('div');
  msgEl.className = 'ash-msg assistant ash-msg-md ash-msg-thinking';
  msgEl.innerHTML = '<span class="ash-typing-dots"><span></span><span></span><span></span></span><span>Contemplating…</span>';
  box.appendChild(msgEl);
  box.scrollTop = box.scrollHeight;

  aiAbortController = new AbortController();
  let streamBuf = '';
  let streamModel = '';
  let lastRenderAt = 0;
  let renderTimer = null;
  let renderInFlight = false;

  const paintStream = async () => {
    if (renderInFlight || !streamBuf || activeDocId !== targetDocId) return;
    renderInFlight = true;
    try {
      const { cleanText } = extractFollowups(streamBuf);
      const html = await renderMarkdownSafely(closeOpenMarkdownFences(cleanText));
      if (activeDocId !== targetDocId) return;
      msgEl.classList.remove('ash-msg-thinking');
      msgEl.innerHTML = html;
      box.scrollTop = box.scrollHeight;
    } finally {
      renderInFlight = false;
      lastRenderAt = performance.now();
    }
  };

  try {
    const res = await askAshramSage(config, {
      docTitle,
      docText,
      viewLabel,
      history: historySnapshot,
      prompt,
      stream: true,
      signal: aiAbortController.signal,
      onToken: (_delta, full, modelUsed) => {
        if (activeDocId !== targetDocId) return;
        streamBuf = full;
        streamModel = modelUsed;
        if (modelUsed) setAiModelBadge(modelUsed);
        const elapsed = performance.now() - lastRenderAt;
        if (elapsed >= 80) {
          clearTimeout(renderTimer);
          renderTimer = null;
          paintStream();
        } else if (!renderTimer) {
          renderTimer = setTimeout(() => {
            renderTimer = null;
            paintStream();
          }, 80 - elapsed);
        }
      },
    });
    clearTimeout(renderTimer);
    if (activeDocId !== targetDocId) return;
    const { cleanText, followups } = extractFollowups(res.content);
    msgEl.classList.remove('ash-msg-thinking');
    msgEl.dataset.rawText = cleanText;
    msgEl.innerHTML = (await renderMarkdownSafely(cleanText)) + buildMsgFooterHtml(res.modelUsed) + buildFollowupsHtml(followups);
    if (activeDocId !== targetDocId) return;
    refreshIcons();
    setAiModelBadge(res.modelUsed);
    chatHistory.push({ role: 'user', content: prompt });
    chatHistory.push({ role: 'assistant', content: cleanText, modelUsed: res.modelUsed });
    saveDocChat();
    box.scrollTop = box.scrollHeight;
  } catch (err) {
    clearTimeout(renderTimer);
    if (activeDocId !== targetDocId) return;
    if (err.name === 'AbortError') {
      if (streamBuf) {
        const { cleanText } = extractFollowups(streamBuf);
        msgEl.classList.remove('ash-msg-thinking');
        msgEl.dataset.rawText = cleanText;
        msgEl.innerHTML = (await renderMarkdownSafely(closeOpenMarkdownFences(cleanText))) + buildMsgFooterHtml(streamModel || 'stopped');
        if (activeDocId !== targetDocId) return;
        refreshIcons();
        chatHistory.push({ role: 'user', content: prompt });
        chatHistory.push({ role: 'assistant', content: cleanText, modelUsed: streamModel || 'stopped' });
        saveDocChat();
      } else {
        msgEl.remove();
      }
      toast('Generation stopped.');
    } else {
      msgEl.remove();
      appendChatMsg('assistant', err.message, '', false);
      toast(err.message);
    }
  } finally {
    aiAbortController = null;
    setAiBusyState(false);
  }
}

document.getElementById('ai-send-btn')?.addEventListener('click', () => {
  if (aiBusy && aiAbortController) {
    aiAbortController.abort();
  }
});

document.getElementById('ai-clear-btn')?.addEventListener('click', async () => {
  if (!chatHistory.length && !aiBusy) return;
  if (!(await confirmDelete('Clear Chat?', 'Remove all AI Sage messages for this book?'))) return;
  if (aiAbortController) aiAbortController.abort();
  delete chatsByDoc[getChatKey()];
  writeMeta('chats.json', chatsByDoc);
  loadDocChat(activeDocId);
  toast('Chat cleared.');
});

document.getElementById('ai-quote-clear')?.addEventListener('click', () => setQuoteChip(''));

const aiInputEl = document.getElementById('ai-input');
if (aiInputEl) {
  const autoResizeAiInput = () => {
    aiInputEl.style.height = 'auto';
    aiInputEl.style.height = `${Math.min(aiInputEl.scrollHeight, 110)}px`;
  };
  aiInputEl.addEventListener('input', autoResizeAiInput);
  aiInputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      document.getElementById('ai-chat-form')?.requestSubmit();
    }
  });
}

document.getElementById('ai-chat-form').addEventListener('submit', (e) => {
  e.preventDefault();
  if (aiBusy) return;
  const q = (aiInputEl?.value || '').trim();
  if (!q && !pendingQuote) return;
  const fullPrompt = pendingQuote
    ? `${q || 'Explain this passage clearly:'}\n\n"${pendingQuote}"`
    : q;
  if (aiInputEl) {
    aiInputEl.value = '';
    aiInputEl.style.height = 'auto';
  }
  setQuoteChip('');
  runSage(fullPrompt);
});

async function copyTextWithFeedback(text, btn, doneLabel = 'Copied') {
  try {
    await navigator.clipboard.writeText(text);
    const prev = btn.innerHTML;
    btn.textContent = doneLabel;
    setTimeout(() => { btn.innerHTML = prev; refreshIcons(); }, 1200);
  } catch {
    toast('Clipboard permission denied.');
  }
}

['ai-chat-box', 'doc-content', 'study-modal-body'].forEach((id) => {
  document.getElementById(id)?.addEventListener('click', (e) => {
    const codeBtn = e.target.closest('.ash-code-copy');
    if (codeBtn) {
      const code = codeBtn.closest('.ash-code-block')?.querySelector('pre code')?.textContent || '';
      copyTextWithFeedback(code, codeBtn);
      return;
    }
    const followupBtn = e.target.closest('.ash-followup-chip');
    if (followupBtn) {
      const q = followupBtn.dataset.followup || '';
      followupBtn.closest('.ash-followups')?.remove();
      if (q) runSage(q);
      return;
    }
    const actBtn = e.target.closest('[data-msg-act]');
    if (!actBtn) return;
    const raw = actBtn.closest('.ash-msg')?.dataset.rawText || '';
    if (!raw) return;
    if (actBtn.dataset.msgAct === 'copy') {
      copyTextWithFeedback(raw, actBtn);
    } else if (actBtn.dataset.msgAct === 'note') {
      const docMeta = library.find((d) => d.id === activeDocId);
      notes.unshift({
        id: `note_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        docId: activeDocId || '',
        docName: docMeta?.name || 'AI Sage',
        quote: raw.slice(0, 2000),
        ts: Date.now(),
      });
      writeMeta('notes.json', notes);
      renderNotes();
      renderDesk();
      toast('Saved AI reply to Notes.');
    }
  });
});

document.getElementById('ai-summarize-btn').addEventListener('click', () => {
  runSage('Create crisp, exam-ready notes for the current page with two sections: **Key Points** (concise bullets) and **Definitions & Formulas** (exact terms/equations shown on this page, or "None on this page" if absent).');
});
document.getElementById('ai-keytakeaways-btn').addEventListener('click', () => {
  runSage('Extract the 5 highest-yield exam takeaways from the current page as crisp bullets, including any key definitions, dates, or formulas.');
});
document.getElementById('ai-examqs-btn')?.addEventListener('click', () => {
  runSage('Act as a CBSE Class 10 Board Examiner. Based strictly on this visible page, give: 1) Two likely Board Exam questions (short/3-mark or Assertion-Reason), 2) Crisp marking-scheme bullet answers with key terms, 3) One common mistake students lose marks on.');
});
document.getElementById('ai-lang-btn')?.addEventListener('click', async () => {
  config.aiLang = config.aiLang === 'hinglish' ? 'en' : 'hinglish';
  syncAiLangBtn();
  await writeMeta('config.json', config);
  toast(config.aiLang === 'hinglish' ? 'AI Sage switched to Hinglish.' : 'AI Sage switched to English.');
});
document.getElementById('explain-selection-btn').addEventListener('click', () => {
  const sel = window.getSelection()?.toString().trim();
  if (!sel) {
    toast('Highlight some text in the reader first, or ask in AI Sage.');
    return;
  }
  openAiSage();
  setQuoteChip(sel.slice(0, 1500));
});

// Left Panel Tabs (Books / Notes / Goals)
document.querySelectorAll('[data-ltab]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const tab = btn.dataset.ltab;
    document.querySelectorAll('[data-ltab]').forEach((b) => b.classList.toggle('active', b.dataset.ltab === tab));
    ['books', 'notes', 'goals'].forEach((t) => {
      document.getElementById(`ltab-${t}`).hidden = t !== tab;
    });
  });
});

// Notes & Highlighter (OPFS)
function renderNotes() {
  const el = document.getElementById('notes-list');
  if (!el) return;
  if (!notes.length) {
    el.innerHTML = '<p class="ash-muted">Select text in the reader and tap Note to save highlights.</p>';
    return;
  }
  el.innerHTML = notes.map((n) => {
    const body = n.quote ?? n.text ?? '';
    return `
    <div class="ash-doc-item" style="align-items:flex-start">
      <div style="min-width:0;flex:1">
        <small>${escapeHtml(n.docName || 'Note')}</small>
        <div style="font-size:0.78rem;margin-top:2px;line-height:1.4">${escapeHtml(body.slice(0, 140))}${body.length > 140 ? '…' : ''}</div>
      </div>
      <button class="ash-doc-del" data-del-note="${n.id}" title="Delete note">✕</button>
    </div>
  `;
  }).join('');
  el.querySelectorAll('[data-del-note]').forEach((b) => {
    b.addEventListener('click', async () => {
      const item = notes.find((x) => x.id === b.dataset.delNote);
      const body = item?.quote ?? item?.text ?? '';
      if (!(await confirmDelete('Remove Note?', `"${body.slice(0, 80)}${body.length > 80 ? '…' : ''}"`))) return;
      notes = notes.filter((x) => x.id !== b.dataset.delNote);
      await writeMeta('notes.json', notes);
      renderNotes();
    });
  });
}

document.getElementById('save-note-btn').addEventListener('click', async () => {
  const sel = window.getSelection()?.toString().trim();
  if (!sel) {
    toast('Highlight some text first to save a note.');
    return;
  }
  const docMeta = library.find((d) => d.id === activeDocId);
  notes.unshift({
    id: `note_${Date.now()}`,
    docId: activeDocId,
    docName: docMeta?.name || 'Scroll',
    quote: sel.slice(0, 2000),
    ts: Date.now(),
  });
  await writeMeta('notes.json', notes);
  renderNotes();
  toast('Highlight saved to OPFS Notes.');
});

document.getElementById('export-notes-btn').addEventListener('click', () => {
  if (!notes.length) {
    toast('No notes to export yet.');
    return;
  }
  const md = `# Zyrra Ashram Study Notes\n\n` + notes.map((n) => `### ${n.docName || 'Note'}\n> ${n.quote ?? n.text ?? ''}\n`).join('\n');
  const blob = new Blob([md], { type: 'text/markdown' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `zyrra-notes-${new Date().toISOString().slice(0, 10)}.md`;
  a.click();
  URL.revokeObjectURL(url);
});

// Session Goals (OPFS)
function renderGoals() {
  const badge = document.getElementById('focus-mins-badge');
  if (badge) {
    badge.innerHTML = `<i data-lucide="clock" class="zy-ico"></i> ${config.focusedMins || 0} mins focused`;
    refreshIcons();
  }
  const el = document.getElementById('goals-list');
  if (!el) return;
  if (!goals.length) {
    el.innerHTML = '<p class="ash-muted">Add 1–3 focus goals for this study session.</p>';
    return;
  }
  el.innerHTML = goals.map((g) => `
    <div class="ash-doc-item">
      <label style="display:flex;align-items:center;gap:7px;flex:1;min-width:0;cursor:pointer">
        <input type="checkbox" data-toggle-goal="${g.id}" ${g.done ? 'checked' : ''} />
        <span style="${g.done ? 'text-decoration:line-through;opacity:0.6' : ''}">${escapeHtml(g.text)}</span>
      </label>
      <button class="ash-doc-del" data-del-goal="${g.id}">✕</button>
    </div>
  `).join('');
  el.querySelectorAll('[data-toggle-goal]').forEach((cb) => {
    cb.addEventListener('change', async () => {
      const item = goals.find((x) => x.id === cb.dataset.toggleGoal);
      if (item) item.done = cb.checked;
      await writeMeta('goals.json', goals);
      renderGoals();
    });
  });
  el.querySelectorAll('[data-del-goal]').forEach((b) => {
    b.addEventListener('click', async () => {
      const item = goals.find((x) => x.id === b.dataset.delGoal);
      if (!(await confirmDelete('Remove Goal?', `Delete "${item?.text || 'this goal'}"?`))) return;
      goals = goals.filter((x) => x.id !== b.dataset.delGoal);
      await writeMeta('goals.json', goals);
      renderGoals();
    });
  });
}

document.getElementById('goal-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const inp = document.getElementById('goal-input');
  const text = inp.value.trim();
  if (!text) return;
  inp.value = '';
  goals.unshift({ id: `g_${Date.now()}`, text, done: false });
  await writeMeta('goals.json', goals);
  renderGoals();
});

// TOC Modal
const tocModal = document.getElementById('toc-modal');
document.getElementById('toc-btn').addEventListener('click', () => {
  const toc = activeReaderHandle?.toc || [];
  const list = document.getElementById('toc-list');
  list.innerHTML = toc.map((t) => `
    <button class="ash-doc-item" data-toc-page="${t.page}">
      <span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(t.title)}</span>
      <small>p.${t.page}</small>
    </button>
  `).join('');
  list.querySelectorAll('[data-toc-page]').forEach((b) => {
    b.addEventListener('click', async () => {
      await activeReaderHandle?.goToPage?.(Number(b.dataset.tocPage));
      tocModal.close();
    });
  });
  tocModal.showModal();
});
document.getElementById('close-toc-btn').addEventListener('click', () => tocModal.close());

// 4-7-8 Breathing Reset Modal
const breatheModal = document.getElementById('breathe-modal');
let breatheTimer = null;
function stopBreathing() {
  clearTimeout(breatheTimer);
  breatheTimer = null;
}
function runBreathCycle() {
  const orb = document.getElementById('breathe-orb');
  if (!breatheModal.open) return;
  orb.textContent = 'Inhale (4s)';
  orb.classList.add('expand');
  breatheTimer = setTimeout(() => {
    if (!breatheModal.open) return;
    orb.textContent = 'Hold (7s)';
    breatheTimer = setTimeout(() => {
      if (!breatheModal.open) return;
      orb.textContent = 'Exhale (8s)';
      orb.classList.remove('expand');
      breatheTimer = setTimeout(runBreathCycle, 8000);
    }, 7000);
  }, 4000);
}
document.getElementById('open-breathe-btn').addEventListener('click', () => {
  breatheModal.showModal();
  runBreathCycle();
});
document.getElementById('close-breathe-btn').addEventListener('click', () => {
  stopBreathing();
  breatheModal.close();
});
breatheModal.addEventListener('close', stopBreathing);

// Interactive Flashcards & Quick Quiz Modal
const studyModal = document.getElementById('study-modal');
document.getElementById('close-study-btn').addEventListener('click', () => studyModal.close());

function openFlashcardsViewer(title, cards) {
  const titleEl = document.getElementById('study-modal-title');
  titleEl.innerHTML = `<i data-lucide="layers" class="zy-ico"></i> Flashcards · ${escapeHtml(title)}`;
  refreshIcons();
  const body = document.getElementById('study-modal-body');
  let idx = 0;
  let flipped = false;
  const draw = async () => {
    const c = cards[idx];
    const sideHtml = await renderMarkdownSafely(flipped ? c.back : c.front);
    body.innerHTML = `
      <div class="ash-flashcard ash-msg-md" id="fc-card">${sideHtml}</div>
      <div style="display:flex;justify-content:space-between;align-items:center;margin-top:10px">
        <button class="ash-btn-ghost" id="fc-prev" ${idx === 0 ? 'disabled' : ''}>← Prev</button>
        <span class="ash-muted">${idx + 1} / ${cards.length} (tap card to flip)</span>
        <button class="ash-btn-ghost" id="fc-next" ${idx + 1 >= cards.length ? 'disabled' : ''}>Next →</button>
      </div>
    `;
    body.querySelector('#fc-card').addEventListener('click', () => { flipped = !flipped; draw(); });
    body.querySelector('#fc-prev').addEventListener('click', () => { if (idx > 0) { idx--; flipped = false; draw(); } });
    body.querySelector('#fc-next').addEventListener('click', () => { if (idx + 1 < cards.length) { idx++; flipped = false; draw(); } });
  };
  draw();
  if (!studyModal.open) studyModal.showModal();
}

function openQuizViewer(title, questions) {
  const titleEl = document.getElementById('study-modal-title');
  titleEl.innerHTML = `<i data-lucide="help-circle" class="zy-ico"></i> Quick Quiz · ${escapeHtml(title)}`;
  refreshIcons();
  const body = document.getElementById('study-modal-body');
  let idx = 0;
  let chosen = null;
  let score = 0;
  const draw = async () => {
    const q = questions[idx];
    const qHtml = await renderMarkdownSafely(q.q);
    const optHtmls = await Promise.all(q.options.map((o) => renderMarkdownSafely(o)));
    const explainHtml = chosen !== null && q.explain ? await renderMarkdownSafely(q.explain) : '';
    body.innerHTML = `
      <div class="ash-msg-md" style="margin:0 0 8px;font-weight:600">Q${idx + 1}/${questions.length}. ${qHtml}</div>
      <div style="display:flex;flex-direction:column;gap:6px">
        ${optHtmls.map((oHtml, i) => {
          let cls = 'ash-quiz-opt ash-msg-md';
          if (chosen !== null) {
            if (i === q.answer) cls += ' correct';
            else if (i === chosen) cls += ' wrong';
          }
          return `<button class="${cls}" data-qopt="${i}" ${chosen !== null ? 'disabled' : ''}>${String.fromCharCode(65 + i)}. ${oHtml}</button>`;
        }).join('')}
      </div>
      ${explainHtml ? `<div class="ash-muted ash-msg-md" style="margin-top:8px">${explainHtml}</div>` : ''}
      <div style="display:flex;justify-content:space-between;align-items:center;margin-top:10px">
        <span class="ash-muted">Score: ${score} / ${questions.length}</span>
        <button class="ash-btn-amber" id="qz-next" ${chosen === null ? 'disabled' : ''}>${idx + 1 < questions.length ? 'Next →' : 'Finish'}</button>
      </div>
    `;
    body.querySelectorAll('[data-qopt]').forEach((b) => {
      b.addEventListener('click', () => {
        chosen = Number(b.dataset.qopt);
        if (chosen === q.answer) score++;
        draw();
      });
    });
    body.querySelector('#qz-next').addEventListener('click', () => {
      if (idx + 1 < questions.length) { idx++; chosen = null; draw(); }
      else studyModal.close();
    });
  };
  draw();
  if (!studyModal.open) studyModal.showModal();
}

async function triggerStudyDeck(mode, { force = false } = {}) {
  if (isAppLocked()) {
    promptUnlockFromAction('AI Flashcards & Quizzes are unlocked with your access key.');
    return;
  }
  lastStudyMode = mode;
  const targetDocId = activeDocId;
  const docMeta = library.find((d) => d.id === targetDocId);
  const docTitle = docMeta?.name || 'Scroll';
  const docText = (await activeReaderHandle?.getVisibleText?.()) || activeReaderHandle?.extractedText || '';
  if (activeDocId !== targetDocId) return;
  if (!activeReaderHandle && !docText) {
    toast('Open a document first before asking AI Sage.');
    return;
  }
  const viewKey = activeReaderHandle?.getViewKey?.() || 'v1';
  const cacheKey = `${targetDocId}_${viewKey}_${mode}`;
  const regenBtn = document.getElementById('study-regen-btn');

  if (!force && studyDecks[cacheKey]?.length) {
    if (regenBtn) regenBtn.hidden = false;
    if (mode === 'flashcards') openFlashcardsViewer(docTitle, studyDecks[cacheKey]);
    else openQuizViewer(docTitle, studyDecks[cacheKey]);
    return;
  }

  const fcBtn = document.getElementById('ai-flashcards-btn');
  const qzBtn = document.getElementById('ai-quiz-btn');
  if (fcBtn) fcBtn.disabled = true;
  if (qzBtn) qzBtn.disabled = true;
  if (regenBtn) regenBtn.hidden = true;

  document.getElementById('study-modal-title').innerHTML = `<i data-lucide="${mode === 'flashcards' ? 'layers' : 'help-circle'}" class="zy-ico"></i> ${mode === 'flashcards' ? 'Flashcards' : 'Quick Quiz'} · ${escapeHtml(docTitle)}`;
  refreshIcons();
  document.getElementById('study-modal-body').innerHTML = `
    <div class="ash-ai-loading">
      <span class="ash-typing-dots"><span></span><span></span><span></span></span>
      <span>Crafting ${escapeHtml(mode)} from your scroll…</span>
    </div>
  `;
  if (!studyModal.open) studyModal.showModal();

  try {
    const res = await generateStudyDeck(config, { docTitle, docText, viewLabel: viewKey, mode });
    if (activeDocId !== targetDocId) return;
    const validItems = (Array.isArray(res.items) ? res.items : []).filter((it) =>
      mode === 'flashcards'
        ? (it && it.front && it.back)
        : (it && it.q && Array.isArray(it.options) && it.options.length >= 2 && Number.isInteger(it.answer))
    );
    if (!validItems.length) {
      throw new Error('AI returned incomplete study items. Tap Regenerate.');
    }
    studyDecks[cacheKey] = validItems;
    await writeMeta('study_decks.json', studyDecks);
    if (activeDocId !== targetDocId) return;
    if (regenBtn) regenBtn.hidden = false;
    if (mode === 'flashcards') openFlashcardsViewer(docTitle, validItems);
    else openQuizViewer(docTitle, validItems);
  } catch (err) {
    if (activeDocId !== targetDocId) return;
    if (regenBtn) regenBtn.hidden = false;
    document.getElementById('study-modal-body').innerHTML = `<p class="ash-muted" style="text-align:center;padding:18px 0">${escapeHtml(err.message)}</p>`;
    toast(err.message);
  } finally {
    if (fcBtn) fcBtn.disabled = false;
    if (qzBtn) qzBtn.disabled = false;
  }
}

document.getElementById('ai-flashcards-btn').addEventListener('click', () => triggerStudyDeck('flashcards'));
document.getElementById('ai-quiz-btn').addEventListener('click', () => triggerStudyDeck('quiz'));
document.getElementById('study-regen-btn')?.addEventListener('click', () => triggerStudyDeck(lastStudyMode, { force: true }));

function applySceneMode(mode) {
  const isStatic = mode === 'static';
  document.body.classList.toggle('static-scene', isStatic);
  if (!isStatic) {
    ensureForestScene().catch(() => {});
  }
}

function applyDesignSettings(cfg = config) {
  document.documentElement.dataset.glassStyle = cfg.glassStyle || 'frosted';
  document.documentElement.dataset.motionStyle = cfg.motionStyle || 'crisp';
}

// Global subtle haptic tap on buttons/chips
document.addEventListener('pointerdown', (e) => {
  if (e.target.closest('button, .ash-chip, .ash-sound-tile, .ash-doc-item')) {
    feel('tap');
  }
}, { passive: true });

// OpenRouter OAuth (PKCE S256)
function populateModelSelect(models = config.freeModels) {
  const sel = document.getElementById('cfg-model');
  if (!sel || !Array.isArray(models) || !models.length) return;
  const current = config.model || sel.value || 'openrouter/free';
  sel.innerHTML = models
    .map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.label || m.id)}</option>`)
    .join('');
  if (models.some((m) => m.id === current)) sel.value = current;
}

function syncOpenRouterAuthUI() {
  const keyInput = document.getElementById('cfg-key')?.value?.trim() || '';
  const connected = Boolean((config.openrouterKey || '').trim());
  const banner = document.getElementById('ai-connect-banner');
  const statusEl = document.getElementById('or-auth-status');
  const oauthBtn = document.getElementById('or-oauth-btn');
  const discBtn = document.getElementById('or-disconnect-btn');
  const refreshModelsBtn = document.getElementById('refresh-models-btn');
  if (banner) banner.hidden = connected;
  if (statusEl) statusEl.textContent = connected ? 'Connected via OpenRouter key' : 'Not connected';
  if (oauthBtn) oauthBtn.textContent = connected ? 'Reconnect' : 'Connect OpenRouter';
  if (discBtn) discBtn.hidden = !connected;
  if (refreshModelsBtn) refreshModelsBtn.hidden = !(connected || keyInput);
}

document.getElementById('cfg-key')?.addEventListener('input', syncOpenRouterAuthUI);

document.getElementById('refresh-models-btn')?.addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  const apiKey = document.getElementById('cfg-key')?.value?.trim() || config.openrouterKey || '';
  btn.disabled = true;
  try {
    const models = await fetchFreeModels(apiKey);
    config.freeModels = models;
    populateModelSelect(models);
    await writeMeta('config.json', config);
    toast(`Loaded ${models.length} free models from OpenRouter.`);
  } catch (err) {
    toast(err.message || 'Could not fetch free models.');
  } finally {
    btn.disabled = false;
  }
});

async function startOpenRouterOAuth() {
  if (isAppLocked()) {
    promptUnlockFromAction('Connecting OpenRouter AI Sage is unlocked with your access key.');
    return;
  }
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~';
  const rand = new Uint8Array(64);
  crypto.getRandomValues(rand);
  const verifier = Array.from(rand, (b) => chars[b % chars.length]).join('');
  sessionStorage.setItem('zyrra_or_verifier', verifier);

  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  const callbackUrl = window.location.origin + window.location.pathname;
  window.location.href = `https://openrouter.ai/auth?callback_url=${encodeURIComponent(callbackUrl)}&code_challenge=${challenge}&code_challenge_method=S256`;
}

async function handleOpenRouterCallback() {
  const params = new URLSearchParams(window.location.search);
  const code = params.get('code');
  if (!code) return;
  const verifier = sessionStorage.getItem('zyrra_or_verifier') || '';
  sessionStorage.removeItem('zyrra_or_verifier');
  try {
    const res = await fetch('https://openrouter.ai/api/v1/auth/keys', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: 'S256' }),
    });
    if (!res.ok) throw new Error(`OpenRouter auth failed (${res.status})`);
    const data = await res.json();
    if (!data?.key) throw new Error('OpenRouter did not return an API key.');
    config.openrouterKey = data.key;
    await writeMeta('config.json', config);
    const keyInput = document.getElementById('cfg-key');
    if (keyInput) keyInput.value = data.key;
    syncOpenRouterAuthUI();
    toast('Connected to OpenRouter!');
  } catch (err) {
    toast(err.message || 'OpenRouter sign-in failed.');
  } finally {
    history.replaceState({}, '', window.location.pathname);
  }
}

document.getElementById('or-oauth-btn')?.addEventListener('click', startOpenRouterOAuth);
document.getElementById('ai-connect-btn')?.addEventListener('click', startOpenRouterOAuth);

const orGuideModal = document.getElementById('or-guide-modal');
document.getElementById('or-guide-btn')?.addEventListener('click', () => orGuideModal?.showModal());
document.getElementById('ai-guide-btn')?.addEventListener('click', () => orGuideModal?.showModal());
document.getElementById('close-or-guide-btn')?.addEventListener('click', () => orGuideModal?.close());
orGuideModal?.addEventListener('click', (e) => {
  if (e.target === orGuideModal) orGuideModal.close();
});
document.getElementById('or-guide-connect-btn')?.addEventListener('click', () => {
  orGuideModal?.close();
  startOpenRouterOAuth();
});
document.getElementById('or-disconnect-btn')?.addEventListener('click', async () => {
  config.openrouterKey = '';
  const keyInput = document.getElementById('cfg-key');
  if (keyInput) keyInput.value = '';
  await writeMeta('config.json', config);
  syncOpenRouterAuthUI();
  toast('Disconnected OpenRouter.');
});

function formatBytes(b = 0) {
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(2)} MB`;
}

async function renderStorageManager() {
  const box = document.getElementById('opfs-storage-manager');
  if (!box) return;
  const info = await getStorageBreakdown(library);
  const pct = info.quotaBytes > 0
    ? (info.totalBytes > 0 ? Math.min(100, Math.max(2, (info.totalBytes / info.quotaBytes) * 100)) : 0)
    : (info.totalBytes > 0 ? 12 : 0);
  const quotaText = info.quotaBytes > 0 ? ` / ${formatBytes(info.quotaBytes)}` : '';
  const aiBytes = info.chatsBytes + info.decksBytes;
  const ngBytes = info.notesBytes + info.goalsBytes;

  box.innerHTML = `
    <div class="ash-storage-head">
      <span>Storage (${escapeHtml(getAshramStorageMode())})</span>
      <small>${formatBytes(info.totalBytes)}${quotaText}</small>
    </div>
    <div class="ash-storage-bar"><span style="width:${pct.toFixed(1)}%"></span></div>
    <div class="ash-storage-rows">
      <div class="ash-storage-row"><span>Cached PDFs (${info.cachedBuiltins.count})</span><strong>${formatBytes(info.cachedBuiltins.bytes)}</strong></div>
      <div class="ash-storage-row"><span>My Uploads (${info.uploads.count})</span><strong>${formatBytes(info.uploads.bytes)}</strong></div>
      <div class="ash-storage-row"><span>Chats &amp; Decks</span><strong>${formatBytes(aiBytes)}</strong></div>
      <div class="ash-storage-row"><span>Notes &amp; Goals</span><strong>${formatBytes(ngBytes)}</strong></div>
    </div>
    <div class="ash-storage-actions">
      <button type="button" class="ash-btn-ghost" id="clear-cache-btn" ${!info.cachedBuiltins.count ? 'disabled' : ''}>Clear Cache</button>
      <button type="button" class="ash-btn-ghost" id="clear-ai-history-btn" ${aiBytes === 0 ? 'disabled' : ''}>Clear AI History</button>
    </div>
  `;

  box.querySelector('#clear-cache-btn')?.addEventListener('click', async () => {
    if (!(await confirmDelete('Clear PDF Cache?', `Remove ${info.cachedBuiltins.count} cached built-in PDF(s) (${formatBytes(info.cachedBuiltins.bytes)})? They will re-download when opened.`))) return;
    await clearCachedBuiltinDocs(info.cachedBuiltins.ids);
    toast('Cached PDFs cleared.');
    renderStorageManager();
  });

  box.querySelector('#clear-ai-history-btn')?.addEventListener('click', async () => {
    if (!(await confirmDelete('Clear AI History?', 'Delete all saved AI Sage chats and cached study decks? Notes and books stay safe.'))) return;
    chatsByDoc = {};
    studyDecks = {};
    await Promise.all([writeMeta('chats.json', chatsByDoc), writeMeta('study_decks.json', studyDecks)]);
    loadDocChat(activeDocId);
    toast('AI history cleared.');
    renderStorageManager();
  });
}

// Settings Modal
const modal = document.getElementById('settings-modal');
document.getElementById('open-settings-btn').addEventListener('click', () => {
  document.getElementById('cfg-key').value = config.openrouterKey || '';
  syncOpenRouterAuthUI();
  document.getElementById('cfg-model').value = config.model || 'openrouter/free';
  document.getElementById('cfg-scene-mode').value = config.sceneMode || '3d';
  document.getElementById('cfg-glass-style').value = config.glassStyle || 'frosted';
  document.getElementById('cfg-motion-style').value = config.motionStyle || 'crisp';
  document.getElementById('cfg-focus-mins').value = config.focusMins || 25;
  document.getElementById('cfg-page-sfx').checked = Boolean(config.pageSfx);
  renderStorageManager();
  modal.showModal();
});
document.getElementById('cfg-glass-style')?.addEventListener('change', (e) => {
  document.documentElement.dataset.glassStyle = e.target.value;
});
document.getElementById('cfg-motion-style')?.addEventListener('change', (e) => {
  document.documentElement.dataset.motionStyle = e.target.value;
});
document.getElementById('close-settings-btn').addEventListener('click', () => {
  applyDesignSettings(config);
  modal.close();
});
modal.addEventListener('close', () => applyDesignSettings(config));
document.getElementById('save-settings-btn').addEventListener('click', async () => {
  config = {
    ...config,
    openrouterKey: document.getElementById('cfg-key').value.trim(),
    model: document.getElementById('cfg-model').value,
    sceneMode: document.getElementById('cfg-scene-mode').value,
    glassStyle: document.getElementById('cfg-glass-style').value,
    motionStyle: document.getElementById('cfg-motion-style').value,
    focusMins: Math.max(5, Math.min(120, Number(document.getElementById('cfg-focus-mins').value) || 25)),
    pageSfx: document.getElementById('cfg-page-sfx').checked,
  };
  await writeMeta('config.json', config);
  syncOpenRouterAuthUI();
  applySceneMode(isAppLocked() ? 'static' : config.sceneMode);
  applyDesignSettings(config);
  feel('confirm');
  timerSecs = config.focusMins * 60;
  renderTimer();
  modal.close();
  if (isAppLocked() && config.sceneMode === '3d') {
    promptUnlockFromAction('3D Live Forest Sanctuary is unlocked with your access key.');
    return;
  }
  toast('Settings saved to OPFS.');
});

// Artefact-style Sanctuary Home Desk (55 rotating thoughts in ./desk/thoughts.js)
let deskOpen = true;
let deskFilter = 'home';
let activeDeskCategory = null;
let activeDeskSubsubject = null;
let activeLibCategory = null;
let activeLibSubsubject = null;
let deskBookQuery = '';
let activeThought = pickRandomThought();

const BOARD_EXAMS = [
  { id: 'math', label: 'Mathematics', short: 'Math', dateLabel: 'Wed, 17 Feb · 10:30 AM', at: '2027-02-17T10:30:00+05:30' },
  { id: 'sci', label: 'Science', short: 'Sci', dateLabel: 'Mon, 22 Feb · 10:30 AM', at: '2027-02-22T10:30:00+05:30' },
  { id: 'it', label: 'IT 402', short: 'IT', dateLabel: 'Wed, 24 Feb · 10:30 AM', at: '2027-02-24T10:30:00+05:30' },
  { id: 'eng', label: 'English', short: 'Eng', dateLabel: 'Fri, 26 Feb · 10:30 AM', at: '2027-02-26T10:30:00+05:30' },
  { id: 'sans', label: 'Sanskrit', short: 'Sans', dateLabel: 'Mon, 1 Mar · 10:30 AM', at: '2027-03-01T10:30:00+05:30' },
  { id: 'hin', label: 'Hindi', short: 'Hin', dateLabel: 'Wed, 3 Mar · 10:30 AM', at: '2027-03-03T10:30:00+05:30' },
  { id: 'sst', label: 'Social Science', short: 'SST', dateLabel: 'Mon, 8 Mar · 10:30 AM', at: '2027-03-08T10:30:00+05:30' },
];
let selectedExamId = null;
let examTickInterval = null;

function getSelectedExam() {
  const now = Date.now();
  return BOARD_EXAMS.find((e) => e.id === selectedExamId)
    || BOARD_EXAMS.find((e) => Date.parse(e.at) > now)
    || BOARD_EXAMS[BOARD_EXAMS.length - 1];
}

function formatExamRemaining(ms) {
  if (ms <= 0) return 'Done';
  const totalSec = Math.floor(ms / 1000);
  const d = Math.floor(totalSec / 86400);
  const h = Math.floor((totalSec % 86400) / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return `${d}d ${String(h).padStart(2, '0')}h ${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s`;
}

function updateExamCountdown() {
  const timerEl = document.getElementById('exam-cd-time');
  const titleEl = document.getElementById('exam-cd-title');
  const subEl = document.getElementById('exam-cd-sub');
  if (!timerEl || !deskOpen || deskFilter !== 'home') return;
  const ex = getSelectedExam();
  const diff = Date.parse(ex.at) - Date.now();
  if (titleEl) titleEl.textContent = ex.label;
  if (subEl) subEl.textContent = ex.dateLabel;
  timerEl.textContent = formatExamRemaining(diff);
}

let allowAppExit = false;
let exitPromptOpen = false;

function showDesk(flag, { fromPopstate = false } = {}) {
  deskOpen = Boolean(flag);
  document.body.classList.toggle('in-reader', !deskOpen);
  readerWrapEl?.classList.remove('bars-hidden');
  if (!fromPopstate) {
    if (!deskOpen && history.state?.zyrra !== 'reader') {
      history.pushState({ zyrra: 'reader' }, '');
    } else if (deskOpen && history.state?.zyrra === 'reader') {
      history.replaceState({ zyrra: 'desk' }, '');
    }
  }
  const deskEl = document.getElementById('ash-desk');
  const wsEl = document.getElementById('ash-workspace');
  const btn = document.getElementById('toggle-desk-btn');
  const libBtn = document.getElementById('toggle-library-btn');
  const zenBtn = document.getElementById('toggle-zen-btn');
  if (deskEl) deskEl.hidden = !deskOpen;
  if (wsEl) wsEl.hidden = deskOpen;
  if (btn) {
    btn.hidden = deskOpen;
    btn.innerHTML = `<i data-lucide="home" class="zy-ico"></i>`;
    btn.title = 'Open Sanctuary Desk';
  }
  if (libBtn) libBtn.hidden = deskOpen;
  if (zenBtn) zenBtn.hidden = deskOpen;
  if (deskOpen) {
    if (deskFilter === 'home') activeThought = pickRandomThought();
    renderDesk();
  }
  refreshIcons();
}

function switchDeskTab(tab) {
  deskFilter = tab;
  if (deskFilter === 'home') activeThought = pickRandomThought();
  document.querySelectorAll('[data-dchip]').forEach((c) => c.classList.toggle('active', c.dataset.dchip === deskFilter));
  renderDesk();
}

function renderDesk() {
  const bento = document.getElementById('desk-bento');
  const titleEl = document.getElementById('desk-title');
  const subEl = document.getElementById('desk-subtitle');
  if (!bento) return;

  const titles = { home: 'Your Sanctuary', books: 'Your Books', notes: 'Your Notes', goals: 'Your Focus Goals' };
  if (titleEl) titleEl.textContent = titles[deskFilter] || 'Your Sanctuary';
  if (subEl) subEl.textContent = `${library.length} book(s) · ${notes.length} note(s) · ${config.focusedMins || 0} mins focused`;
  const addBookHeadBtn = document.getElementById('desk-add-book-btn');
  if (addBookHeadBtn) addBookHeadBtn.hidden = deskFilter !== 'books';
  const exportNotesHeadBtn = document.getElementById('desk-export-notes-btn');
  if (exportNotesHeadBtn) exportNotesHeadBtn.hidden = !(deskFilter === 'notes' && notes.length > 0);
  const clearGoalsHeadBtn = document.getElementById('desk-clear-goals-btn');
  const doneCount = goals.filter((g) => g.done).length;
  if (clearGoalsHeadBtn) clearGoalsHeadBtn.hidden = !(deskFilter === 'goals' && doneCount > 0);

  const cards = [];
  const activeDoc = library.find((d) => d.id === activeDocId) || library[0];
  const thought = activeThought;
  bento.classList.toggle('is-home', deskFilter === 'home');

  if (deskFilter === 'home') {
    const now = Date.now();
    const selExam = getSelectedExam();
    selectedExamId = selExam.id;
    const selDiff = Date.parse(selExam.at) - now;
    cards.push(`
      <div class="ash-exam-strip" aria-label="Board Exam Countdown">
        <div class="ash-exam-overall-pill">
          <div class="ash-exam-overall-meta">
            <span class="ash-exam-eyebrow">BOARD EXAM · <span id="exam-cd-title">${escapeHtml(selExam.label)}</span></span>
            <small class="ash-exam-sub" id="exam-cd-sub">${escapeHtml(selExam.dateLabel)}</small>
          </div>
          <span class="ash-exam-timer" id="exam-cd-time">${formatExamRemaining(selDiff)}</span>
        </div>
        <div class="ash-exam-pills">
          ${BOARD_EXAMS.map((ex) => {
            const d = Math.max(0, Math.floor((Date.parse(ex.at) - now) / 86400000));
            const done = Date.parse(ex.at) <= now;
            return `<button type="button" class="ash-exam-pill ${ex.id === selExam.id ? 'active' : ''} ${done ? 'done' : ''}" data-exam-id="${ex.id}"><span>${escapeHtml(ex.short)}</span><strong>${done ? '✓' : `${d}d`}</strong></button>`;
          }).join('')}
        </div>
      </div>
      <div class="ash-home-hero">
        <span class="ash-home-eyebrow">DAILY REFLECTION</span>
        <p class="ash-home-quote">“${escapeHtml(thought.q)}”</p>
        <p class="ash-home-sub">${escapeHtml(thought.sub)}</p>
        <div class="ash-home-actions">
          ${activeDoc ? `<button class="ash-btn-amber" id="desk-continue-btn"><i data-lucide="book-open" class="zy-ico"></i><span>Continue Reading</span></button>` : ''}
          <button class="ash-btn-ghost" id="desk-breathe-btn"><i data-lucide="wind" class="zy-ico"></i><span>4-7-8 Breathe</span></button>
        </div>
      </div>
    `);
  }

  if (deskFilter === 'goals') {
    const pct = goals.length ? Math.round((doneCount / goals.length) * 100) : 0;
    cards.push(`
      <article class="ash-bento-card tone-sage ash-note-composer">
        <div class="ash-bento-meta">
          <span>${goals.length ? `${doneCount} OF ${goals.length} COMPLETED` : 'SESSION GOALS'}</span>
          <span>${config.focusedMins || 0} mins focused</span>
        </div>
        ${goals.length ? `<div class="ash-goal-progress"><span style="width:${pct}%"></span></div>` : ''}
        <form id="desk-goal-form" style="display:flex;gap:6px">
          <input type="text" id="desk-goal-input" class="ash-goal-input" placeholder="Add study goal..." required />
          <button type="submit" class="ash-btn-amber" aria-label="Add goal">+</button>
        </form>
      </article>
    `);
    if (!goals.length) {
      cards.push('<article class="ash-bento-card tone-sage"><h4>No Focus Goals Yet</h4><p class="ash-muted">Add 1–3 clear study goals above to anchor your focus session.</p></article>');
    }
    for (const g of goals) {
      cards.push(`
        <article class="ash-bento-card tone-sage ash-goal-card">
          <label class="ash-bento-goal" style="flex:1;min-width:0">
            <input type="checkbox" data-desk-goal="${g.id}" ${g.done ? 'checked' : ''} />
            <span style="${g.done ? 'text-decoration:line-through;opacity:0.6' : ''}">${escapeHtml(g.text)}</span>
          </label>
          <button type="button" class="ash-doc-del" data-desk-del-goal="${g.id}" aria-label="Delete goal">✕</button>
        </article>
      `);
    }
  }

  if (deskFilter === 'books') {
    const q = deskBookQuery.trim().toLowerCase();
    const subs = activeDeskCategory ? getCategorySubsubjects(activeDeskCategory, activeDeskSubsubject || '') : [];
    const parentSub = stepBackSubsubject(activeDeskSubsubject);
    const backLabel = activeDeskSubsubject ? (parentSub || activeDeskCategory) : 'Categories';
    const scopeLabel = activeDeskSubsubject
      ? `${escapeHtml(activeDeskCategory)} / ${escapeHtml(activeDeskSubsubject)}`
      : (activeDeskCategory ? escapeHtml(activeDeskCategory) : '');
    const searchPlaceholder = activeDeskSubsubject
      ? `Search in ${escapeHtml(activeDeskSubsubject)}...`
      : (activeDeskCategory ? `Search in ${escapeHtml(activeDeskCategory)}...` : `Search all ${library.length} books...`);

    cards.push(`
      <div class="ash-cat-bar">
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
          ${activeDeskCategory ? `<button type="button" class="ash-btn-ghost" id="desk-cat-back">← ${escapeHtml(backLabel)}</button><span class="ash-ext-pill">${scopeLabel}</span>` : '<span class="ash-muted">Subjects &amp; Document Types</span>'}
        </div>
        <input type="search" id="desk-cat-search" class="ash-cat-search" placeholder="${searchPlaceholder}" value="${escapeHtml(deskBookQuery)}" />
      </div>
    `);

    if (!activeDeskCategory && !q) {
      const cats = getLibraryCategories();
      const glowCycle = ['glow-amber', 'glow-sky', 'glow-purple', 'glow-mint'];
      cats.forEach((cat, idx) => {
        const mb = (cat.totalSize / (1024 * 1024));
        const sizeLabel = mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.max(1, Math.round(cat.totalSize / 1024))} KB`;
        const subText = cat.subs.size ? `${cat.subs.size} subsubjects · ` : '';
        cards.push(`
          <article class="ash-bento-card ash-cat-card clickable ${glowCycle[idx % glowCycle.length]}" data-desk-cat="${escapeHtml(cat.name)}">
            <div class="ash-book-top">
              <span class="ash-ext-pill">${escapeHtml(cat.docType.toUpperCase())}</span>
              <span class="ash-muted">${sizeLabel}</span>
            </div>
            <h4><i data-lucide="folder-open" class="zy-ico"></i> ${escapeHtml(cat.name)}</h4>
            <div class="ash-cat-meta">
              <span>${subText}${cat.docs.length} ${cat.docs.length === 1 ? 'note' : 'notes'}</span>
              <span class="ash-book-continue">Open →</span>
            </div>
          </article>
        `);
      });
    } else if (activeDeskCategory && subs.length && !q) {
      const glowCycle = ['glow-sky', 'glow-purple', 'glow-mint', 'glow-amber'];
      subs.forEach((sub, idx) => {
        const mb = (sub.totalSize / (1024 * 1024));
        const sizeLabel = mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.max(1, Math.round(sub.totalSize / 1024))} KB`;
        cards.push(`
          <article class="ash-bento-card ash-cat-card clickable ${glowCycle[idx % glowCycle.length]}" data-desk-sub="${escapeHtml(sub.name)}">
            <h4><i data-lucide="book-open" class="zy-ico"></i> ${escapeHtml(sub.label)}</h4>
            <div class="ash-cat-meta">
              <span>${sub.docs.length} ${sub.docs.length === 1 ? 'note' : 'notes'} · ${sizeLabel}</span>
              <span class="ash-book-continue">Open →</span>
            </div>
          </article>
        `);
      });
    } else {
      const pool = library.filter((d) =>
        (!activeDeskCategory || getDocCategory(d) === activeDeskCategory) &&
        matchesSubsubject(d, activeDeskSubsubject)
      );
      const filtered = q
        ? pool.filter((d) =>
            d.name.toLowerCase().includes(q) ||
            getDocCategory(d).toLowerCase().includes(q) ||
            getDocSubsubject(d).toLowerCase().includes(q)
          )
        : pool;
      if (!filtered.length) {
        cards.push(activeDeskCategory === 'Extra Docs' && !q
          ? '<article class="ash-bento-card"><h4>Extra Docs is empty</h4><p class="ash-muted">Upload PDFs to <code>Zyrra/library/Extra Docs/</code> on GitHub or use <strong>+ Add</strong>.</p></article>'
          : '<article class="ash-bento-card"><h4>No matching notes</h4><p class="ash-muted">Try a different search term.</p></article>');
      }
      for (const doc of filtered) {
        const extLow = (doc.ext || 'txt').toLowerCase();
        const pillCls = extLow === 'pdf' ? 'pdf' : (extLow === 'md' || extLow === 'markdown' ? 'md' : (extLow === 'docx' ? 'docx' : ''));
        const hasProgress = (doc.lastPage && doc.lastPage > 1) || (doc.lastScrollTop && doc.lastScrollTop > 20);
        const ctaText = doc.lastPage && doc.lastPage > 1 ? `Continue · p.${doc.lastPage}` : (hasProgress ? 'Continue' : 'Read');
        const subHint = getDocSubsubject(doc) || getDocCategory(doc);
        cards.push(`
          <article class="ash-bento-card ash-book-card clickable" data-desk-doc="${doc.id}">
            <div class="ash-book-main">
              <h4 class="ash-book-title">${escapeHtml(doc.name)}</h4>
              <div class="ash-book-meta">
                <span class="ash-ext-pill ${pillCls}">${escapeHtml(extLow.toUpperCase())}</span>
                <span>${Math.max(1, Math.round(doc.size / 1024))} KB</span>
                ${(!activeDeskSubsubject && subHint) ? `<span>${escapeHtml(subHint)}</span>` : ''}
              </div>
            </div>
            <div class="ash-book-right">
              ${isDocLocked(doc)
                ? '<span class="ash-lock-badge"><i data-lucide="lock" class="zy-ico"></i> Locked</span>'
                : `<span class="ash-book-continue"><i data-lucide="play" class="zy-ico"></i> ${ctaText}</span>
                   <button type="button" class="ash-doc-dl" data-dl-doc="${doc.id}" title="Download ${escapeHtml(doc.name)}" aria-label="Download ${escapeHtml(doc.name)}"><i data-lucide="download" class="zy-ico"></i></button>`}
              ${!doc.builtin ? `<button type="button" class="ash-doc-del" data-desk-del-doc="${doc.id}" title="Remove from OPFS" aria-label="Remove book">✕</button>` : ''}
            </div>
          </article>
        `);
      }
    }
  }

  if (deskFilter === 'notes') {
    cards.push(`
      <article class="ash-bento-card tone-butter ash-note-composer">
        <div class="ash-bento-meta"><span>QUICK NOTE</span><i data-lucide="notebook-pen" class="zy-ico"></i></div>
        <form id="desk-note-form" style="display:flex;gap:6px">
          <input type="text" id="desk-note-input" class="ash-goal-input" placeholder="Jot down a thought or quote..." required />
          <button type="submit" class="ash-btn-amber" aria-label="Save note">+</button>
        </form>
      </article>
    `);
    if (!notes.length) {
      cards.push('<article class="ash-bento-card tone-butter"><h4>No Notes Yet</h4><p class="ash-muted">Write a quick note above, or highlight text in the reader and tap Note.</p></article>');
    }
    for (const n of notes) {
      const hasDoc = Boolean(n.docId && library.some((d) => d.id === n.docId));
      const body = n.quote ?? n.text ?? '';
      cards.push(`
        <article class="ash-bento-card tone-butter ash-note-card">
          <div class="ash-book-top">
            <span class="ash-ext-pill">${escapeHtml(n.docName || 'Note')}</span>
            <button type="button" class="ash-doc-del" data-desk-del-note="${n.id}" title="Delete note" aria-label="Delete note">✕</button>
          </div>
          <p class="ash-note-quote">${escapeHtml(body.slice(0, 220))}${body.length > 220 ? '…' : ''}</p>
          <div class="ash-note-foot">
            <button type="button" class="ash-chip" data-desk-copy-note="${n.id}"><i data-lucide="copy" class="zy-ico"></i> Copy</button>
            ${hasDoc ? `<button type="button" class="ash-book-continue" data-desk-doc="${n.docId}"><i data-lucide="book-open" class="zy-ico"></i> Open Book</button>` : '<span></span>'}
          </div>
        </article>
      `);
    }
  }

  bento.innerHTML = cards.join('');
  bento.querySelector('#desk-continue-btn')?.addEventListener('click', () => {
    if (activeDoc && !activeReaderHandle) openDocument(activeDoc.id);
    else showDesk(false);
  });
  bento.querySelector('#desk-breathe-btn')?.addEventListener('click', () => document.getElementById('open-breathe-btn')?.click());
  bento.querySelectorAll('[data-exam-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      selectedExamId = btn.dataset.examId;
      bento.querySelectorAll('[data-exam-id]').forEach((b) => b.classList.toggle('active', b.dataset.examId === selectedExamId));
      updateExamCountdown();
    });
  });
  if (deskFilter === 'home' && !examTickInterval) {
    examTickInterval = setInterval(updateExamCountdown, 1000);
  }
  bento.querySelector('#desk-cat-back')?.addEventListener('click', () => {
    if (activeDeskSubsubject) activeDeskSubsubject = stepBackSubsubject(activeDeskSubsubject);
    else activeDeskCategory = null;
    deskBookQuery = '';
    renderDesk();
  });
  bento.querySelectorAll('[data-desk-cat]').forEach((el) => {
    el.addEventListener('click', () => {
      activeDeskCategory = el.dataset.deskCat;
      activeDeskSubsubject = null;
      deskBookQuery = '';
      renderDesk();
    });
  });
  bento.querySelectorAll('[data-desk-sub]').forEach((el) => {
    el.addEventListener('click', () => {
      activeDeskSubsubject = el.dataset.deskSub;
      deskBookQuery = '';
      renderDesk();
    });
  });
  const catSearch = bento.querySelector('#desk-cat-search');
  if (catSearch) {
    let searchTimer = null;
    catSearch.addEventListener('input', () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        const pos = catSearch.selectionStart;
        deskBookQuery = catSearch.value;
        renderDesk();
        const next = document.getElementById('desk-cat-search');
        if (next) { next.focus(); next.setSelectionRange(pos, pos); }
      }, 140);
    });
  }
  bento.querySelector('#desk-goal-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const inp = bento.querySelector('#desk-goal-input');
    const text = inp?.value.trim();
    if (!text) return;
    inp.value = '';
    goals.unshift({ id: `g_${Date.now()}`, text, done: false });
    await writeMeta('goals.json', goals);
    feel('confirm');
    renderGoals();
    renderDesk();
  });
  bento.querySelectorAll('[data-desk-goal]').forEach((cb) => {
    cb.addEventListener('change', async () => {
      const item = goals.find((x) => x.id === cb.dataset.deskGoal);
      if (item) item.done = cb.checked;
      await writeMeta('goals.json', goals);
      renderGoals();
      renderDesk();
    });
  });
  bento.querySelectorAll('[data-desk-del-goal]').forEach((delBtn) => {
    delBtn.addEventListener('click', async () => {
      const item = goals.find((x) => x.id === delBtn.dataset.deskDelGoal);
      if (!(await confirmDelete('Remove Goal?', `Delete "${item?.text || 'this goal'}"?`))) return;
      goals = goals.filter((x) => x.id !== delBtn.dataset.deskDelGoal);
      await writeMeta('goals.json', goals);
      renderGoals();
      renderDesk();
    });
  });
  bento.querySelector('#desk-note-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const inp = bento.querySelector('#desk-note-input');
    const quote = inp?.value.trim();
    if (!quote) return;
    inp.value = '';
    notes.unshift({ id: `n_${Date.now()}`, docId: '', docName: 'Quick Note', quote, createdAt: Date.now() });
    await writeMeta('notes.json', notes);
    feel('confirm');
    renderNotes();
    renderDesk();
  });
  bento.querySelectorAll('[data-desk-del-note]').forEach((delBtn) => {
    delBtn.addEventListener('click', async () => {
      const item = notes.find((n) => n.id === delBtn.dataset.deskDelNote);
      const body = item?.quote ?? item?.text ?? '';
      if (!(await confirmDelete('Remove Note?', `"${body.slice(0, 80)}${body.length > 80 ? '…' : ''}"`))) return;
      notes = notes.filter((n) => n.id !== delBtn.dataset.deskDelNote);
      await writeMeta('notes.json', notes);
      renderNotes();
      renderDesk();
    });
  });
  bento.querySelectorAll('[data-desk-copy-note]').forEach((cpBtn) => {
    cpBtn.addEventListener('click', async () => {
      const n = notes.find((x) => x.id === cpBtn.dataset.deskCopyNote);
      if (n) {
        try { await navigator.clipboard.writeText(n.quote ?? n.text ?? ''); toast('Note copied.'); } catch { toast('Copy failed.'); }
      }
    });
  });
  bento.querySelectorAll('[data-desk-del-doc]').forEach((delBtn) => {
    delBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = delBtn.dataset.deskDelDoc;
      const doc = library.find((d) => d.id === id);
      if (!(await confirmDelete('Remove Book?', `Delete "${doc?.name || 'this book'}" from local storage?`))) return;
      await deleteDocBytes(id);
      library = library.filter((d) => d.id !== id);
      await writeMeta('library.json', library);
      if (activeDocId === id && library.length) {
        await openDocument(library[0].id, { switchToReader: false });
      }
      renderLibrary();
      renderDesk();
      toast('Removed from OPFS.');
    });
  });
  bento.querySelectorAll('[data-desk-doc]').forEach((card) => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('[data-desk-del-doc], [data-dl-doc]')) return;
      const id = card.dataset.deskDoc;
      if (id) openDocument(id, { switchToReader: true });
      else showDesk(false);
    });
  });
  bento.querySelectorAll('[data-dl-doc]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      downloadDocument(btn.dataset.dlDoc, btn);
    });
  });
  refreshIcons();
}

document.getElementById('desk-head-upload')?.addEventListener('change', (e) => {
  const dt = new DataTransfer();
  for (const f of e.target.files || []) dt.items.add(f);
  const mainUpload = document.getElementById('doc-upload');
  if (mainUpload && dt.files.length) {
    mainUpload.files = dt.files;
    mainUpload.dispatchEvent(new Event('change'));
  }
  e.target.value = '';
});
document.getElementById('desk-export-notes-btn')?.addEventListener('click', () => {
  document.getElementById('export-notes-btn')?.click();
});
document.getElementById('desk-clear-goals-btn')?.addEventListener('click', async () => {
  const doneCount = goals.filter((g) => g.done).length;
  if (!doneCount) return;
  if (!(await confirmDelete('Clear Completed Goals?', `Remove ${doneCount} completed goal(s)?`))) return;
  goals = goals.filter((g) => !g.done);
  await writeMeta('goals.json', goals);
  renderGoals();
  renderDesk();
});
document.getElementById('toggle-desk-btn')?.addEventListener('click', () => showDesk(!deskOpen));
document.querySelectorAll('[data-dchip]').forEach((chip) => {
  chip.addEventListener('click', () => switchDeskTab(chip.dataset.dchip));
});

let lockedManifestBytes = null;

function promptUnlockCode(initialErr = '') {
  return new Promise((resolve) => {
    const modal = document.getElementById('unlock-modal');
    const form = document.getElementById('unlock-form');
    const input = document.getElementById('unlock-code-input');
    const errEl = document.getElementById('unlock-error');
    const demoBtn = document.getElementById('unlock-demo-btn');
    const closeBtn = document.getElementById('unlock-close-btn');
    if (!modal || !form || !input) {
      resolve('');
      return;
    }
    if (errEl) errEl.textContent = initialErr;
    input.value = '';
    const cleanup = () => {
      modal.removeEventListener('cancel', onCancel);
      form.removeEventListener('submit', onSubmit);
      demoBtn?.removeEventListener('click', onDemo);
      closeBtn?.removeEventListener('click', onDemo);
    };
    const onCancel = (e) => {
      e.preventDefault();
      cleanup();
      modal.close();
      resolve(null);
    };
    const onDemo = () => {
      cleanup();
      modal.close();
      resolve(null);
    };
    const onSubmit = (e) => {
      e.preventDefault();
      const val = input.value.trim();
      if (!val) return;
      cleanup();
      resolve(val);
    };
    modal.addEventListener('cancel', onCancel);
    form.addEventListener('submit', onSubmit);
    demoBtn?.addEventListener('click', onDemo);
    closeBtn?.addEventListener('click', onDemo);
    if (!modal.open) modal.showModal();
    setTimeout(() => input.focus(), 50);
  });
}

async function unlockLockedLibrary({ interactive = true } = {}) {
  if (!lockedManifestBytes) return [];
  let code = config.vaultCode || '';
  let errMsg = '';
  while (true) {
    if (!code) {
      if (!interactive) return null;
      code = await promptUnlockCode(errMsg);
      if (code === null) return null; // user chose Free Demo
    }
    try {
      const plain = await decryptVaultBytes(lockedManifestBytes, code);
      const unlocked = JSON.parse(new TextDecoder().decode(plain));
      if (code !== config.vaultCode) {
        config.vaultCode = code;
        await writeMeta('config.json', config);
      }
      document.getElementById('unlock-modal')?.close();
      const topUnlock = document.getElementById('top-unlock-btn');
      if (topUnlock) topUnlock.hidden = true;
      lockedManifestBytes = null;
      return unlocked;
    } catch (err) {
      code = '';
      if (!interactive) return null;
      errMsg = err.message || 'Invalid unlock code';
    }
  }
}

function mergeBuiltinsIntoLibrary(builtins) {
  const builtinIds = new Set(builtins.map((b) => b.id));
  const beforeLen = library.length;
  library = library.filter((d) => {
    if (d.builtin && !builtinIds.has(d.id)) {
      deleteDocBytes(d.id).catch(() => {});
      return false;
    }
    return true;
  });
  let changed = library.length !== beforeLen;
  const existingMap = new Map(library.map((d) => [d.id, d]));
  for (const b of builtins) {
    const prev = existingMap.get(b.id);
    if (prev) {
      if (prev.name !== b.name || prev.url !== b.url || prev.category !== b.category || prev.subsubject !== b.subsubject || prev.docType !== b.docType || prev.size !== b.size || prev.free !== b.free || !prev.builtin) {
        Object.assign(prev, { name: b.name, url: b.url, docType: b.docType, category: b.category, subsubject: b.subsubject, size: b.size, free: b.free, builtin: true });
        changed = true;
      }
    } else {
      library.push(b);
      changed = true;
    }
  }
  return changed;
}

document.getElementById('top-unlock-btn')?.addEventListener('click', async () => {
  const unlocked = await unlockLockedLibrary({ interactive: true });
  if (Array.isArray(unlocked)) {
    const demoOnly = library.filter((d) => d.builtin && d.free);
    const merged = [...demoOnly, ...unlocked];
    if (mergeBuiltinsIntoLibrary(merged)) {
      await writeMeta('library.json', library);
    }
    renderLibrary();
    renderDesk();
    toast(`Unlocked all ${unlocked.length} full-library PDFs!`);
  }
});

// Boot
async function boot() {
  const mode = await initAshramStorage();
  document.getElementById('storage-status').textContent = `3D Sanctuary · ${mode}`;
  config = { ...config, ...(await readMeta('config.json', {})) };
  library = (await readMeta('library.json', [])).filter((d) => d.id !== 'welcome_ashram');
  deleteDocBytes('welcome_ashram').catch(() => {});
  try {
    let builtins = null;
    const res = await fetch('./library/manifest.json', { cache: 'no-cache' });
    if (res.ok) {
      builtins = await res.json();
    } else {
      const [demoRes, zRes] = await Promise.all([
        fetch('./library/demo_manifest.json', { cache: 'no-cache' }).catch(() => null),
        fetch('./library/manifest.zyrra', { cache: 'no-cache' }).catch(() => null),
      ]);
      const demoItems = demoRes?.ok ? await demoRes.json() : [];
      if (zRes?.ok) {
        lockedManifestBytes = new Uint8Array(await zRes.arrayBuffer());
        const unlocked = config.vaultCode ? await unlockLockedLibrary({ interactive: false }) : null;
        if (Array.isArray(unlocked)) {
          builtins = [...demoItems, ...unlocked];
        } else {
          builtins = demoItems;
          const topUnlock = document.getElementById('top-unlock-btn');
          if (topUnlock) topUnlock.hidden = false;
        }
      } else if (demoItems.length) {
        builtins = demoItems;
      }
    }
    if (Array.isArray(builtins) && mergeBuiltinsIntoLibrary(builtins)) {
      await writeMeta('library.json', library);
    }
  } catch { /* offline without manifest cache */ }
  notes = await readMeta('notes.json', []);
  goals = await readMeta('goals.json', []);
  studyDecks = await readMeta('study_decks.json', {});
  chatsByDoc = await readMeta('chats.json', {});
  customTracks = await readMeta('custom_audio.json', []);
  customTracks.forEach((t) => sound.registerCustomTrack(t.id, () => readAudioBlob(t.id)));
  await handleOpenRouterCallback();
  populateModelSelect(config.freeModels);
  syncOpenRouterAuthUI();
  syncAiLangBtn();
  applySceneMode(isAppLocked() ? 'static' : (config.sceneMode || '3d'));
  applyDesignSettings(config);
  applyWorkspaceLayout(config);
  if (config.tod) applyTod(config.tod);
  if (config.readerTheme === 'night' || config.readerTheme === 'parchment') {
    document.documentElement.dataset.readerTheme = config.readerTheme;
    readerThemeBtn.innerHTML = `<i data-lucide="${config.readerTheme === 'parchment' ? 'scroll-text' : 'moon'}" class="zy-ico"></i>`;
  }
  renderSoundboard();
  syncAudioBtnState();
  if (!isAppLocked()) armForestAmbience();
  renderNotes();
  renderGoals();
  refreshIcons();
  timerSecs = (config.focusMins || 25) * 60;
  renderTimer();
  if (library.length && config.lastDocId && config.lastDocId !== 'welcome_ashram' && library.some((d) => d.id === config.lastDocId)) {
    await openDocument(config.lastDocId, { switchToReader: false });
  } else {
    activeDocId = library[0]?.id || null;
    renderLibrary();
    loadDocChat(activeDocId);
  }
  syncReadModeBtn();
  syncInteractBtn();
  showDesk(true);
  history.replaceState({ zyrra: 'root' }, '');
  history.pushState({ zyrra: 'desk' }, '');

  window.addEventListener('popstate', async (e) => {
    if (allowAppExit) return;
    const openSheet = libraryPanel.classList.contains('sheet-open') || aiPanel.classList.contains('sheet-open');
    if (openSheet) {
      closeSheets();
      history.pushState({ zyrra: deskOpen ? 'desk' : 'reader' }, '');
      return;
    }
    const openDlg = document.querySelector('dialog[open]:not(#unlock-modal):not(#confirm-modal)');
    if (openDlg) {
      openDlg.close();
      history.pushState({ zyrra: deskOpen ? 'desk' : 'reader' }, '');
      return;
    }
    if (!deskOpen) {
      showDesk(true, { fromPopstate: true });
      if (e.state?.zyrra !== 'desk') {
        history.pushState({ zyrra: 'desk' }, '');
      }
      return;
    }
    if (exitPromptOpen) return;
    history.pushState({ zyrra: 'desk' }, '');
    exitPromptOpen = true;
    const shouldExit = await confirmAction(
      'Exit Zyrra Ashram?',
      'Are you sure you want to close the app?',
      { okLabel: 'Exit App', icon: 'log-out' }
    );
    exitPromptOpen = false;
    if (shouldExit) {
      allowAppExit = true;
      history.go(-2);
    }
  });
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
  initInstallPrompt();
}

// PWA Install Prompt for new users (Chrome/Edge beforeinstallprompt + iOS Safari fallback)
let deferredInstallPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  maybeShowInstallBanner();
});
window.addEventListener('appinstalled', () => {
  deferredInstallPrompt = null;
  const b = document.getElementById('install-banner');
  if (b) b.hidden = true;
  toast('Zyrra Ashram installed.');
});

function isAppStandalone() {
  return window.matchMedia?.('(display-mode: standalone)').matches || window.navigator.standalone === true;
}

function maybeShowInstallBanner() {
  const devBanner = document.getElementById('dev-note-banner');
  const banner = document.getElementById('install-banner');
  const sub = document.getElementById('install-banner-sub');
  const installBtn = document.getElementById('install-app-btn');
  if (devBanner && !devBanner.hidden) return;
  if (!banner || isAppStandalone()) return;

  const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent) && !window.MSStream;
  if (deferredInstallPrompt) {
    if (sub) sub.textContent = 'Install for faster launch and offline notes.';
    if (installBtn) installBtn.hidden = false;
    banner.hidden = false;
  } else if (isIos) {
    if (sub) sub.textContent = 'Tap Share → Add to Home Screen to install.';
    if (installBtn) installBtn.hidden = true;
    banner.hidden = false;
  }
}

function maybeShowOrOnboard() {
  const devBanner = document.getElementById('dev-note-banner');
  const orBanner = document.getElementById('or-onboard-banner');
  const installBanner = document.getElementById('install-banner');
  if (!orBanner || isAppLocked()) return;
  if (devBanner && !devBanner.hidden) return;
  if ((config.openrouterKey || '').trim() || config.orOnboardSkipped) return;
  if (installBanner && !installBanner.hidden) return;
  orBanner.hidden = false;
  refreshIcons();
}

function initInstallPrompt() {
  const devBanner = document.getElementById('dev-note-banner');
  const banner = document.getElementById('install-banner');
  const orBanner = document.getElementById('or-onboard-banner');

  if (devBanner && !config.devNoteSeen) {
    devBanner.hidden = false;
    refreshIcons();
  }
  document.getElementById('dev-note-enter-btn')?.addEventListener('click', () => {
    if (devBanner) devBanner.hidden = true;
    config.devNoteSeen = true;
    writeMeta('config.json', config);
    maybeShowInstallBanner();
    maybeShowOrOnboard();
  });
  document.getElementById('install-app-btn')?.addEventListener('click', async () => {
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    await deferredInstallPrompt.userChoice;
    deferredInstallPrompt = null;
    if (banner) banner.hidden = true;
    maybeShowOrOnboard();
  });
  document.getElementById('install-dismiss-btn')?.addEventListener('click', () => {
    if (banner) banner.hidden = true;
    maybeShowOrOnboard();
  });
  document.getElementById('or-onboard-skip-btn')?.addEventListener('click', () => {
    if (orBanner) orBanner.hidden = true;
    config.orOnboardSkipped = true;
    writeMeta('config.json', config);
  });
  document.getElementById('or-onboard-guide-btn')?.addEventListener('click', () => {
    document.getElementById('or-guide-modal')?.showModal();
  });
  document.getElementById('or-onboard-connect-btn')?.addEventListener('click', () => {
    if (orBanner) orBanner.hidden = true;
    startOpenRouterOAuth();
  });
  const legalModal = document.getElementById('legal-modal');
  const openLegal = () => legalModal?.showModal();
  document.getElementById('open-legal-btn')?.addEventListener('click', openLegal);
  document.getElementById('onboard-legal-btn')?.addEventListener('click', openLegal);
  document.getElementById('close-legal-btn')?.addEventListener('click', () => legalModal?.close());
  document.getElementById('legal-ok-btn')?.addEventListener('click', () => legalModal?.close());
  legalModal?.addEventListener('click', (e) => { if (e.target === legalModal) legalModal.close(); });
  maybeShowInstallBanner();
  maybeShowOrOnboard();
}

boot();
