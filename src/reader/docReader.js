/**
 * Multi-format Document Reader for PDF, Markdown (.md/.txt), and Word (.docx).
 * - Paginates ALL document types (PDF, MD, DOCX, TXT) with book-flip animation
 * - Renders LaTeX math via KaTeX without code/formula leakage
 * - Sanitizes HTML output against XSS/script leakage
 */

let markedLib = null;
let pdfjsLib = null;
let mammothLib = null;
let katexLib = null;

async function getMarked() {
  if (!markedLib) {
    const mod = await import('https://esm.sh/marked@14.1.2');
    const m = mod.marked || mod.default || mod;
    m.setOptions?.({ gfm: true, breaks: false });
    markedLib = m;
  }
  return markedLib;
}

async function getPdfJs() {
  if (!pdfjsLib) {
    pdfjsLib = await import('https://cdn.jsdelivr.net/npm/pdfjs-dist@4.8.69/build/pdf.min.mjs');
    const workerBlob = new Blob(
      ['import "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.8.69/build/pdf.worker.min.mjs";'],
      { type: 'text/javascript' }
    );
    pdfjsLib.GlobalWorkerOptions.workerSrc = URL.createObjectURL(workerBlob);
  }
  return pdfjsLib;
}

async function getMammoth() {
  if (!mammothLib) {
    const mod = await import('https://esm.sh/mammoth@1.8.0');
    mammothLib = mod.default || mod;
  }
  return mammothLib;
}

async function getKatex() {
  if (!katexLib) {
    const mod = await import('https://esm.sh/katex@0.16.11');
    katexLib = mod.default || mod;
  }
  return katexLib;
}

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function sanitizeHtml(html) {
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  const blockedTags = new Set(['script', 'style', 'iframe', 'object', 'embed', 'form', 'link', 'meta']);
  tpl.content.querySelectorAll('*').forEach((el) => {
    const tag = el.tagName.toLowerCase();
    if (blockedTags.has(tag)) {
      el.remove();
      return;
    }
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      const val = attr.value.trim().toLowerCase();
      const cleanVal = val.replace(/[\u0000-\u001f\u007f\s]+/g, '');
      const isUrlAttr = name === 'href' || name === 'src' || name === 'xlink:href';
      if (
        name.startsWith('on') ||
        (isUrlAttr && (cleanVal.startsWith('javascript:') || cleanVal.startsWith('vbscript:') || cleanVal.startsWith('data:text/html')))
      ) {
        el.removeAttribute(attr.name);
      }
    }
  });
  tpl.content.querySelectorAll('table').forEach((table) => {
    const wrap = document.createElement('div');
    wrap.className = 'ash-table-wrap';
    table.parentNode.insertBefore(wrap, table);
    wrap.appendChild(table);
  });
  tpl.content.querySelectorAll('pre').forEach((pre) => {
    if (pre.closest('.ash-code-block')) return;
    const code = pre.querySelector('code');
    const langMatch = code?.className?.match(/language-([a-z0-9_+-]+)/i);
    const lang = langMatch ? langMatch[1] : 'code';
    const wrap = document.createElement('div');
    wrap.className = 'ash-code-block';
    const head = document.createElement('div');
    head.className = 'ash-code-head';
    head.innerHTML = `<span class="ash-code-lang">${escapeHtml(lang)}</span><button type="button" class="ash-code-copy">Copy</button>`;
    pre.parentNode.insertBefore(wrap, pre);
    wrap.appendChild(head);
    wrap.appendChild(pre);
  });
  return tpl.innerHTML;
}

export function closeOpenMarkdownFences(mdText) {
  let out = String(mdText || '');
  const fenceCount = (out.match(/^```/gm) || []).length;
  if (fenceCount % 2 === 1) out += '\n```';
  const stripped = out.replace(/```[\s\S]*?```/g, '');
  const dollarFenceCount = (stripped.match(/\$\$/g) || []).length;
  if (dollarFenceCount % 2 === 1) out += '\n$$';
  return out;
}

export async function renderMarkdownSafely(mdText) {
  const codeSlots = [];
  const mathSlots = [];

  let protectedText = String(mdText || '')
    .replace(/```[\s\S]*?```/g, (m) => `@@CODE_SLOT_${codeSlots.push(m) - 1}@@`)
    .replace(/`[^`\n]+`/g, (m) => `@@CODE_SLOT_${codeSlots.push(m) - 1}@@`);

  const envRegex = /\\begin\{(equation\*?|aligned\*?|align\*?|gather\*?|cases|matrix|pmatrix|bmatrix|vmatrix|split)\}[\s\S]+?\\end\{\1\}/g;
  const hasMath = /(\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|\$[^$\n]+?\$)/.test(protectedText) || envRegex.test(protectedText);
  let katex = null;
  if (hasMath) {
    try {
      katex = await getKatex();
    } catch {
      katex = null;
    }
  }

  const renderMath = (tex, displayMode) => {
    if (!katex) return escapeHtml(tex);
    try {
      return katex.renderToString(tex.trim(), { displayMode, throwOnError: false, strict: false });
    } catch {
      return escapeHtml(tex);
    }
  };

  protectedText = protectedText
    .replace(/\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]/g, (_, a, b) => {
      const idx = mathSlots.push(`<div class="katex-display">${renderMath(a ?? b, true)}</div>`) - 1;
      return `\n\n@@MATH_SLOT_${idx}@@\n\n`;
    })
    .replace(envRegex, (full) => {
      const idx = mathSlots.push(`<div class="katex-display">${renderMath(full, true)}</div>`) - 1;
      return `\n\n@@MATH_SLOT_${idx}@@\n\n`;
    })
    .replace(/\\\(([\s\S]+?)\\\)|(?<!\\)\$([^\s$][^$\n]*?[^\s$]|[^\s$])\$/g, (full, a, b) => {
      const expr = a ?? b;
      if (b !== undefined && /^\d+(?:[.,]\d+)?$/.test(expr)) return full;
      const idx = mathSlots.push(renderMath(expr, false)) - 1;
      return `@@MATH_SLOT_${idx}@@`;
    });

  protectedText = protectedText.replace(/@@CODE_SLOT_(\d+)@@/g, (_, i) => codeSlots[Number(i)]);
  let html = '';
  try {
    const marked = await getMarked();
    html = marked.parse(protectedText);
  } catch {
    html = `<pre><code>${escapeHtml(protectedText)}</code></pre>`;
  }
  html = html.replace(/@@MATH_SLOT_(\d+)@@/g, (_, i) => mathSlots[Number(i)]);
  return sanitizeHtml(html);
}

function syncNavButtons(page1Based, totalPages) {
  const prevBtn = document.getElementById('page-prev-btn');
  const nextBtn = document.getElementById('page-next-btn');
  if (prevBtn) prevBtn.disabled = page1Based <= 1;
  if (nextBtn) nextBtn.disabled = page1Based >= totalPages;
}

function triggerFlipAnim(el, dir) {
  if (!el || !dir) return;
  el.classList.remove('ash-flip-next', 'ash-flip-prev');
  void el.offsetWidth;
  el.classList.add(dir === 'next' ? 'ash-flip-next' : 'ash-flip-prev');
}

function paginateHtmlIntoPages(sanitizedHtml, maxChars = 1350) {
  const tpl = document.createElement('template');
  tpl.innerHTML = sanitizedHtml;
  const nodes = [...tpl.content.children];
  if (!nodes.length) return { pages: [sanitizedHtml || '<p><em>(Empty document)</em></p>'], toc: [] };

  const pages = [];
  const toc = [];
  let bucket = [];
  let charCount = 0;

  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    const text = (node.textContent || '').trim();
    const len = text.length + 40;
    const isHeading = /^H[1-6]$/.test(node.tagName);

    if (bucket.length > 0 && charCount + len > maxChars && !isHeading) {
      pages.push(bucket.map((n) => n.outerHTML).join(''));
      bucket = [];
      charCount = 0;
    }
    if (/^H[1-3]$/.test(node.tagName) && text) {
      toc.push({ title: text.slice(0, 80), page: pages.length + 1 });
    }
    bucket.push(node);
    charCount += len;
  }
  if (bucket.length) {
    pages.push(bucket.map((n) => n.outerHTML).join(''));
  }
  return { pages, toc };
}

export async function loadDocumentIntoReader(docMeta, bytes, dom, opts = {}) {
  const { proseEl, pdfStageEl, pdfCanvas, pageInfoEl, zoomPctEl, readerBodyEl } = dom;
  const { isStale = () => false, initialPage = 1, onPageChange = () => {}, scrollMode: initScrollMode = false } = opts;
  const ext = (docMeta.ext || '').toLowerCase();

  if (ext === 'md' || ext === 'markdown' || ext === 'txt' || ext === 'docx') {
    pdfStageEl.hidden = true;
    proseEl.hidden = false;

    let rawHtml = '';
    let fullText = '';

    if (ext === 'docx') {
      const mammoth = await getMammoth();
      const arrayBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      const result = await mammoth.convertToHtml({ arrayBuffer });
      rawHtml = sanitizeHtml(result.value || '<p><em>(Empty DOCX document)</em></p>');
    } else {
      const text = new TextDecoder().decode(bytes);
      fullText = text;
      if (!text.trim()) {
        rawHtml = '<p><em>(This document is empty.)</em></p>';
      } else {
        rawHtml = ext === 'txt' ? `<pre><code>${escapeHtml(text)}</code></pre>` : await renderMarkdownSafely(text);
      }
    }

    if (isStale()) return { extractedText: '', toc: [], destroy() {} };

    const pag = ext === 'txt'
      ? { pages: (fullText.match(/[\s\S]{1,1600}/g) || ['']).map((chunk) => `<pre><code>${escapeHtml(chunk)}</code></pre>`), toc: [] }
      : paginateHtmlIntoPages(rawHtml);

    const pages = pag.pages;
    // Scroll-mode: concatenate all pages into one block
    const allHtml = pages.join('<hr class="ash-page-break">');

    let currentPage = Math.max(0, Math.min(pages.length - 1, (initialPage || 1) - 1));
    let zoomPct = 100;
    let isScrollMode = initScrollMode;

    const applyZoom = () => {
      document.documentElement.style.setProperty('--reader-size', `${(1.08 * (zoomPct / 100)).toFixed(2)}rem`);
    };

    const renderScrollView = () => {
      proseEl.innerHTML = allHtml;
      if (pageInfoEl) pageInfoEl.textContent = `Scroll`;
      if (zoomPctEl) zoomPctEl.textContent = `${zoomPct}%`;
      applyZoom();
      onPageChange(1);
    };

    const renderTextPage = (dir = null) => {
      if (isScrollMode) { renderScrollView(); return; }
      proseEl.innerHTML = pages[currentPage];
      if (pageInfoEl) pageInfoEl.textContent = `${currentPage + 1} / ${pages.length}`;
      syncNavButtons(currentPage + 1, pages.length);
      if (zoomPctEl) zoomPctEl.textContent = `${zoomPct}%`;
      applyZoom();
      if (readerBodyEl) readerBodyEl.scrollTop = 0;
      triggerFlipAnim(proseEl, dir);
      onPageChange(currentPage + 1);
    };

    renderTextPage();
    if (!fullText) fullText = proseEl.innerText || '';

    return {
      extractedText: fullText,
      toc: pag.toc,
      get scrollMode() { return isScrollMode; },
      setScrollMode(val) {
        isScrollMode = val;
        renderTextPage();
      },
      async goToPage(num) {
        if (isScrollMode) return false;
        const idx = Math.max(0, Math.min(pages.length - 1, num - 1));
        if (idx === currentPage) return false;
        const dir = idx > currentPage ? 'next' : 'prev';
        currentPage = idx;
        renderTextPage(dir);
        return true;
      },
      async nextPage() {
        if (isScrollMode) return false;
        if (currentPage + 1 < pages.length) {
          currentPage += 1;
          renderTextPage('next');
          return true;
        }
        return false;
      },
      async prevPage() {
        if (isScrollMode) return false;
        if (currentPage > 0) {
          currentPage -= 1;
          renderTextPage('prev');
          return true;
        }
        return false;
      },
      async zoom(delta) {
        zoomPct = Math.max(75, Math.min(160, zoomPct + Math.round(delta * 50)));
        if (zoomPctEl) zoomPctEl.textContent = `${zoomPct}%`;
        applyZoom();
      },
      getViewKey() {
        if (!isScrollMode) return `p${currentPage + 1}`;
        if (!readerBodyEl) return 's0';
        const ratio = Math.round((readerBodyEl.scrollTop / Math.max(1, readerBodyEl.scrollHeight)) * 10);
        return `s${ratio}`;
      },
      async getVisibleText() {
        if (!isScrollMode || !readerBodyEl) {
          return (proseEl.innerText || fullText || '').trim();
        }
        const vr = readerBodyEl.getBoundingClientRect();
        const visibleParts = [];
        for (const child of proseEl.children) {
          const cr = child.getBoundingClientRect();
          if (cr.bottom >= vr.top - 40 && cr.top <= vr.bottom + 40) {
            const t = (child.innerText || child.textContent || '').trim();
            if (t) visibleParts.push(t);
          }
        }
        return visibleParts.length
          ? visibleParts.join('\n\n')
          : (proseEl.innerText || fullText || '').slice(0, 4000);
      },
      destroy() {},
    };
  }

  if (ext === 'pdf') {
    proseEl.hidden = true;
    pdfStageEl.hidden = false;

    const pdfjs = await getPdfJs();
    const loadingTask = pdfjs.getDocument({ data: bytes.slice() });
    const pdf = await loadingTask.promise;
    if (isStale()) {
      pdf.destroy();
      return { extractedText: '', toc: [], destroy() {} };
    }

    let isPdfScrollMode = initScrollMode;

    // Extract PDF outline TOC if available
    const toc = [];
    try {
      const outline = await pdf.getOutline();
      if (Array.isArray(outline)) {
        for (const item of outline.slice(0, 40)) {
          let pageNum = 1;
          try {
            const dest = typeof item.dest === 'string' ? await pdf.getDestination(item.dest) : item.dest;
            if (Array.isArray(dest) && dest[0]) {
              pageNum = (await pdf.getPageIndex(dest[0])) + 1;
            }
          } catch {
            // Fallback to page 1
          }
          if (item.title) toc.push({ title: item.title.slice(0, 80), page: pageNum });
        }
      }
    } catch {
      // Ignore outline errors
    }

    let currentPage = Math.max(1, Math.min(pdf.numPages, initialPage || 1));
    let scale = window.innerWidth <= 640 ? 1.0 : 1.3;
    let cachedText = '';
    let activeRenderTask = null;
    let activeRenderToken = 0;
    let scrollObserver = null;
    let scrollCleanup = null;
    let destroyed = false;

    function disconnectScrollObserver() {
      if (scrollObserver) {
        scrollObserver.disconnect();
        scrollObserver = null;
      }
      if (scrollCleanup) {
        scrollCleanup();
        scrollCleanup = null;
      }
    }

    // ── Helpers ──────────────────────────────────────────────────────────────
    function makePdfWrapper() {
      const wrapper = document.createElement('div');
      wrapper.className = 'pdf-page-wrapper';
      return wrapper;
    }

    async function renderCanvasOnto(page, wrapper, onRenderTask = null) {
      const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
      const viewport = page.getViewport({ scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(viewport.width * dpr);
      canvas.height = Math.floor(viewport.height * dpr);
      canvas.style.width = `${Math.floor(viewport.width)}px`;
      canvas.style.height = `${Math.floor(viewport.height)}px`;
      wrapper.appendChild(canvas);

      const renderTask = page.render({
        canvasContext: canvas.getContext('2d'),
        viewport,
        transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null,
      });
      onRenderTask?.(renderTask);
      await renderTask.promise;

      // ── Text layer (invisible overlay for text selection) ───────────────────
      let textStr = '';
      try {
        const textContent = await page.getTextContent({ includeMarkedContent: false });
        textStr = textContent.items.map((it) => it.str || '').join(' ');

        const textLayer = document.createElement('div');
        textLayer.className = 'pdf-text-layer';
        textLayer.style.width = `${Math.floor(viewport.width)}px`;
        textLayer.style.height = `${Math.floor(viewport.height)}px`;
        wrapper.appendChild(textLayer);

        let nativeOk = false;
        if (typeof pdfjsLib.TextLayer === 'function') {
          try {
            const tl = new pdfjsLib.TextLayer({
              textContentSource: textContent,
              container: textLayer,
              viewport,
            });
            await tl.render();
            nativeOk = textLayer.children.length > 0;
          } catch { /* fall through */ }
        } else if (typeof pdfjsLib.renderTextLayer === 'function') {
          try {
            const task = pdfjsLib.renderTextLayer({
              textContentSource: page.streamTextContent({ includeMarkedContent: false }),
              container: textLayer,
              viewport,
            });
            const p = task?.promise ?? (task instanceof Promise ? task : null);
            if (p) await p;
            nativeOk = textLayer.children.length > 0;
          } catch { /* fall through */ }
        }

        // Manual fallback: hand-place transparent spans using Util.transform
        if (!nativeOk) {
          const util = pdfjsLib.Util;
          for (const item of textContent.items) {
            if (!item.str?.trim()) continue;
            const tx = util
              ? util.transform(viewport.transform, item.transform)
              : item.transform;
            const span = document.createElement('span');
            span.textContent = item.str;
            const fontSize = Math.abs(tx[3]) || Math.sqrt(tx[0] * tx[0] + tx[1] * tx[1]);
            span.style.left = `${tx[4]}px`;
            span.style.top = `${tx[5] - fontSize}px`;
            span.style.fontSize = `${fontSize}px`;
            if (item.width) {
              const scaledW = Math.abs(item.width * viewport.scale);
              span.style.transformOrigin = '0% 0%';
              span.style.transform = `scaleX(${scaledW / (item.str.length * fontSize * 0.55) || 1})`;
            }
            textLayer.appendChild(span);
          }
        }
      } catch { /* text layer is optional */ }

      return textStr;
    }

    // ── Single-page mode ──────────────────────────────────────────────────────
    async function renderPage(num, dir = null, resetScroll = true) {
      if (destroyed || isStale()) return;
      const token = ++activeRenderToken;
      disconnectScrollObserver();
      currentPage = Math.max(1, Math.min(pdf.numPages, num));
      if (pageInfoEl) pageInfoEl.textContent = `${currentPage} / ${pdf.numPages}`;
      syncNavButtons(currentPage, pdf.numPages);
      if (zoomPctEl) zoomPctEl.textContent = `${Math.round(scale * 100)}%`;

      if (activeRenderTask) {
        try { activeRenderTask.cancel(); } catch { /* ignore */ }
        activeRenderTask = null;
      }

      const page = await pdf.getPage(currentPage);
      if (destroyed || isStale() || token !== activeRenderToken) return;

      const wrapper = makePdfWrapper();

      let textStr = '';
      try {
        textStr = await renderCanvasOnto(page, wrapper, (t) => { activeRenderTask = t; });
      } catch (err) {
        activeRenderTask = null;
        if (err?.name === 'RenderingCancelledException') return;
        throw err;
      }
      activeRenderTask = null;
      if (destroyed || isStale() || token !== activeRenderToken) return;

      // Reset any inline scroll-mode styles and swap synchronously so scroll doesn't collapse mid-render
      pdfStageEl.style.flexDirection = '';
      pdfStageEl.style.alignItems = '';
      pdfStageEl.style.gap = '';
      pdfStageEl.style.padding = '';
      pdfStageEl.style.width = '';
      pdfStageEl.style.minWidth = '';
      pdfStageEl.replaceChildren(wrapper);

      triggerFlipAnim(pdfStageEl, dir);
      if (resetScroll && readerBodyEl) {
        readerBodyEl.scrollTop = 0;
        readerBodyEl.scrollLeft = 0;
      }
      onPageChange(currentPage);
      cachedText = textStr;
      if (currentPage < pdf.numPages) {
        pdf.getPage(currentPage + 1).catch(() => {});
      }
      return true;
    }

    // ── Scroll mode: lazy-render pages near viewport via IntersectionObserver ─
    async function renderAllPages(resetScroll = true) {
      if (destroyed || isStale()) return;
      const token = ++activeRenderToken;
      disconnectScrollObserver();
      if (activeRenderTask) {
        try { activeRenderTask.cancel(); } catch { /* ignore */ }
        activeRenderTask = null;
      }

      if (pageInfoEl) pageInfoEl.textContent = `Scroll`;
      if (zoomPctEl) zoomPctEl.textContent = `${Math.round(scale * 100)}%`;

      const firstPage = await pdf.getPage(1);
      if (destroyed || isStale() || token !== activeRenderToken) return;
      const fallbackVp = firstPage.getViewport({ scale });

      const frag = document.createDocumentFragment();
      const wrappers = [];
      for (let i = 1; i <= pdf.numPages; i++) {
        if (destroyed || isStale() || token !== activeRenderToken) return;
        let vp = fallbackVp;
        if (i > 1 && i <= 30) {
          const p = await pdf.getPage(i);
          if (destroyed || isStale() || token !== activeRenderToken) return;
          vp = p.getViewport({ scale });
        }
        const wrapper = makePdfWrapper();
        wrapper.style.width = `${Math.floor(vp.width)}px`;
        wrapper.style.height = `${Math.floor(vp.height)}px`;
        wrapper.dataset.page = String(i);
        wrapper.dataset.rendered = '0';
        wrapper.textContent = `Page ${i}`;
        frag.appendChild(wrapper);
        wrappers.push(wrapper);
      }
      if (destroyed || isStale() || token !== activeRenderToken) return;

      pdfStageEl.style.flexDirection = 'column';
      pdfStageEl.style.alignItems = 'center';
      pdfStageEl.style.gap = '16px';
      pdfStageEl.style.padding = '16px 0 80px';
      pdfStageEl.replaceChildren(frag);

      if (resetScroll && readerBodyEl) {
        readerBodyEl.scrollTop = 0;
        readerBodyEl.scrollLeft = 0;
      }

      const pageTexts = new Array(pdf.numPages).fill('');
      const isNearViewport = (w, margin = 1200) => {
        if (!readerBodyEl) return true;
        const vr = readerBodyEl.getBoundingClientRect();
        const wr = w.getBoundingClientRect();
        return wr.bottom >= vr.top - margin && wr.top <= vr.bottom + margin;
      };

      const evictFarWrappers = () => {
        if (!readerBodyEl) return;
        for (const w of wrappers) {
          if (w.dataset.rendered === '2' && !isNearViewport(w, 2200)) {
            w.querySelectorAll('canvas').forEach((c) => { c.width = 0; c.height = 0; });
            w.dataset.rendered = '0';
            w.textContent = `Page ${w.dataset.page}`;
          }
        }
      };

      const renderWrapper = async (wrapper) => {
        if (destroyed || isStale() || token !== activeRenderToken) return;
        if (wrapper.dataset.rendered !== '0') return;
        if (!isNearViewport(wrapper, 1400)) return;
        wrapper.dataset.rendered = '1';
        const pageNum = Number(wrapper.dataset.page);
        try {
          const page = await pdf.getPage(pageNum);
          if (destroyed || isStale() || token !== activeRenderToken) {
            wrapper.dataset.rendered = '0';
            return;
          }
          if (!isNearViewport(wrapper, 1600)) {
            wrapper.dataset.rendered = '0';
            return;
          }
          const vp = page.getViewport({ scale });
          wrapper.style.width = `${Math.floor(vp.width)}px`;
          wrapper.style.height = `${Math.floor(vp.height)}px`;
          wrapper.textContent = '';
          const txt = await renderCanvasOnto(page, wrapper);
          if (destroyed || isStale() || token !== activeRenderToken) return;
          wrapper.dataset.rendered = '2';
          pageTexts[pageNum - 1] = txt;
          cachedText = pageTexts.filter(Boolean).join('\n');
          evictFarWrappers();
        } catch {
          if (!destroyed && token === activeRenderToken) {
            wrapper.querySelectorAll('canvas').forEach((c) => { c.width = 0; c.height = 0; });
            wrapper.dataset.rendered = '0';
            wrapper.textContent = `Page ${pageNum}`;
          }
        }
      };

      const renderVisibleWrappers = () => {
        if (destroyed || isStale() || token !== activeRenderToken) return;
        for (const w of wrappers) {
          if (w.dataset.rendered === '0' && isNearViewport(w, 900)) {
            renderWrapper(w);
          }
        }
      };

      if (typeof IntersectionObserver !== 'undefined' && readerBodyEl) {
        scrollObserver = new IntersectionObserver(
          (entries) => {
            for (const entry of entries) {
              if (entry.isIntersecting) {
                renderWrapper(entry.target);
              }
            }
          },
          { root: readerBodyEl, rootMargin: '900px 0px', threshold: 0.01 }
        );
        for (const w of wrappers) scrollObserver.observe(w);

        let settleTimer = null;
        const onScrollSettle = () => {
          clearTimeout(settleTimer);
          settleTimer = setTimeout(renderVisibleWrappers, 75);
        };
        readerBodyEl.addEventListener('scroll', onScrollSettle, { passive: true });
        scrollCleanup = () => {
          clearTimeout(settleTimer);
          readerBodyEl.removeEventListener('scroll', onScrollSettle);
        };
        requestAnimationFrame(renderVisibleWrappers);
      } else {
        for (const w of wrappers) await renderWrapper(w);
      }

      onPageChange(1);
      return true;
    }

    async function getVisiblePdfText() {
      if (!isPdfScrollMode || !readerBodyEl) return cachedText;
      const vr = readerBodyEl.getBoundingClientRect();
      const parts = [];
      for (const wrapper of pdfStageEl.querySelectorAll('.pdf-page-wrapper')) {
        const wr = wrapper.getBoundingClientRect();
        if (wr.bottom >= vr.top - 40 && wr.top <= vr.bottom + 40) {
          const pNum = Number(wrapper.dataset.page);
          if (pNum >= 1 && pNum <= pdf.numPages) {
            const p = await pdf.getPage(pNum);
            const tc = await p.getTextContent();
            const t = tc.items.map((it) => it.str || '').join(' ').trim();
            if (t) parts.push(`[Page ${pNum}]\n${t}`);
          }
        }
      }
      return parts.length ? parts.join('\n\n') : cachedText;
    }

    function getVisiblePdfKey() {
      if (!isPdfScrollMode || !readerBodyEl) return `p${currentPage}`;
      const vr = readerBodyEl.getBoundingClientRect();
      const nums = [];
      for (const wrapper of pdfStageEl.querySelectorAll('.pdf-page-wrapper')) {
        const wr = wrapper.getBoundingClientRect();
        if (wr.bottom >= vr.top && wr.top <= vr.bottom) {
          nums.push(wrapper.dataset.page);
        }
      }
      return nums.length ? `s_${nums.join('-')}` : `p${currentPage}`;
    }

    // ── Initial render ──
    if (isPdfScrollMode) {
      await renderAllPages();
    } else {
      await renderPage(currentPage);
    }

    return {
      get extractedText() { return cachedText; },
      toc,
      get scrollMode() { return isPdfScrollMode; },
      getViewKey: getVisiblePdfKey,
      getVisibleText: getVisiblePdfText,
      async setScrollMode(val) {
        isPdfScrollMode = val;
        // Reset pdfStage styles when leaving scroll mode
        if (!val) {
          pdfStageEl.style.display = '';
          pdfStageEl.style.flexDirection = '';
          pdfStageEl.style.alignItems = '';
          pdfStageEl.style.gap = '';
          pdfStageEl.style.padding = '';
          await renderPage(currentPage);
        } else {
          await renderAllPages();
        }
      },
      async goToPage(num) {
        if (isPdfScrollMode) return false;
        const target = Math.max(1, Math.min(pdf.numPages, num));
        if (target === currentPage) return false;
        const dir = target > currentPage ? 'next' : 'prev';
        await renderPage(target, dir);
        return true;
      },
      async nextPage() {
        if (isPdfScrollMode) return false;
        if (currentPage < pdf.numPages) {
          await renderPage(currentPage + 1, 'next');
          return true;
        }
        return false;
      },
      async prevPage() {
        if (isPdfScrollMode) return false;
        if (currentPage > 1) {
          await renderPage(currentPage - 1, 'prev');
          return true;
        }
        return false;
      },
      async zoom(delta) {
        let rx = 0.5;
        let ry = 0.5;
        const vw = readerBodyEl ? readerBodyEl.clientWidth : 0;
        const vh = readerBodyEl ? readerBodyEl.clientHeight : 0;
        if (readerBodyEl && readerBodyEl.scrollWidth > 0 && readerBodyEl.scrollHeight > 0) {
          rx = (readerBodyEl.scrollLeft + vw / 2) / readerBodyEl.scrollWidth;
          ry = (readerBodyEl.scrollTop + vh / 2) / readerBodyEl.scrollHeight;
        }
        scale = Math.max(0.3, Math.min(3.5, Number((scale + delta).toFixed(2))));
        const rendered = isPdfScrollMode
          ? await renderAllPages(false)
          : await renderPage(currentPage, null, false);
        if (rendered && readerBodyEl && !destroyed && !isStale()) {
          readerBodyEl.scrollLeft = Math.max(0, rx * readerBodyEl.scrollWidth - vw / 2);
          readerBodyEl.scrollTop = Math.max(0, ry * readerBodyEl.scrollHeight - vh / 2);
        }
      },
      // Fit to width (fills readable width) or fit to page (whole page visible)
      async fit(mode = 'width') {
        const page = await pdf.getPage(currentPage);
        const nat = page.getViewport({ scale: 1 });
        // Use computed style for precise available area
        let availW, availH;
        if (readerBodyEl) {
          const st = window.getComputedStyle(readerBodyEl);
          availW = readerBodyEl.clientWidth  - parseFloat(st.paddingLeft)  - parseFloat(st.paddingRight);
          availH = readerBodyEl.clientHeight - parseFloat(st.paddingTop)   - parseFloat(st.paddingBottom);
        } else {
          availW = window.innerWidth  - 32;
          availH = window.innerHeight - 80;
        }
        if (mode === 'width') {
          // Fill the full readable width
          scale = availW / nat.width;
        } else {
          // Fit entire page — both dimensions must be visible
          scale = Math.min(availW / nat.width, availH / nat.height);
        }
        scale = Math.max(0.2, Math.min(4.0, Number(scale.toFixed(3))));
        if (isPdfScrollMode) {
          await renderAllPages();
        } else {
          await renderPage(currentPage);
        }
      },
      destroy() {
        destroyed = true;
        disconnectScrollObserver();
        if (activeRenderTask) {
          try { activeRenderTask.cancel(); } catch { /* ignore */ }
        }
        pdf.destroy();
      },
    };
  }

  throw new Error(`Unsupported file type: .${ext}`);
}
