/* ocr-service.js — Lexora "OCR" service (PAID).
 *
 * Turns a PDF into a SEARCHABLE PDF (the original pages plus an invisible OCR text layer).
 * (The Word routing helpers below are no longer used by the OCR flow.) Earlier: three-way routed by py/ocr_router.py's analysis (tables/background
 * color -> Aspose.Words Cloud; real text layer, no tables/colors ->
 * client-side pdf.js text-layer extraction, buildOfflineDocxBlob;
 * genuinely scanned/no text layer -> vision-LLM OCR, buildHybridDocxBlob).
 * See runOcrRouter() below for the full decision and fallback chain.
 *
 * Why it's a separate service rather than an option inside Translation:
 * asking for OCR by choosing "Translation -> No Translation" is not
 * something anyone would think to look for.
 *
 * Billing matches Translation: one flat charge per finished file when the
 * plan bills per document (the current default), or per-page if the plan
 * is ever configured that way - through window.LexoraBilling, at the same
 * plan rate, only once the whole file has succeeded.
 */
(function () {
  'use strict';

  const STATE = { files: [], nextId: 1, running: false, stopped: false, log: [], blobs: {} };

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function log(activity, status) {
    const d = new Date(), p = (n) => String(n).padStart(2, '0');
    const entry = {
      time: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`,
      activity: activity, status: status || 'Info'
    };
    STATE.log.unshift(entry);
    return entry;
  }

  function setStatus(msg, kind) {
    const el = document.getElementById('ocrStatus');
    if (!el) return;
    el.style.color = kind === 'error' ? '#b3261e' : (kind === 'ok' ? '#1b5e20' : '#2c5777');
    el.textContent = msg || '';
  }

  function download(blob, name) {
    if (window.standaloneSmartDownload) {
      window.standaloneSmartDownload('ocr', blob, name);
      return;
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
  }

  // ── OCR router integration ────────────────────────────────────────
  // Three-way decision, corrected after a real regression report:
  //   1. Tables or background colors present -> Aspose.Words Cloud
  //      (server, /api/ocr/process-router) - table/shading-aware.
  //   2. No tables/colors, real text layer -> the EXISTING client-side
  //      buildOfflineDocxBlob (js/engine-ocr.js, pdf.js-based).
  //      NOT a server-side plain text dump - that was tried first and
  //      confirmed BROKEN (position/styling lost, signature image
  //      dropped entirely) because a plain text extraction throws away
  //      exactly what buildOfflineDocxBlob already does right: exact
  //      per-line position from the PDF's own text layer, plus real
  //      embedded images AND signature annotations (captured via
  //      pdfjsLib.AnnotationMode.ENABLE_FORMS, which a simple image
  //      pass can't see - a pen-drawn signature often lives only in an
  //      annotation's appearance stream).
  //   3. No usable text layer at all (genuinely scanned/photographed) ->
  //      buildOfflineDocxBlob itself throws a clear "looks scanned"
  //      error, which is the signal to fall back to buildHybridDocxBlob
  //      (vision-LLM OCR) - the ORIGINAL always-on engine, still fully
  //      intact and untouched.
  // py/ocr_router.py's own run_lightweight_ocr() (plain pdfplumber text
  // dump) is NOT used by this browser flow anymore - kept only as a
  // narrower server-side fallback for when Aspose is the chosen
  // strategy but isn't configured (see _handle_ocr_process_router).
  function _fileToBase64(file) {
    return new Promise(function (resolve, reject) {
      const reader = new FileReader();
      reader.onload = function () { resolve(String(reader.result).split(',')[1]); };
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }

  function _base64ToBlob(b64, mimeType) {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: mimeType });
  }

  async function analyzeOcrStrategy(file) {
    const pdfBase64 = await _fileToBase64(file);
    const resp = await fetch('/api/ocr/analyze-strategy', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + (window.__lexoraAuthToken || '')
      },
      body: JSON.stringify({ fileName: file.name, pdfBase64: pdfBase64 })
    });
    const data = await resp.json();
    if (!data || !data.ok) {
      // Analysis failing (e.g. server hiccup) shouldn't block OCR
      // entirely - default to the client-side text-layer path, which
      // itself falls back to vision OCR if the PDF turns out scanned.
      return { strategy: 'lightweight', analysis: null, error: (data && data.error) || 'analyze failed' };
    }
    return { strategy: data.strategy, analysis: data.analysis };
  }

  async function runAsposeConversion(file, logFn) {
    const pdfBase64 = await _fileToBase64(file);
    const resp = await fetch('/api/ocr/process-router', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + (window.__lexoraAuthToken || '')
      },
      body: JSON.stringify({ fileName: file.name, pdfBase64: pdfBase64, forceStrategy: 'aspose' })
    });
    const data = await resp.json();
    if (!data || !data.ok) {
      throw new Error((data && data.error) || 'OCR processing failed.');
    }
    if (data.asposeFallbackReason && logFn) logFn(data.asposeFallbackReason, 'warn');
    if (data.asposeError && logFn) logFn('Aspose error: ' + data.asposeError, 'warn');
    const mime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    return {
      blob: _base64ToBlob(data.outputBase64, mime),
      strategyUsed: data.strategyUsed,
      pagesExtracted: data.pagesExtracted
    };
  }

  // Limits: a PDF goes to Azure as one request (20 MB technical limit);
  // a Word file is converted to PDF on the server first (10 MB limit).
  var OCR_MAX_PDF = 20 * 1024 * 1024;
  var OCR_MAX_DOCX = 10 * 1024 * 1024;

  // Word upload -> PDF (server, LibreOffice). Returns a PDF File.
  async function docxToPdfFile(file, logFn) {
    const docxBase64 = await _fileToBase64(file);
    const resp = await fetch('/api/translation/docx-to-pdf', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + (window.__lexoraAuthToken || '') },
      body: JSON.stringify({ fileName: file.name, docxBase64: docxBase64 })
    });
    const data = await resp.json();
    if (!data || !data.ok) throw new Error((data && data.error) || 'Word-to-PDF conversion failed.');
    if (logFn) logFn('Word document converted to PDF', 'info');
    return new File([_base64ToBlob(data.pdfBase64, 'application/pdf')],
      file.name.replace(/\.[^.]+$/, '') + '.pdf', { type: 'application/pdf' });
  }

  // Azure OCR (server proxy) for the pages that have no text; Tesseract for any
  // such page Azure did not return. Returns the searchable PDF blob plus the
  // list of pages that needed OCR. Digital pages keep their own text.
  async function ocrToSearchablePdf(pdfFile, logFn) {
    const eng = await window.__loadPrivateEngine('/api/ocr/azure-engine.js', '__ocrAzureEngine');
    eng.setVisionAuthToken(window.__lexoraAuthToken || '');
    return eng.ocrDocument(pdfFile, {}, function (m, level) {
      if (logFn && (level === 'warn' || level === 'error')) logFn(m, level);
    });
  }

  // Runs the full 3-way decision for one file and returns
  // { blob, strategyUsed, pagesExtracted, analysis }.
  async function runOcrRouter(file, logFn, routerOpts) {
    routerOpts = routerOpts || {};
    // forceClient: the text-only copy of an OCR'd PDF goes straight to the client text-layer
    // engine (no server strategy check).
    const decision = routerOpts.forceClient
      ? { strategy: 'lightweight', analysis: null }
      : await analyzeOcrStrategy(file);
    if (decision.error && logFn) logFn('Strategy check: ' + decision.error, 'warn');

    if (decision.strategy === 'aspose') {
      const result = await runAsposeConversion(file, logFn);
      result.analysis = decision.analysis;
      return result;
    }

    // Lightweight: use the EXISTING pdf.js-based, position- and
    // image/signature-preserving client pipeline directly, no server
    // round trip needed.
    let pageCount = null;
    try {
      if (typeof pdfjsLib !== 'undefined') {
        const buf = await file.arrayBuffer();
        const pdfDoc = await pdfjsLib.getDocument({ data: buf }).promise;
        pageCount = pdfDoc.numPages;
      }
    } catch (e) { /* page count is only for billing display - non-fatal if it fails */ }
    try {
      const opts = { withImage: true, targetLang: 'original' };
      // Uses OCR's OWN, fully-separate engine copy (window.__ocrEngine) -
      // not a shared global with other services, per explicit separation
      // requirement.
      const blob = await window.__ocrEngine.buildOfflineDocxBlob(file, opts, function (m, level) {
        if (level === 'warn' || level === 'error') { logFn(m, level); }
      });
      return { blob: blob, strategyUsed: 'client_text_layer', pagesExtracted: pageCount, analysis: decision.analysis };
    } catch (err) {
      // buildOfflineDocxBlob throws a clear, specific error when the
      // PDF has no usable text layer (genuinely scanned/photographed) -
      // that's the correct signal to fall back to vision-based OCR,
      // not a failure to surface to the user.
      const looksLikeScanSignal = /scanned|image-based/i.test(err.message || '');
      if (!looksLikeScanSignal || !window.__ocrEngine || !window.__ocrEngine.buildHybridDocxBlob) throw err;
      if (logFn) logFn('Text layer not usable - falling back to vision-based OCR.', 'warn');
      const opts = { withImage: true, targetLang: 'original' };
      const blob = await window.__ocrEngine.buildHybridDocxBlob(file, opts, function (m, level) {
        if (level === 'warn' || level === 'error') { logFn(m, level); }
      });
      return { blob: blob, strategyUsed: 'vision_ocr_fallback', pagesExtracted: pageCount, analysis: decision.analysis };
    }
  }

  // ── processing ─────────────────────────────────────────────────────
  // Same flow and log wording as the Translation service: File Processing, Service Name, Plan & Service
  // Charge, Wallet check, Charge Reserved, Pages, OCR (Azure) Sent / Received, Searchable PDF, Usage, Wallet deducted.
  // A row that takes time is listed as "Processing" and the SAME row gets its final text and status when it ends.
  function addRow(text, status) { const e = log(text, status); rerender(); return e; }
  function setRow(e, text, status) { if (!e) return; if (text != null) e.activity = text; if (status) e.status = status; rerender(); }

  function azRange(set) {
    const n = Array.from(set).sort(function (x, y) { return x - y; }), runs = [];
    let a = n[0], b = n[0];
    for (let i = 1; i <= n.length; i++) {
      if (n[i] === b + 1) { b = n[i]; continue; }
      runs.push(a === b ? 'p' + a : 'p' + a + '–p' + b); a = b = n[i];
    }
    return runs.join(', ');
  }
  function azNums(str) {
    const out = [];
    String(str).split(',').forEach(function (x) {
      const r = /^\s*(\d+)\s*-\s*(\d+)\s*$/.exec(x);
      if (r) { for (let i = +r[1]; i <= +r[2]; i++) out.push(i); } else if (/\d/.test(x)) out.push(parseInt(x, 10));
    });
    return out;
  }

  // Turns the engine's messages into the Activity Log rows (one Sent and one Received row for all Azure requests).
  function makeEngineLog(label) {
    const az = { sent: new Set(), recv: new Set(), sentRow: null, recvRow: null }, rows = {};
    const L = function (t) { return label + ' > ' + t; };
    const handler = function (m, level) {
      if (level === 'warn' || level === 'error') { addRow(L(m), 'Failed'); return; }
      let mm;
      if (/^Checking the pages/.test(m)) {
        rows.pages = addRow(L('Pages > Checking text layer and page rotation'), 'Processing');
      } else if ((mm = /^All (\d+) page\(s\) already have a text layer/.exec(m))) {
        const t = L('Pages > ' + mm[1] + ' (Scanned 0, Digital ' + mm[1] + ')');
        if (rows.pages) setRow(rows.pages, t, 'Success'); else addRow(t, 'Success');
      } else if ((mm = /^Pages: (\d+) total, (\d+) digital.*?(\d+) scanned/.exec(m))) {
        const t = L('Pages > ' + mm[1] + ' (Scanned ' + mm[3] + ', Digital ' + mm[2] + ')');
        if (rows.pages) setRow(rows.pages, t, 'Success'); else addRow(t, 'Success');
      } else if ((mm = /^Azure OCR > Sent > (free|paid) > pages (.+)$/.exec(m))) {
        azNums(mm[2]).forEach(function (x) { az.sent.add(x); });
        const t = L('OCR (Azure) > Sent > ' + azRange(az.sent));
        if (!az.sentRow) az.sentRow = addRow(t, 'Processing'); else setRow(az.sentRow, t, 'Processing');
      } else if ((mm = /^Azure OCR > Received > (free|paid) > pages (.*)$/.exec(m))) {
        azNums(mm[2]).forEach(function (x) { az.recv.add(x); });
        const pend = Array.from(az.sent).filter(function (x) { return !az.recv.has(x); });
        const t = L('OCR (Azure) > Received > ' + azRange(az.recv) + (pend.length ? ' | Awaiting pending response(s): ' + azRange(new Set(pend)) : ''));
        if (!az.recvRow) az.recvRow = addRow(t, 'Processing'); else setRow(az.recvRow, t, 'Processing');
      } else if ((mm = /^Azure OCR > Pages read: (\d+) on the free tier, (\d+) on the paid tier/.exec(m))) {
        if (az.sentRow) setRow(az.sentRow, null, 'Info');
        if (az.recvRow) setRow(az.recvRow, L('OCR (Azure) > Received > ' + azRange(az.recv) + ' (Free ' + mm[1] + ', Paid ' + mm[2] + ')'), 'Success');
      } else if ((mm = /^Searchable PDF ready: (\d+) word/.exec(m))) {
        addRow(L('Searchable PDF > Ready > ' + mm[1] + ' words added'), 'Success');
      }
    };
    handler.closeAll = function (status) {
      [az.sentRow, az.recvRow, rows.pages].forEach(function (r) { if (r && r.status === 'Processing') setRow(r, null, status); });
    };
    return handler;
  }

  async function start() {
    if (STATE.running) return;
    const selected = STATE.files.filter(function (f) { return f.selected !== false; });
    if (!selected.length) return setStatus('Select at least one file.', 'error');

    const billing = window.LexoraBilling;
    if (!billing) return setStatus('Billing is unavailable - please reload the page.', 'error');
    if (!window.__loadPrivateEngine) return setStatus('The OCR engine failed to load - please reload the page.', 'error');

    const rate = billing.perPageRate('ocr');
    const perDocument = billing.isPerDocument('ocr');
    const cs = CURRENCY_SYMBOL;
    const unit = perDocument ? 'Document' : 'Page';

    STATE.running = true;
    STATE.stopped = false;
    setStatus('');
    rerender();

    const runCtx = window.createStandaloneRunCtx ? await window.createStandaloneRunCtx('ocr') : null;

    for (let i = 0; i < selected.length; i++) {
      if (STATE.stopped) break;
      const entry = selected[i];
      const label = 'File(' + (i + 1) + '/' + selected.length + ')';
      const L = function (t) { return label + ' > ' + t; };
      entry.status = 'Processing';
      entry.scanProgress = 0;
      entry.progress = 5;
      const fileRow = addRow(L('File Processing > ' + entry.file.name), 'Info');
      addRow(L('System > Service Name: OCR'), 'Info');
      addRow(L('System > Plan & Service Charge: ' + rate + '/' + unit + ' (' + billing.planName() + ')'), 'Info');

      // Charge hold: the amount is reserved before the work starts, so several paid services running together
      // cannot spend the same balance. It is released if the file fails and deducted when it succeeds.
      const need = rate;   // per-page plans: held for one page, the real page count is charged at the end
      const holdKey = 'ocr:' + entry.uid;
      if (need > 0 && !billing.hold(holdKey, need)) {
        addRow(L('System > Checking Wallet vs Service Charge = Insufficient Balance (' + cs + need.toFixed(2) + ' required, ' + cs + Math.max(0, billing.available()).toFixed(2) + ' available)'), 'Failed');
        entry.status = 'Failed';
        entry.error = 'Insufficient balance';
        setRow(fileRow, null, 'Failed');
        continue;
      }
      addRow(L('System > Checking Wallet vs Service Charge = Sufficient Balance Available (' + cs + need.toFixed(2) + ' required)'), 'Info');
      addRow(L('System > Charge Reserved > ' + cs + need.toFixed(2) + ' on hold (released if the process fails, deducted when it succeeds)'), 'Info');

      const engLog = makeEngineLog(label);
      let charged = 0, pagesDone = 0;
      try {
        let pdfFile = entry.file;
        if (/\.docx$/i.test(entry.file.name)) {
          const cr = addRow(L('System > Converting Word document to PDF'), 'Processing');
          pdfFile = await docxToPdfFile(entry.file, function () {});
          setRow(cr, null, 'Success');
        }
        addRow(L('Scanning > 100%'), 'Success');

        const eng = await window.__loadPrivateEngine('/api/ocr/azure-engine.js', '__ocrAzureEngine');
        eng.setVisionAuthToken(window.__lexoraAuthToken || '');
        const ocr = await eng.ocrDocument(pdfFile, { textOnlyCopy: false }, engLog);
        engLog.closeAll('Success');
        if (STATE.stopped) throw new Error('Stopped');
        pagesDone = ocr.numPages || 0;
        entry.pageCount = pagesDone;
        entry.progress = 90;

        const baseName = entry.file.name.replace(/\.[^.]+$/, '');
        const outName = baseName + ' Searchable.pdf';
        const outputs = [{ blob: ocr.blob, name: outName }];
        STATE.blobs[entry.uid] = { outputs: outputs };
        if (runCtx) await runCtx.download(ocr.blob, outName);
        addRow(L('Searchable PDF > ' + outName + ' > available to download'), 'Success');

        entry.status = 'Success';
        entry.progress = 100;

        // Per-document plans: one flat charge for the whole file. Per-page plans: rate x pages.
        charged = perDocument ? (pagesDone > 0 ? rate : 0) : (rate * pagesDone);
        const u = ocr.usage || {};
        addRow(L('Usage > Tokens ' + (u.inputTokens || 0) + ' in / ' + (u.outputTokens || 0) + ' out'), 'Info');
        addRow(L('Usage > OpenRouter API calls ' + ((u.json || 0) + (u.image || 0)) + ', Azure API calls ' + (u.azure || 0)), 'Info');

        billing.release(holdKey);
        const txnId = billing.charge(billing.chargeDescription('ocr', 'OCR', pagesDone), charged);
        addRow(L('System > Wallet deducted: ' + cs + charged.toFixed(2) +
          (perDocument ? ' (flat per-document rate)' : ' (' + pagesDone + ' page(s) @ ' + cs + rate + '/page)')), 'Info');
        addRow(L('Generate Output > ' + outName), 'Success');
        if (charged > 0 && window.notifyProcessCompletion) window.notifyProcessCompletion('OCR', entry.file.name, charged, txnId);
      } catch (e) {
        engLog.closeAll('Failed');
        entry.status = 'Failed';
        entry.error = e.message || 'Processing failed';
        addRow(L('Error > ' + entry.error), 'Failed');
        addRow(L('System > Charge Released > No charge - file did not finish processing'), 'Info');
        setRow(fileRow, null, 'Failed');
      } finally {
        billing.release(holdKey);
      }
      rerender();
    }

    if (runCtx) await runCtx.finalize();
    STATE.running = false;
    rerender();
  }

  async function downloadOne(uid) {
    const item = STATE.blobs[uid];
    if (!item) return setStatus('That file has not been processed yet.', 'error');
    (item.outputs || []).forEach(function (o, i) {
      setTimeout(function () { download(o.blob, o.name); }, i * 400);
    });
  }

  // ── file list ──────────────────────────────────────────────────────
  function onPick(ev) {
    Array.from((ev.target && ev.target.files) || []).forEach(function (f) {
      const isDocx = /\.docx$/i.test(f.name), isPdf = /\.pdf$/i.test(f.name);
      if (!isDocx && !isPdf) return setStatus('Only PDF or Word (.docx) files are supported: ' + f.name, 'error');
      const max = isDocx ? OCR_MAX_DOCX : OCR_MAX_PDF;
      if (f.size > max) return setStatus(f.name + ' is larger than ' + (max / 1048576) + ' MB (' + (isDocx ? 'Word' : 'PDF') + ' limit).', 'error');
      STATE.files.push({ uid: STATE.nextId++, file: f, selected: true, status: 'Pending' });
    });
    rerender();
  }
  function toggleSelect(uid, checked) {
    const f = STATE.files.find(function (x) { return x.uid === uid; });
    if (f) f.selected = !!checked;
  }
  function toggleAll(checked) {
    STATE.files.forEach(function (f) { f.selected = !!checked; });
    rerender();
  }
  function clearAll() {
    STATE.files = []; STATE.log = []; STATE.blobs = {}; STATE.nextId = 1;
    rerender();
  }
  function stop() {
    STATE.stopped = true;
    try { if (window.__ocrAzureEngine && window.__ocrAzureEngine.abortVision) window.__ocrAzureEngine.abortVision(); } catch (e) {}
    log('System > Stop requested', 'Info');
    rerender();
  }

  // ── UI (same shell as Translation) ─────────────────────────────────
  function statusClass(s) {
    if (s === 'Success') return 'completed';
    if (s === 'Failed') return 'error';
    if (s === 'Processing') return 'processing';
    if (s === 'Scanning') return 'processing';
    return 'pending';
  }

  function chargeEstimate() {
    const b = window.LexoraBilling;
    if (!b) return '';
    const sel = STATE.files.filter(function (f) { return f.selected !== false; });
    if (!sel.length) return '';
    const rate = b.perPageRate('ocr');
    const perDocument = b.isPerDocument('ocr');
    const total = perDocument ? rate * sel.length : sel.reduce(function (s, f) { return s + rate * Math.max(1, f.pageCount || 1); }, 0);
    return `💰 Rate: ${CURRENCY_SYMBOL}${rate.toFixed(2)}${perDocument ? '/document' : '/page'} · Est. total: ${CURRENCY_SYMBOL}${total.toFixed(2)} for ${sel.length} selected file(s)`;
  }

  function fileRows() {
    if (!STATE.files.length) {
      return '<tr><td colspan="6" style="text-align:center;padding:15px;color:rgba(0,0,0,0.3);">No files uploaded yet.</td></tr>';
    }
    return STATE.files.map(function (f) {
      const cls = statusClass(f.status);
      const pct = f.progress != null ? f.progress : (f.status === 'Success' ? 100 : 0);
      const action = window.buildFileActionCell(f.status, f.error);
      return `<tr>
        <td><input type="checkbox" class="file-select-checkbox" ${(f.selected !== false && f.status !== 'Success') ? 'checked' : ''}
                   ${STATE.running ? 'disabled' : ''} onchange="OcrService.toggleSelect(${f.uid}, this.checked)" /></td>
        <td class="file-name"><span class="file-name-link">${esc(f.file.name)}</span></td>
        <td>${f.pageCount || '-'}</td>
        <td><span class="scan-result-text ${cls}">${f.status === 'Scanning' ? (f.scanProgress || 0) + '%' : esc(f.status)}</span></td>
        <td><span class="progress-label">${pct}%</span></td>
        <td>${action}</td>
      </tr>`;
    }).join('');
  }

  function logRows() {
    if (!STATE.log.length) {
      return '<tr><td colspan="3" style="text-align:center;padding:15px;color:rgba(0,0,0,0.3);">No activities recorded.</td></tr>';
    }
    return STATE.log.map(function (e) {
      return `<tr><td>${esc(e.time)}</td><td>${esc(e.activity)}</td>
        <td><span class="activity-result ${statusClass(e.status)}">${esc(e.status)}</span></td></tr>`;
    }).join('');
  }

  function render() {
    const countText = STATE.files.length ? `${STATE.files.length} file(s) uploaded` : 'No files uploaded yet';
    // Item 13 - picked up by updateContent() (app.js) and placed next to
    // the breadcrumb title instead of inline in this card's header.
    window.__pendingChargeEstimateHtml = chargeEstimate();
    return `
      <div>
        <div class="service-page-grid">
          <div class="service-col">
          <div class="service-card">
            <h3 class="card-head-row"><span>📤 Upload File(s)</span><button class="process-btn clear-btn card-back-btn" onclick="goBackToServices()">← Back to Services</button></h3>
            <div class="card-body">
              <div class="drop-zone" onclick="${STATE.running ? 'void(0)' : "document.getElementById('ocrInput').click()"}"
                   style="${STATE.running ? 'opacity:0.5;pointer-events:none;' : ''}">
                <div class="drop-icon">📤</div>
                <div class="drop-text">Drag &amp; drop files here</div>
                <div class="drop-sub">or click to browse (PDF or Word .docx)</div>
                <div class="file-count-text">${countText}</div>
              </div>
              <input type="file" id="ocrInput" multiple style="display:none;" accept=".pdf,.docx"
                     onchange="OcrService.onPick(event)" />
            </div>
          </div>

          <div class="service-card">
            <h3>⚙️ Setup</h3>
            <div class="card-body">
              ${window.buildStandaloneSystemConfigHtml ? window.buildStandaloneSystemConfigHtml('ocr') : ''}
              <div class="setup-group">
                <div style="font-size:0.84rem;color:rgba(0,0,0,0.6);">
                  Turns scanned or photographed pages into a searchable PDF. The pages stay
                  exactly as they are; an invisible text layer is added so the text can be searched and copied.
                </div>
              </div>

              <div class="setup-group" style="margin-top:8px;">
                <div class="process-controls">
                  <button class="process-btn start-btn" ${STATE.running || !STATE.files.length ? 'disabled' : ''}
                          onclick="OcrService.start()">▶️ Start</button>
                  <button class="process-btn clear-btn" ${STATE.running ? '' : 'disabled'}
                          onclick="OcrService.stop()">⏹️ Stop</button>
                  <button class="process-btn clear-btn" ${STATE.running ? 'disabled' : ''}
                          onclick="OcrService.clearAll()">🗑️ Clear Files</button>
                </div>
              </div>
              <div id="ocrStatus" style="margin-top:8px;font-size:0.86rem;min-height:1.1em;"></div>
            </div>
          </div>
          </div>

          <div class="service-col">
        <div class="file-list-card">
          <div class="file-list-card-header">
            <h3>📁 Uploaded Files</h3>
          </div>
          <div class="card-body">
            <div class="file-table-wrapper">
              <table class="file-table file-table-files">
                <colgroup><col style="width:4%;"><col style="width:50%;"><col style="width:10%;"><col style="width:16%;"><col style="width:11%;"><col style="width:9%;"></colgroup>
                <thead><tr>
                  <th><input type="checkbox" ${(STATE.files.length > 0 && STATE.files.every(function (f) { return f.selected !== false; })) ? 'checked' : ''}
                             ${STATE.running ? 'disabled' : ''} onchange="OcrService.toggleAll(this.checked)" title="Select all" /></th>
                  <th>File Name</th><th>Pages</th><th>Scan Result</th><th>Progress</th><th>Action</th>
                </tr></thead>
              </table>
              <div class="file-table-scroll">
                <table class="file-table file-table-files">
                  <colgroup><col style="width:4%;"><col style="width:50%;"><col style="width:10%;"><col style="width:16%;"><col style="width:11%;"><col style="width:9%;"></colgroup>
                  <tbody>${fileRows()}</tbody>
                </table>
              </div>
            </div>
          </div>
        </div>

        ${window.isAdminOrDeveloper && window.isAdminOrDeveloper() ? `
        <div class="activity-log-section">
          <div class="activity-log-card">
            <div class="log-header"><h3>📋 Activity Log</h3></div>
            <div class="card-body">
              <div class="file-table-wrapper">
                <table class="file-table file-table-activity">
                  <colgroup><col style="width:20%;"><col style="width:62%;"><col style="width:18%;"></colgroup>
                  <thead><tr><th>Date &amp; Time</th><th>Activity</th><th>Status</th></tr></thead>
                </table>
                <div class="file-table-scroll">
                  <table class="file-table file-table-activity">
                    <colgroup><col style="width:20%;"><col style="width:62%;"><col style="width:18%;"></colgroup>
                    <tbody>${logRows()}</tbody>
                  </table>
                </div>
              </div>
            </div>
          </div>
        </div>
        ` : ''}
          </div>
        </div>`;
  }

  function rerender() {
    // Item 13 - see the matching comment in bai2.js's rerender().
    const host = document.getElementById('serviceBodyRoot') || document.getElementById('contentBody');
    if (!host || !document.getElementById('ocrInput')) return;
    host.innerHTML = render();
    if (window.lexoraEnhancePage) window.lexoraEnhancePage(host);
    const estEl = document.getElementById('fileListChargeEstimate');
    if (estEl) estEl.innerHTML = window.__pendingChargeEstimateHtml || '';
  }

  // Called when navigating away, so a half-finished run doesn't keep going
  // and stale session-only output isn't left behind (same rule as Translation).
  function leave() {
    if (STATE.running) { STATE.stopped = true; STATE.running = false; }
    STATE.files = []; STATE.log = []; STATE.blobs = {}; STATE.nextId = 1;
  }

  window.OcrService = {
    render: render,
    onPick: onPick,
    toggleSelect: toggleSelect,
    toggleAll: toggleAll,
    clearAll: clearAll,
    start: start,
    stop: stop,
    downloadOne: downloadOne,
    isRunning: function () { return !!STATE.running; },
    leave: leave
  };
})();
