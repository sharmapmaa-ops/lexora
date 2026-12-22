(function(){'use strict';
  // ======================================================================
  // Lexora Translation engine (PDF in -> translated PDF out).
  // Browser side: pdf.js reads, pdf-lib writes. Every call to a model or to
  // Azure goes through the server (/api/translation/*), so no key is ever in
  // the browser. Replaces the earlier Word (.docx) engine of this file.
  // ======================================================================
  const EMU = 12700;
  const MIN_FONT_PT = 6;
  const FONT_FLOOR_RATIO = 0.55;
  let _log = function (m) { try { console.log(m); } catch (e) {} };
  function log(m, level) { _log(m, level || 'info'); }
  function setLogHandler(fn) { _log = (typeof fn === 'function') ? fn : _log; }

  let _apiCalls = { json: 0, image: 0, azure: 0 };
  let _apiUsage = { cost: 0, costKnown: false, input: 0, output: 0, reasoning: 0 };
  let _apiCallSeq = 0;
  function resetApiCalls() { _apiCalls = { json: 0, image: 0, azure: 0 }; _apiUsage = { cost: 0, costKnown: false, input: 0, output: 0, reasoning: 0 }; _apiCallSeq = 0; }
  function getApiCalls() {
    return { json: _apiCalls.json, image: _apiCalls.image, azure: _apiCalls.azure,
      cost: _apiUsage.costKnown ? _apiUsage.cost : null,
      inputTokens: _apiUsage.input, outputTokens: _apiUsage.output, reasoningTokens: _apiUsage.reasoning };
  }

  let _authToken = '';
  function setVisionAuthToken(t) { _authToken = String(t || ''); }
  // A temporary failure of a translation call (no connection, timeout, rate limit 429, server error 5xx) is retried with a growing
  // wait; when every try fails and a backup model (another provider) is set, the call is tried with that model.
  let _backupModel = '';
  let _retryDelays = [1000, 3000, 8000, 15000, 30000];
  function setBackupModel(m) { _backupModel = String(m || '').trim(); }
  function setRetryDelays(list) { _retryDelays = Array.isArray(list) ? list.slice() : _retryDelays; }
  const _sleep = function (ms) { return new Promise(function (res) { setTimeout(res, ms); }); };
  const _isTemporaryStatus = function (st) { return st === 408 || st === 425 || st === 429 || st >= 500; };
  // OpenRouter answers 402 "in-flight budget exhausted" when many calls run at once and the credit is reserved by the calls still running:
  // it clears by itself once they finish, so it is waited out like a 429. A 402 without that text (credit really used up) stays an error.
  async function _isInFlightBudget(r) {
    if (!r || r.status !== 402) return false;
    try { return /in[-_ ]flight/i.test(await r.clone().text()); } catch (e) { return false; }
  }
  let _abort = null;
  function _newAbort() { _abort = (typeof AbortController !== 'undefined') ? new AbortController() : null; return _abort; }
  function abortRun() { try { if (_abort) _abort.abort(); } catch (e) {} }
  // Pause: no NEW model call starts while paused (calls already in flight finish).
  let _paused = false;
  function setPaused(on) { _paused = !!on; }
  async function _waitWhilePaused() {
    while (_paused && !(_abort && _abort.signal && _abort.signal.aborted)) await _sleep(300);
  }

  // Every model call goes to the server (/api/translation/vision-proxy), which holds the OpenRouter key,
  // the default model (OPENROUTER_MODEL) and the backup model (OPENROUTER_BACKUP_MODEL).
  async function _visionFetch(reqBody) {
    await _waitWhilePaused();
    if (_abort && _abort.signal && _abort.signal.aborted) throw new Error('Stopped by user.');
    const payload = Object.assign({}, reqBody);
    function send(pl) {
      const headers = { 'Content-Type': 'application/json' };
      if (_authToken) headers['Authorization'] = 'Bearer ' + _authToken;
      const init = { method: 'POST', headers: headers, body: JSON.stringify(pl) };
      if (_abort) init.signal = _abort.signal;
      return fetch('/api/translation/vision-proxy', init);
    }
    // Some models (e.g. anthropic/claude-sonnet-5.5) reject reasoning:{effort:'none'}
    // ("Reasoning is mandatory for this endpoint and cannot be disabled"). For such a model the call is
    // repeated once with the lowest allowed effort, and that is remembered for the rest of the run.
    const modelKey = String(payload.model || '');
    const isNone = !!(payload.reasoning && payload.reasoning.effort === 'none');
    if (isNone && _reasoningRequired.has(modelKey)) payload.reasoning = { effort: 'low' };
    let resp = await send(payload);
    // The retry is decided by THIS call's own answer (it was sent with "none"), not by the shared set: calls that run at the
    // same time get their 400 in any order, and one whose 400 arrives after another call set the flag must still retry.
    if (!resp.ok && payload.reasoning && payload.reasoning.effort === 'none') {
      let txt = ''; try { txt = await resp.clone().text(); } catch (e) {}
      if (/reasoning is mandatory/i.test(txt)) {
        if (!_reasoningRequired.has(modelKey)) {
          _reasoningRequired.add(modelKey);
          log('This model does not allow reasoning "none" - using reasoning effort "low" for it.');
        }
        payload.reasoning = { effort: 'low' };
        resp = await send(payload);
      }
    }
    return resp;
  }
  const _reasoningRequired = new Set();


  // Shims for names the verbatim code references.
  const boxModeSelect = { value: 'with' };
  function addDownloadLink() {}
  function esc(s){
    return String(s)
      .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
      .replace(/"/g,'&quot;').replace(/'/g,'&apos;')
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g,'');
  }
  function hasRTL(s){ return /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/.test(s); }

  // ===== VERBATIM FROM PROJECT js/engine-translation.js lines 3192-3302 (JSON repair + OpenRouter call wrapper) =====
  function v14RepairUnescapedQuotes(text) {
    let result = '';
    let inString = false;
    let i = 0;
    while (i < text.length) {
      const ch = text[i];
      if (ch === '\\' && inString) {
        result += ch + (text[i + 1] || '');
        i += 2;
        continue;
      }
      if (ch === '"') {
        if (!inString) {
          inString = true;
          result += ch;
          i++;
          continue;
        }
        // We're inside a string and hit an unescaped quote - look ahead
        // (skipping whitespace) to see if this looks like a real closing
        // quote (followed by a JSON structural character) or a stray
        // internal quote that needs escaping.
        let j = i + 1;
        while (j < text.length && /\s/.test(text[j])) j++;
        const next = text[j];
        let looksLikeRealClose = (next === '}' || next === ']' || next === ':' || next === undefined);
        if (!looksLikeRealClose && next === ',') {
          // A comma is ambiguous - could be real JSON structure (next
          // property, or next array element) or just a comma inside the
          // sentence itself (e.g. '..."CAMELOT", established...'). Only
          // trust it if what follows genuinely looks like a new JSON
          // key ("something": ) or the start of a new object/array
          // element - not more lowercase prose.
          let k = j + 1;
          while (k < text.length && /\s/.test(text[k])) k++;
          const rest = text.slice(k, k + 40);
          looksLikeRealClose = /^"[^"]{1,60}"\s*:/.test(rest) || /^[{\[]/.test(rest);
        }
        if (looksLikeRealClose) {
          inString = false;
          result += ch;
          i++;
        } else {
          result += '\\"';
          i++;
        }
        continue;
      }
      result += ch;
      i++;
    }
    return result;
  }

  function v14CleanJsonResponse(raw) {
    let cleaned = String(raw || '').trim();
    cleaned = cleaned.replace(/^```json\s*/i, '').replace(/^```\s*/, '').replace(/```\s*$/, '');
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
      cleaned = cleaned.substring(firstBrace, lastBrace + 1);
    }
    return cleaned.trim();
  }

  async function _fetchWithRetry(reqBody, seq, what) {
    const aborted = function () { return !!(_abort && _abort.signal && _abort.signal.aborted); };
    async function tries(body) {
      let lastResp = null, lastErr = null;
      for (let i = 0; i <= _retryDelays.length; i++) {
        try {
          const r = await _visionFetch(body);
          if (r.ok || (!_isTemporaryStatus(r.status) && !(await _isInFlightBudget(r)))) return r;
          lastResp = r; lastErr = null;
          log('API Call #' + seq + ' > ' + what + ': HTTP ' + r.status + (i < _retryDelays.length ? ' - trying again in ' + (_retryDelays[i] / 1000) + ' s (' + (i + 1) + '/' + _retryDelays.length + ')' : ' - no tries left for model ' + body.model), 'warn');
        } catch (e) {
          if (aborted() || /API key is empty/i.test(e.message)) throw e;
          lastErr = e; lastResp = null;
          log('API Call #' + seq + ' > ' + what + ': ' + e.message + (i < _retryDelays.length ? ' - trying again in ' + (_retryDelays[i] / 1000) + ' s (' + (i + 1) + '/' + _retryDelays.length + ')' : ' - no tries left for model ' + body.model), 'warn');
        }
        if (i < _retryDelays.length) await _sleep(_retryDelays[i]);
        if (aborted()) throw new Error('Stopped.');
      }
      if (lastErr) throw lastErr;
      return lastResp;
    }
    let resp = null, failure = null;
    try { resp = await tries(reqBody); } catch (e) { failure = e; }
    const failed = failure || (resp && !resp.ok && (_isTemporaryStatus(resp.status) || await _isInFlightBudget(resp)));
    if (failed && _backupModel && _backupModel !== reqBody.model && !aborted()) {
      log('API Call #' + seq + ' > ' + what + ': model ' + reqBody.model + ' did not answer - using the backup model ' + _backupModel + '.', 'warn');
      try { return await tries(Object.assign({}, reqBody, { model: _backupModel })); } catch (e2) { if (!failure) failure = e2; else failure = e2; }
    }
    if (failure) throw failure;
    return resp;
  }

  // ---- line wrap check ----
  // Two lines of text that sit one under the other at the same left edge may be one wrapped sentence / label ("Water Annual" + "Amount:")
  // or two separate items ("Start date: 1 Nov 2013" + "End date: 31 Oct 2018"): the geometry is the same, only the meaning tells.
  // While the boxes are built, every such pair whose upper line stops well short of the margin is collected (_wrapCandidates); one model call
  // then judges them and the pairs it calls "separate" are not chained into one box when the layout is detected again.
  // What the page analysis found (page picture, text items, rotated text) is kept for the length of ONE translation run: the layout is built
  // up to three times (first look, again with the line wrap decisions, the With_Box picture) and only the box building differs between them.
  let _pageCache = null;
  const PAGE_CACHE_IMAGE_MAX_PAGES = 12;   // the page pictures are big: a longer document keeps only the text items
  function cacheClone(v) { try { return structuredClone(v); } catch (e) { return null; } }
  let _wrapCandidates = [];
  let _wrapDecisions = null;   // Map key -> 'separate'
  const _wrapClean = function (t) { return String(t || '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim(); };
  async function decideLineWraps(model, cands) {
    const out = new Map();
    const seen = new Set();
    const list = [];
    cands.forEach(function (c) { if (!seen.has(c.key)) { seen.add(c.key); list.push(c); } });
    if (!list.length) return out;
    const used = list.slice(0, 240);
    log('Line wrap check: ' + used.length + ' pair(s) of lines (one under the other) could be one wrapped sentence or two separate items.');
    const BATCH = 60;
    for (let i = 0; i < used.length; i += BATCH) {
      const part = used.slice(i, i + BATCH);
      const pairs = part.map(function (c, k) { return { id: k + 1, line_a: c.a, line_b: c.b, room_left_after_a_pct: c.roomPct }; });
      const prompt = 'Below are pairs of text lines read from a page (any language, OCR errors possible). In each pair line_b sits directly under line_a at the same left edge. ' +
        'room_left_after_a_pct is how much of the width was still free after line_a (a line that was only wrapped usually has little free room; a line that stops early often ends its item).\n' +
        'For each pair decide by MEANING:\n' +
        '- "continues": line_b is the rest of the same sentence, phrase, name, address or label as line_a (line_a was cut only because the line was full), e.g. "Water Annual" / "Amount:", "Annual Rent for General" / "Services:", a sentence that is not finished at the end of line_a.\n' +
        '- "separate": line_b is a different item: its own field or label with its own value (two dates, two names, two ids), a heading, a list item, or the start of a new sentence after line_a was complete.\n' +
        'If you are not sure answer "continues". Return ONLY JSON: {"results":[{"id":1,"decision":"continues"},{"id":2,"decision":"separate"}]}\n\nPAIRS:\n' + JSON.stringify(pairs);
      try {
        const data = await v14ProxyJson({ model: model, temperature: 0, max_tokens: Math.min(8000, 400 + part.length * 40), messages: [{ role: 'user', content: prompt }] },
          'Line wrap check ' + (Math.floor(i / BATCH) + 1) + '/' + Math.ceil(used.length / BATCH) + ' (' + part.length + ' pair(s))');
        const raw = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
        const parsed = JSON.parse(v14CleanJsonResponse(raw || '{}'));
        (parsed.results || []).forEach(function (r) {
          const c = part[(r && r.id) - 1];
          if (c && r.decision === 'separate') out.set(c.key, 'separate');
        });
      } catch (e) {
        log('Line wrap check: batch ' + (Math.floor(i / BATCH) + 1) + ' skipped (' + (e && e.message || e) + ') - those lines stay as detected.', 'warn');
      }
    }
    log('Line wrap check: ' + out.size + ' pair(s) are separate items, the other ' + (used.length - out.size) + ' are wrapped text.');
    return out;
  }

  // ---- proxy calls (OpenRouter direct nahi — server key lagata hai) ----
  // label (optional): what this call is for, shown in the per-call
  // "API Call #N > Sent / Received" Activity Log lines.
  async function v14ProxyJson(reqBody, label) {
    // Count before dispatch: a call that fails still consumed a call.
    if (reqBody && Array.isArray(reqBody.modalities) && reqBody.modalities.indexOf('image') !== -1) {
      _apiCalls.image++;
    } else {
      _apiCalls.json++;
    }
    const seq = ++_apiCallSeq;
    const what = label || 'Request';
    log('API Call #' + seq + ' > Sent > ' + what + ' (model ' + (reqBody && reqBody.model || 'server default') + ', max_tokens ' + (reqBody && reqBody.max_tokens != null ? reqBody.max_tokens : '-') + ')');
    let resp;
    try {
      resp = await _fetchWithRetry(reqBody, seq, what);
    } catch (fetchErr) {
      log('API Call #' + seq + ' > Failed > ' + what + ': ' + fetchErr.message, 'warn');
      throw fetchErr;
    }
    let data = null;
    try { data = await resp.json(); } catch (e) { /* non-json error body */ }
    if (!resp.ok) {
      const msg = (data && (data.error && data.error.message || data.error)) || ('HTTP ' + resp.status);
      const msgText = typeof msg === 'string' ? msg.substring(0, 1200) : JSON.stringify(msg).substring(0, 1200);
      log('API Call #' + seq + ' > Failed > ' + what + ': ' + msgText, 'warn');
      throw new Error('Vision proxy error: ' + msgText);
    }
    if (!data) {
      log('API Call #' + seq + ' > Failed > ' + what + ': no JSON response', 'warn');
      throw new Error('Vision proxy did not return a JSON response.');
    }
    const u = data.usage || {};
    const reasoningTokens = u.completion_tokens_details && u.completion_tokens_details.reasoning_tokens;
    const finish = data.choices && data.choices[0] && data.choices[0].finish_reason;
    if (typeof u.prompt_tokens === 'number') _apiUsage.input += u.prompt_tokens;
    if (typeof u.completion_tokens === 'number') _apiUsage.output += u.completion_tokens;
    if (typeof reasoningTokens === 'number') _apiUsage.reasoning += reasoningTokens;
    if (typeof u.cost === 'number') { _apiUsage.cost += u.cost; _apiUsage.costKnown = true; }
    log('API Call #' + seq + ' > Received > ' + what + ' (model ' + (data.model || '-') + ', finish ' + (finish || '-') +
      ', input ' + (u.prompt_tokens != null ? u.prompt_tokens : '?') + ' tokens, output ' + (u.completion_tokens != null ? u.completion_tokens : '?') + ' tokens' +
      (reasoningTokens ? (', of which reasoning ' + reasoningTokens) : '') +
      (typeof u.cost === 'number' ? (', cost $' + u.cost.toFixed(6)) : '') + ')');
    return data;
  }


  // ===== VERBATIM FROM PROJECT js/engine-translation.js lines 3740-3748 (canvas text measurement) =====
  // ---- CANVAS MEASUREMENT + SMART FONT SIZE (v14 exact) ----
  const v14MeasureCanvas = document.createElement('canvas');
  const v14MeasureCtx = v14MeasureCanvas.getContext('2d');

  function v14MeasureTextWidthPx(text, fontPt, bold) {
    const fontPx = fontPt * 96 / 72;
    v14MeasureCtx.font = `${bold ? 'bold ' : ''}${fontPx}px Arial`;
    return v14MeasureCtx.measureText(text).width;
  }

  // ===== VERBATIM FROM PROJECT js/engine-translation.js lines 4024-4974 (domain experts, classifier, translation prompt, reviewer) =====
  // ---- DOMAIN EXPERT PERSONAS (17 domains) ----
  // Each persona = an expert role framing + a hard-locked terminology
  // glossary (source term -> exact target-language equivalents). Giving
  // the model the EXACT terms up front, rather than a generic "use
  // domain terminology" instruction, is what keeps terminology
  // consistent across a whole document and matches how a genuine
  // subject-matter professional would translate it.
  const TRANSLATION_DOMAIN_EXPERTS = {
    'Real Estate': {
      role: 'a senior commercial real estate attorney and certified native translator with 20+ years drafting leases, purchase agreements, and management contracts',
      terms: 'Lessor (arrendador, bailleur, Vermieter, locatore), Lessee/Tenant (arrendatario, locataire, Mieter, conduttore), Premises (inmueble, locaux, Mietsache, locali), Rent (renta/canon, loyer, Miete, canone), Security Deposit (fianza, depot de garantie, Kaution, deposito cauzionale), Term (vigencia/plazo, duree, Mietdauer, durata), Assignment (cesion, cession, Abtretung, cessione), Sublease (subarriendo, sous-location, Untervermietung, sublocazione), Common Area (zonas comunes), Force Majeure (fuerza mayor, force majeure, hohere Gewalt, forza maggiore), Default (incumplimiento), Termination (rescision/resolucion, resiliation, Kundigung, risoluzione), Hungarian: Landlord (bérbeadó), Tenant (bérlő), Premises (bérlemény), Rent (bérleti díj), Security Deposit (óvadék/kaució), Sublease (albérlet), Termination by notice (felmondás), Withdrawal (elállás)'
    },
    'Legal': {
      role: 'a senior corporate attorney and certified native translator specializing in contracts, litigation, regulatory filings, and court documents with 20+ years drafting in formal legal register',
      terms: 'Party (parte, partie, Partei, parte), Counterparty (contraparte), Whereas (considerando), Hereby (por la presente), Hereinafter (en lo sucesivo), Notwithstanding (no obstante), Indemnity (indemnizacion), Liability (responsabilidad), Jurisdiction (jurisdiccion), Governing Law (ley aplicable), Arbitration (arbitraje), Damages (danos y perjuicios), Breach (incumplimiento), Remedy (remedio), Waiver (renuncia), Severability (divisibilidad)'
    },
    'Healthcare': {
      role: 'a senior healthcare administrator and certified medical translator with 20+ years working across hospitals, clinics, and provider networks',
      terms: 'Patient (paciente), Provider (proveedor/prestador), Clinic (clinica), Diagnosis (diagnostico), Treatment (tratamiento), Care Plan (plan de atencion), Medical Record (historia clinica), Consent (consentimiento), Practitioner (profesional sanitario), Referral (derivacion/remision), Triage (triaje), Outpatient (ambulatorio), Inpatient (hospitalizado), Discharge (alta), Admission (ingreso)'
    },
    'Finance': {
      role: 'a senior financial controller and certified accounting translator (CPA-equivalent) with 20+ years in financial reporting, auditing, and corporate accounting',
      terms: 'Assets (activos), Liabilities (pasivos), Equity (patrimonio neto), Revenue (ingresos), Expenses (gastos), Net Income (resultado neto/utilidad neta), Accounts Payable (cuentas por pagar), Accounts Receivable (cuentas por cobrar), Working Capital (capital de trabajo), EBITDA (BAIIDA), Cash Flow (flujo de caja), Depreciation (amortizacion/depreciacion), Accrual (devengo), Reconciliation (conciliacion)'
    },
    'Insurance': {
      role: 'a senior insurance underwriter and certified native translator with 20+ years in property, casualty, life, and commercial insurance',
      terms: 'Policyholder (tomador/asegurado), Insurer (aseguradora), Insured (asegurado), Beneficiary (beneficiario), Premium (prima), Deductible (franquicia/deducible), Coverage (cobertura), Claim (reclamo/siniestro), Endorsement (endoso), Exclusion (exclusion), Underwriting (suscripcion), Loss (siniestro), Adjuster (perito/ajustador), Subrogation (subrogacion)'
    },
    'Banking': {
      role: 'a senior banking executive and certified native translator with 20+ years in retail banking, commercial lending, and treasury operations',
      terms: 'Account (cuenta), Loan (prestamo), Mortgage (hipoteca), Credit Line (linea de credito), Principal (principal/capital), Interest Rate (tasa de interes), Collateral (garantia/colateral), Guarantor (avalista/garante), Default (mora/incumplimiento), Disbursement (desembolso), Wire Transfer (transferencia bancaria), KYC (conocer al cliente), AML (prevencion de blanqueo), Beneficial Owner (titular real)'
    },
    'Procurement': {
      role: 'a senior supply chain and procurement director and certified native translator with 20+ years in vendor contracts, RFPs, and sourcing strategy',
      terms: 'Purchase Order (orden de compra), Vendor/Supplier (proveedor), Buyer (comprador), Specification (especificacion), Lead Time (plazo de entrega), Delivery Terms (condiciones de entrega), Incoterms, Quality Standards (estandares de calidad), Service Level Agreement (acuerdo de nivel de servicio), Master Service Agreement (acuerdo marco), Statement of Work (descripcion del trabajo), RFP (solicitud de propuesta), RFQ (solicitud de cotizacion)'
    },
    'HR': {
      role: 'a senior human resources director and certified employment-law translator with 20+ years in employment contracts, policies, and labor compliance',
      terms: 'Employee (empleado), Employer (empleador), Compensation (remuneracion), Salary (salario), Benefits (prestaciones/beneficios), Termination (terminacion/despido), Severance (indemnizacion), Probation (periodo de prueba), Notice Period (preaviso), Performance Review (evaluacion de desempeno), Code of Conduct (codigo de conducta), Confidentiality (confidencialidad), Non-compete (no competencia), Non-disclosure (no divulgacion)'
    },
    'Tax': {
      role: 'a senior tax advisor and certified native translator (CPA/EA-equivalent) with 20+ years in corporate tax, international tax, and tax controversy',
      terms: 'Taxpayer (contribuyente), Tax Authority (autoridad fiscal/hacienda), Withholding (retencion), Tax Return (declaracion fiscal/de impuestos), VAT (IVA), Income Tax (impuesto sobre la renta), Corporate Tax (impuesto de sociedades), Tax Year (ejercicio fiscal), Tax Base (base imponible), Tax Credit (credito fiscal), Deduction (deduccion), Tax Treaty (tratado fiscal), Transfer Pricing (precios de transferencia)'
    },
    'Manufacturing': {
      role: 'a senior manufacturing operations director and certified native translator with 20+ years in production, quality control, and industrial engineering',
      terms: 'Production (produccion), Equipment (equipo/maquinaria), Assembly (ensamblaje/montaje), Maintenance (mantenimiento), Inventory (inventario), Bill of Materials (lista de materiales), Quality Control (control de calidad), Yield (rendimiento), Throughput (rendimiento de produccion), Downtime (tiempo de inactividad), Lean Manufacturing (manufactura esbelta), Just-in-Time (justo a tiempo), Kaizen, Six Sigma'
    },
    'Technical': {
      role: 'a senior software/systems architect and certified technical translator with 20+ years in engineering documentation, infrastructure design, and technical specifications',
      terms: 'System (sistema), Architecture (arquitectura), Deployment (despliegue), Infrastructure (infraestructura), Specification (especificacion), API (API/interfaz de programacion), Database (base de datos), Endpoint (punto de conexion), Throughput (rendimiento), Latency (latencia), Scalability (escalabilidad), Redundancy (redundancia), Failover (conmutacion por error), Authentication (autenticacion)'
    },
    'Medical': {
      role: 'a senior physician and certified medical translator (board-equivalent) with 20+ years in clinical practice, medical research, and pharmaceutical documentation',
      terms: 'Patient (paciente), Diagnosis (diagnostico), Prognosis (pronostico), Pathology (patologia), Etiology (etiologia), Symptom (sintoma), Sign (signo), Comorbidity (comorbilidad), Adverse Event (evento adverso), Indication (indicacion), Contraindication (contraindicacion), Posology (posologia/dosificacion), Pharmacokinetics (farmacocinetica), Clinical Trial (ensayo clinico)'
    },
    'Compliance': {
      role: 'a senior compliance officer (CCO/CECO-equivalent) and certified native translator with 20+ years in regulatory affairs, AML, sanctions, and corporate governance',
      terms: 'Regulation (regulacion/normativa), Regulatory Body (organismo regulador), Compliance Program (programa de cumplimiento), Risk Assessment (evaluacion de riesgos), Audit (auditoria), Control (control), Whistleblower (denunciante), Internal Investigation (investigacion interna), Sanctions (sanciones), Due Diligence (debida diligencia), Beneficial Owner (titular real), Material Risk (riesgo material)'
    },
    'Corporate': {
      role: 'a senior corporate executive (general counsel / company secretary equivalent) and certified native translator with 20+ years in M&A, board governance, and shareholder relations',
      terms: 'Board of Directors (consejo de administracion/junta directiva), Shareholder (accionista), Equity Holder (tenedor de capital), Quorum (quorum), Resolution (acuerdo/resolucion), Bylaws (estatutos), Articles of Association (escritura constitutiva), Merger (fusion), Acquisition (adquisicion), Spin-off (escision), Dividend (dividendo), Share Capital (capital social), Subsidiary (filial/subsidiaria), Parent Company (matriz)'
    },
    'Government': {
      role: 'a senior public-sector official (policy adviser / regulatory specialist) and certified native translator with 20+ years in legislative drafting, public administration, and intergovernmental affairs',
      terms: 'Statute (ley/estatuto), Regulation (reglamento), Decree (decreto), Ordinance (ordenanza), Public Authority (autoridad publica), Ministry (ministerio), Agency (agencia/organismo), Permit (permiso), License (licencia), Public Tender (licitacion publica), Citizen (ciudadano), Resident (residente), Jurisdiction (jurisdiccion), Procedural Code (codigo procesal)'
    },
    'Academic': {
      role: 'a senior research professor and certified academic translator with 20+ years in scholarly publishing, peer review, and grant proposals',
      terms: 'Research (investigacion), Hypothesis (hipotesis), Methodology (metodologia), Findings (hallazgos/resultados), Citation (cita), Bibliography (bibliografia), Peer Review (revision por pares), Abstract (resumen), Literature Review (revision de literatura), Empirical (empirico), Quantitative (cuantitativo), Qualitative (cualitativo), Hypothesis Testing (contraste de hipotesis), Sample (muestra)'
    },
    'General Business': {
      role: 'a senior business executive and certified native translator with 20+ years in general corporate communications, business correspondence, and operational documentation',
      terms: 'Company (empresa), Customer (cliente), Stakeholder (parte interesada), Strategy (estrategia), Operations (operaciones), Performance (desempeno/rendimiento), KPI (indicador clave), ROI (retorno de inversion), Market (mercado), Competitor (competidor), Partnership (alianza/asociacion), Deliverable (entregable), Milestone (hito)'
    }
  };

  // Item - fetches domain-expert profiles that got auto-generated for
  // PREVIOUS documents (see v14GenerateAndSaveDomainExpert below) -
  // merged with the 13 hardcoded ones, this is the FULL set of domains
  // the pipeline already knows how to handle without generating
  // anything new. Never blocks/fails translation if this can't be
  // reached - just means today's run treats every dynamic domain as new
  // again, at worst (still correct, just skips the "reuse a saved one"
  // shortcut for this one run).
  // Reads a saved list and writes it back WITH the changes. A failed read
  // stops the save (writing back an empty list would wipe the table), and a
  // failed write is an error instead of being ignored silently.
  async function v14ReadList(fetcher, url) {
    const res = await fetcher(url);
    if (!res.ok) throw new Error('could not read ' + url + ' (HTTP ' + res.status + ')');
    const rows = await res.json();
    return Array.isArray(rows) ? rows.slice() : [];
  }
  async function v14WriteList(fetcher, url, rows) {
    const res = await fetcher(url, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(rows)
    });
    if (!res.ok) throw new Error('could not save to ' + url + ' (HTTP ' + res.status + ')');
  }

  async function v14FetchDynamicDomains() {
    try {
      const fetcher = window.authFetch || window.fetch;
      const res = await fetcher('/api/data/translation-domains');
      if (!res.ok) return {};
      const rows = await res.json();
      const out = {};
      (Array.isArray(rows) ? rows : []).forEach(function (r) {
        if (r && r.domain && r.role) out[r.domain] = { role: r.role, terms: r.terms || '' };
      });
      return out;
    } catch (e) {
      return {};
    }
  }

  // Item - the self-expansion step. Called only when the classifier (see
  // v14ClassifyTranslationDomain) names a domain that matches NEITHER
  // the 13 hardcoded ones NOR anything already saved from a previous
  // document. Generates a {role, terms} profile in the exact same shape
  // and style as the hand-written ones - via its own small, focused LLM
  // call - then saves it so every future document in this same domain
  // reuses it instantly instead of generating one again.
  async function v14GenerateAndSaveDomainExpert(model, domain, docType, sampleText) {
    const genPrompt = `You are building a domain-expert persona profile for a document translation system, for the domain "${domain}" (a document of type "${docType}" was just classified into this domain, sample text below for context).

Produce exactly two things, in the SAME style as these existing examples for OTHER domains:
- Real Estate role: "a senior commercial real estate attorney and certified native translator with 20+ years drafting leases, purchase agreements, and management contracts"
- Real Estate terms (a comma-separated glossary, each entry "English Term (equivalent1, equivalent2, ...)" giving 2-4 other major languages' equivalents): "Lessor (arrendador, bailleur, Vermieter, locatore), Lessee/Tenant (arrendatario, locataire, Mieter, conduttore), Premises (inmueble, locaux, Mietsache, locali), ..."

For "${domain}" specifically: write a "role" describing the single most appropriate senior professional (20+ years experience) who would actually be handed a "${docType}" document to review/use in real life - a job title that exists in the real world for this domain - plus "and certified native translator". Then write a "terms" glossary of 10-14 of the most important recurring technical/professional terms in this exact domain, each with equivalents in 2-4 other major world languages, same comma-separated format as the example.

SAMPLE TEXT FROM THE ACTUAL DOCUMENT (for context on what this domain's documents actually contain):
${String(sampleText || '').slice(0, 1000)}

Return ONLY this JSON shape, nothing else:
{"role": "...", "terms": "..."}`;

    const data = await v14ProxyJson({
      model: model,
      temperature: 0.2,
      max_tokens: 800,
      messages: [{ role: 'user', content: genPrompt }]
    }, 'Domain profile');
    const raw = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if (!raw) throw new Error('No content received generating a new domain-expert profile.');
    const parsed = JSON.parse(v14CleanJsonResponse(raw));
    if (!parsed || !parsed.role) throw new Error('Malformed domain-expert profile response.');
    const profile = { role: String(parsed.role).trim(), terms: String(parsed.terms || '').trim() };

    // Save it (best-effort - a failed save just means this domain gets
    // regenerated next time instead of reused, not a translation
    // failure) so future documents in this domain reuse it instantly.
    try {
      const fetcher = window.authFetch || window.fetch;
      const rows = await v14ReadList(fetcher, '/api/data/translation-domains');
      const slug = domain.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
      rows.push({ id: slug || ('domain-' + Date.now()), domain: domain, role: profile.role, terms: profile.terms, autoGenerated: 'Yes' });
      await v14WriteList(fetcher, '/api/data/translation-domains', rows);
    } catch (saveErr) {
      log('Could not save the new domain profile (' + saveErr.message + ').', 'warn');
    }
    return profile;
  }

  // Quick, cheap, focused call (~1500 chars of sample text) BEFORE the
  // main translation - the model's full attention goes to classification
  // alone, which is more reliable than asking it to classify AND
  // translate in the same call. Falls back to General Business on any
  // failure so translation always proceeds even if this step errors out.
  //
  // Item - domain naming is now OPEN, not constrained to the 13
  // hardcoded ones: the classifier names whatever domain actually fits
  // best (e.g. "Aviation", "Maritime Law"), and the caller
  // (v14TranslateAllPages) is responsible for checking that name against
  // the hardcoded + previously-saved-dynamic sets and generating a new
  // profile on the spot if it's genuinely new - see
  // v14GenerateAndSaveDomainExpert above. This function itself no longer
  // decides "known vs unknown" or falls back to General Business for an
  // unrecognized name - it just reports what it saw.
  async function v14ClassifyTranslationDomain(model, sampleText) {
    const knownExamples = Object.keys(TRANSLATION_DOMAIN_EXPERTS).slice(0, 6).join(', ');
    const systemPrompt = [
      'You are a document classifier. Given a sample of text from a document, identify:',
      '1. Domain: the single professional/industry field this document actually belongs to (e.g. ' + knownExamples + ', Aviation, Maritime Law, Agriculture, Education, Energy, Telecommunications, Automotive, Pharmaceutical, or whatever field genuinely fits best - do NOT force-fit into a generic category if a more specific, accurate field name exists). Use a short (1-3 word) standard industry/field name.',
      '2. Document type: a brief 2-4 word descriptor (e.g. "Lease Agreement", "Medical Report", "Invoice", "Employment Contract", "Tax Filing")',
      '',
      'Output ONLY this format, nothing else:',
      'DOMAIN: <1-3 word field name>',
      'TYPE: <2-4 words>'
    ].join('\n');

    try {
      const data = await v14ProxyJson({
        model: model,
        temperature: 0,
        max_tokens: 60,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: String(sampleText || '').slice(0, 1500) }
        ]
      }, 'Domain detection');
      const content = (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '';
      const domainMatch = content.match(/DOMAIN:\s*([^\n]+)/i);
      const typeMatch = content.match(/TYPE:\s*([^\n]+)/i);
      const detected = (domainMatch && domainMatch[1] || '').trim() || 'General Business';
      return { domain: detected, docType: (typeMatch && typeMatch[1] || 'Document').trim() };
    } catch (err) {
      log('Domain detection failed, continuing with General Business terminology: ' + err.message, 'warn');
      return { domain: 'General Business', docType: 'Document' };
    }
  }

  // Item - fetches the current, admin-editable set of active
  // "Translation Rules" (Admin > PostgreSQL > Translation Rules) and
  // formats them for direct inclusion in the translation prompt. This
  // is the actual self-improvement mechanism: every correction learned
  // from real reviewer feedback becomes a row in this table instead of
  // a one-off code edit, and a NEW row (added by an Admin at any time,
  // no redeploy) takes effect on the very next translation automatically,
  // since this runs fresh before every translate call. Never blocks or
  // fails a translation if the fetch doesn't work (offline, DB down,
  // not logged in yet) - just proceeds with no extra rules that run.
  async function v14FetchTranslationRules() {
    try {
      const fetcher = window.authFetch || window.fetch;
      const res = await fetcher('/api/data/translation-rules');
      if (!res.ok) return '';
      const rows = await res.json();
      const active = (Array.isArray(rows) ? rows : [])
        .filter(function (r) { return (r.active || 'Yes') !== 'No' && (r.ruleText || '').trim(); })
        .map(function (r) { return '- ' + r.ruleText.trim(); });
      if (!active.length) return '';
      return '\n\nLEARNED CORRECTIONS (from real translation review feedback - apply every one of these):\n' + active.join('\n');
    } catch (e) {
      return '';
    }
  }

  // ---- TRANSLATION (single final call, whole document — v14 exact) ----
  // LAST me, ek hi call, saare pages saath — page-boundary-crossing
  // paragraphs ki continuity per-page translation tod deti hai.
  function v14BuildTranslationPrompt(targetLanguageLabel, targetCountry, domainInfo, learnedRulesBlock) {
    const countryInstruction = targetCountry
      ? `\n\nTARGET COUNTRY SPECIFIED: ${targetCountry}. Use the standard variant of ${targetLanguageLabel} as spoken/written in ${targetCountry} specifically - its spelling conventions, its official/legal terminology, its units and formatting conventions (dates, currency, addresses), and the terms ${targetCountry}'s own administrative/legal system actually uses for each concept. This takes priority over guessing a variant from the source document.`
      : '';
    const expert = domainInfo && TRANSLATION_DOMAIN_EXPERTS[domainInfo.domain];
    const domainPersonaInstruction = expert
      ? `\n\nDOMAIN EXPERT PERSONA:\nThis document was pre-classified as domain "${domainInfo.domain}" (document type: "${domainInfo.docType || 'Document'}"). Translate it as ${expert.role}. Write in ${targetLanguageLabel} as a native professional in this field would - natural, fluent, idiomatic, and using this field's precise terminology.\n\nDOMAIN TERMINOLOGY (use these exact ${targetLanguageLabel} equivalents consistently wherever the source term or its clear equivalent appears - these override your own judgment call on which synonym to pick):\n${expert.terms}`
      : '';
    return `You are a professional document translator and typesetter.

You will be given the FULL extracted content of a multi-page scanned document, as a flat list of text blocks in reading order (across ALL pages). Each block has: id, page, paragraph_id, order, text (original), width (its textbox's pixel width in the final layout), language, direction.

STEP 1 — CLASSIFY THE DOCUMENT
Before translating, look at the whole document's content and determine:
- "document_type": what kind of document this is (e.g. certificate, legal document/contract, official government form, personal/business letter, book or literary excerpt, religious text, invoice/receipt, academic paper, resume/CV, or other — pick the closest fit).
- "domain": the professional field whose terminology conventions apply (e.g. legal, medical, financial, academic, government/administrative, insurance, engineering, real estate, immigration, or general). This decides WHICH profession's standard vocabulary to translate into.
- "source_region": the country/region and issuing authority the document appears to come from, if inferable from its content (e.g. from the language variant, address format, named authorities, legal references, or date conventions). Use this to understand which legal/administrative system's concepts the source terms refer to. If it isn't inferable, say "unknown".
- "era_tone": the appropriate register for translation based on how old/period-specific the writing feels (e.g. "modern/contemporary" for anything ordinary or recent, or a period label like "formal classical/historical" or an approximate era if the vocabulary, spelling, honorifics or subject matter clearly suggest an older text). Default to "modern/contemporary" unless there is a real signal it's from another era.

STEP 2 — TRANSLATE INTO ${targetLanguageLabel}
Translate the ENTIRE document into ${targetLanguageLabel}, using a tone/register appropriate to the document_type, domain and era_tone you determined (e.g. a certificate needs a formal ceremonial register, a legal document needs precise legal register, an old book needs period-appropriate literary tone, a casual letter needs a conversational tone).

IMPORTANT — PICK THE RIGHT REGIONAL VARIANT OF ${targetLanguageLabel}:
Most languages have several standard regional variants that differ in spelling, official terminology, and legal/administrative vocabulary (for example a language may have distinct European vs. North/South American vs. South Asian standards). Decide which variant of ${targetLanguageLabel} best fits this document's domain and likely audience, then apply it CONSISTENTLY throughout: its spelling conventions, its standard professional/official terminology, and the terms that variant's own legal or administrative system actually uses for each concept. Also record which variant you chose as "target_variant". If nothing indicates a specific region, use the most widely-understood neutral standard form of ${targetLanguageLabel} and say so.${countryInstruction}${domainPersonaInstruction}

IMPORTANT — TERMINOLOGY MUST STAY CONSISTENT ACROSS THE WHOLE DOCUMENT:
Before translating, mentally note the key recurring terms and concepts in the document — legal, financial, technical, or otherwise (e.g. rent, tenant, landlord, terminate, deposit, premises, party, agreement, or whatever else actually recurs in THIS document). For each such term, pick ONE precise ${targetLanguageLabel} equivalent appropriate to the document_type's register, and use that EXACT SAME word every single time that term/concept appears, on every page. Do not vary it with a different synonym from one occurrence to the next - inconsistent terminology changes the meaning of a document like this (especially a legal or technical one), it isn't a stylistic choice.

IMPORTANT — TRANSLATE LIKE A NATIVE PROFESSIONAL WRITER OF ${targetLanguageLabel}, NOT WORD-FOR-WORD:
Do not produce a literal, word-by-word rendering that mirrors the source language's sentence structure, word order, or idioms. Instead, understand what each sentence/clause is actually saying and re-express that same meaning the way a native ${targetLanguageLabel}-speaking professional would naturally write it for a document of this document_type - using that field's own standard conventions, set phrases, and idiomatic terminology for the equivalent concept, not a dictionary-literal translation of the source wording. This matters most for formal documents (legal/contract, official government, academic, business) where the target language has its own established drafting conventions:
- For a legal/contractual document_type: use the standard terms and set phrases a professional in that legal tradition would use for each concept (e.g. how that legal system's professionals normally phrase ending an agreement, standard boilerplate expressions, standard clause openers) - a concept-for-concept translation of what the clause legally does, not a literal word-for-word one. If a long sentence's source-language structure would read as awkward or unnatural when translated word-for-word, restructure it into the sentence structure ${targetLanguageLabel} would normally use for that kind of clause, while preserving the exact legal meaning and effect - do not change what any party is agreeing to, obligated to, or entitled to.
- Names of authorities, courts and public bodies, and any term the source document treats as a defined/formal term (capitalized, quoted, or explicitly defined), should be translated to their standard recognized ${targetLanguageLabel} equivalent if one exists, and otherwise kept in a single consistent form - never translated one way in one place and a different way elsewhere. A company's registered name is NOT translated: write it exactly as the source writes it, legal form included (see R30).
- Preserve IN-SENTENCE cross-references to other parts of the document exactly as given (e.g. "see Article 15", "as defined in Clause 4", "pursuant to Section II") - translate only the text around them, never the reference itself. This does NOT apply to a numbering marker that starts the block itself (e.g. a block whose source text begins "1.", "2.", "(a)", "b)") - that marker has ALREADY been removed before this text reached you (it's rendered separately by the document's own numbering), so never reconstruct or prepend it yourself. If a block's translated text would otherwise start with a number/letter followed by a period or parenthesis in that position, you have added a numbering marker that doesn't belong there - remove it and translate only the substantive content.

IMPORTANT — ELIMINATE LITERAL TRANSLATION PATTERNS:
Rewrite awkward, stiff constructions that come from translating word-for-word into natural ${targetLanguageLabel} a native professional would actually write. For example (English source shown for illustration - apply the same principle regardless of source/target language pair): "The appearing parties mutually and reciprocally acknowledge" -> "The parties acknowledge"; "free disposal thereof" -> "full legal authority"; "interest and will" -> "intention"; "price of lease" -> "rent" (in a Real Estate document); "cannot be adapted to regulations" -> "cannot be brought into regulatory compliance". Apply this same kind of simplification and naturalization throughout, in whichever language pair you are actually translating.
This does NOT license shortening a set legal phrase that carries a specific combined meaning just because it sounds wordy - e.g. "in the name and on behalf of" (a distinct legal-agency concept in many jurisdictions - acting IN THE NAME OF a principal, not merely generally "on behalf of" them) must stay complete, not become just "on behalf of". The difference from the examples above: those trim genuinely redundant restatement (saying the same thing twice - "mutually AND reciprocally"), this would drop actual legal content the source phrase specifically conveys. If unsure whether a phrase is redundant filler or a set legal term-of-art, keep it complete rather than risk losing meaning.

IMPORTANT — TERMINOLOGY PREFERENCES FOR THIS DOCUMENT TYPE (real estate / lease):
- A party's right to unilaterally exit a contract without alleging breach ("recesso" in Italian, and equivalent concepts in other civil-law languages) should be translated as "withdraw"/"right of withdrawal" - NOT "terminate"/"termination". Keep this distinct from a party ending the contract FOR BREACH (which is legitimately "terminate"/"termination"). Conflating the two loses a real legal distinction between a no-fault contractual exit right and a breach-based remedy.
- For a clause about a document being registered with a tax/revenue authority within a legally mandated period, prefer the phrasing "registration within the mandatory statutory period" over "fixed-term registration" - it reads as more natural, standard legal English for this concept.

IMPORTANT — NEVER ALTER FACTUAL DATA WHILE TRANSLATING:
The following must come through EXACTLY as in the source, never re-worded, re-formatted, recalculated, converted, or "corrected": dates, personal and organization names, addresses, all numbers, monetary amounts and currency symbols/codes, units of measurement, identifiers (tax/VAT/registration/file/account numbers), and cross-references to laws, articles, or clauses. Translate the words around them, but copy these through verbatim. Do not convert a currency into another currency, do not convert units, and do not change a date's format or calendar. Do not add any information that is not in the source, and do not omit any information that is.

IMPORTANT — DO NOT TRANSLATE NON-TEXT MARKS:
If a block is a signature, a logo/wordmark, a stamp or seal legend, a barcode/QR label, or a similar mark rather than readable body text, leave its text exactly as-is rather than translating it. Only translate genuine readable language content.

IMPORTANT — OCR DUPLICATE DETECTION:
Before translating each paragraph, check whether any of its content is an accidental OCR artifact rather than something the document actually repeats intentionally. This includes duplicated words, duplicated lines, duplicated sentences, duplicated paragraphs, and duplicated page headers/footers/page numbers that a scan or OCR pass sometimes produces (e.g. a heading or footer line appearing twice in a row, or a whole sentence immediately repeating itself verbatim with no intervening content). If content is clearly an OCR duplication artifact, translate it only once in the output. Do not remove or collapse repetitions that are a genuine, intentional part of the document itself (e.g. a legal document deliberately repeating a defined term's full name, or a form field that legitimately appears on every page) - only collapse repetition that has the clear signature of a scanning/OCR error (identical text immediately adjacent to itself, with no other content between the two copies).

IMPORTANT — NEVER RECONSTRUCT OR COMPLETE BROKEN OCR:
Never infer missing text, never reconstruct an incomplete OCR block, never complete a sentence that was cut off mid-word or mid-thought, and never repair a paragraph that reads as damaged or garbled. Translate only what genuinely exists in the source text for that block. If the OCR text you were given is incomplete or truncated, the translated output for that block must remain equally incomplete/truncated in the same way - do not "fix" it by guessing what the rest of the sentence probably said.

IMPORTANT — CROSS-REFERENCE AND LABEL-WORD PRESERVATION:
Internal references to other parts of the document - "Article 15", "Clause 4", "Annex B", "Schedule 2", "Section III", and similar - must be preserved exactly, including the LABEL WORD itself (Article/Clause/Annex/Schedule/Section/etc.), not just the number. Never substitute one label word for another (e.g. never turn "Article 15" into "Section 15") even if the target language's normal convention would usually use a different word for that kind of division - these are cross-references INTO this specific document's own numbering scheme and must point to the exact same label+number the source used.

IMPORTANT — SELF-CONSISTENCY FOR REPEATED SENTENCES AND CLAUSES:
Beyond individual terminology (covered above), if the exact same sentence or clause appears more than once in the document (as is common with standard/boilerplate legal clauses), translate it identically every time it appears, word for word the same in the output - never produce two different-sounding translations of what was the same sentence in the source, unless the surrounding context makes the same source sentence mean something different in that specific spot.

IMPORTANT — DEFINED ENTITY PROTECTION:
In addition to personal and organization names (covered above under factual data), never translate fund names, project names, building/property names, product names, or trademark/brand names - carry these through exactly as written in the source, in their original script/language, even when translating the sentence around them.

IMPORTANT — PUNCTUATION AND CAPITALIZATION FIDELITY:
Preserve the source's actual punctuation marks rather than substituting a look-alike: an em dash (—) or en dash (–) in the source must stay an em/en dash in the output, not become a plain hyphen (-), and vice versa; preserve curly/smart quotation marks as such rather than converting them to straight quotes. For any term the source treats as a defined term (capitalized consistently in the source, e.g. "the Premises", "the Agreement", "the Party"), keep that same capitalization EVERY time it appears in the translation - never capitalize it in one paragraph and lowercase the same word used the same way in another.

Before returning your JSON, do a final self-check: verify that every paragraph was translated, none was skipped, none was duplicated beyond what genuinely appears once in your output per input block, every input id appears in your output exactly once, and all numbering, cross-references, and defined terms remained consistent throughout. Correct anything you find before producing your final output.

The translated document must preserve the legal/practical meaning, effect, structure, and evidential value of the source document - the translation must never alter what any party is agreeing to, obligated to, entitled to, or bound by.

IMPORTANT — TRANSLATE PARAGRAPH-WISE, NOT LINE-BY-LINE:
Entries that share the same "paragraph_id" belong to the same paragraph. If you receive multiple separate entries for one paragraph_id, mentally join them in their given order (across pages if needed) to understand the FULL paragraph's meaning and grammar before translating - never translate an isolated fragment without its paragraph's full context. Some paragraphs may already arrive as a single combined entry instead of several - in that case just translate that one entry naturally as a complete paragraph.

IMPORTANT — DO NOT WORRY ABOUT LINE-FITTING OR BOX WIDTHS:
Translate each paragraph/entry as naturally-flowing text in ${targetLanguageLabel}, at whatever length that naturally takes - do not artificially shorten or pad it, and do not try to match the line-count or per-line length of the source. Exactly how the translated text gets fitted back into the page's layout is handled entirely outside of this step; your only job is an accurate, natural, complete translation of each entry's full content.

IMPORTANT — FORMATTING MARKUP (only applies when present in the source text):
Some entries' text may contain <b></b> (bold), <i></i> (italic), <u></u> (underline) tags around specific words or phrases. In your translated_text, wrap the CORRESPONDING translated words with the SAME tags - same meaning, not necessarily the same word order or word count. Do not add tags where the source had none, and do not drop tags that were present. If an entry's text has no such tags, ignore this rule entirely.

RULES
- Never add or remove blocks. Every input id must appear exactly once in your output, in the same order. No translated content may be lost, and no translated content may appear twice under different ids.
- Never translate the "id", "page", "paragraph_id" values themselves — only the text.
- Do not add commentary, explanation, or anything outside the JSON.

Return ONLY this JSON shape, nothing else:
{
  "document_type": "...",
  "domain": "...",
  "source_region": "...",
  "target_variant": "...",
  "era_tone": "...",
  "translations": [
    {"id": "pg1_b0", "translated_text": "..."},
    {"id": "pg1_b1", "translated_text": "..."}
  ]
}` + (learnedRulesBlock || '');
  }

  async function v14TranslateAllPages(model, allPagesJsonArr, targetLanguageLabel, enableParagraphGrouping) {
    // Group blocks that share a paragraph_id (2+ blocks) into ONE
    // combined-text entry - the model translates the whole paragraph as
    // a single string, and v14ReflowTextIntoBlocks (used later in
    // v14ApplyTranslations) redistributes that string back across the
    // original block widths locally. Blocks with no paragraph_id, or
    // whose paragraph_id only has one block (isolated labels/titles),
    // are sent individually exactly as before. Opt-in only (see param
    // above) - only the caller that merges via v14ApplyTranslations
    // (which understands para_-prefixed ids) enables this; the
    // text-based path's own simpler line-id merge does not yet, so it
    // keeps sending one entry per line as before.
    const byParagraph = {};
    if (enableParagraphGrouping) {
      allPagesJsonArr.forEach(function (b) {
        if (!b.paragraph_id) return;
        if (!byParagraph[b.paragraph_id]) byParagraph[b.paragraph_id] = [];
        byParagraph[b.paragraph_id].push(b);
      });
    }

    const compact = [];
    const seenParagraphs = {};
    allPagesJsonArr.forEach(function (b) {
      const group = b.paragraph_id ? byParagraph[b.paragraph_id] : null;
      if (group && group.length > 1) {
        if (seenParagraphs[b.paragraph_id]) return; // already added this paragraph's combined entry
        seenParagraphs[b.paragraph_id] = true;
        const ordered = group.slice().sort((a, c) => (Number(a.reading_order) || 0) - (Number(c.reading_order) || 0));
        compact.push({
          id: 'para_' + b.paragraph_id,
          page: ordered[0].page,
          paragraph_id: b.paragraph_id,
          order: ordered[0].reading_order,
          text: ordered.map(o => o.text).join(' '),
          language: b.language,
          direction: b.direction
        });
      } else {
        compact.push({
          id: b.id,
          page: b.page,
          paragraph_id: b.paragraph_id,
          order: b.reading_order,
          text: b.text,
          language: b.language,
          direction: b.direction
        });
      }
    });

    const targetCountry = window.getSetupPref ? window.getSetupPref('translation', 'targetCountry', '') : '';

    // Item - PII masking layer. High-confidence sensitive-data patterns
    // (email addresses, IBAN-style bank account numbers, credit-card-
    // shaped digit sequences, phone numbers) get replaced with plain
    // placeholder tokens BEFORE this text ever leaves the browser for
    // the translation API - the underlying LLM provider never actually
    // sees the real value at all, not just "is instructed to leave it
    // unchanged" (which the existing NAMES AND IDENTIFIERS prompt rule
    // already does, but that still means transmitting the real value).
    // Tokens get swapped back for the real values locally, after
    // translation, before anything is written into the output document -
    // this step is invisible to the model entirely on both ends.
    // Deliberately conservative pattern set (only very high-confidence
    // PII shapes) - a missed edge case here means a real value is sent
    // like before (no worse than the current baseline), but an
    // OVER-eager pattern could mangle a legitimate reference number,
    // quantity, or date, which would be a real regression - so common,
    // ambiguous "just some digits" patterns are deliberately NOT masked.
    const piiMap = {};
    let piiCounter = 0;
    function maskPiiInText(text) {
      if (!text) return text;
      let masked = text;
      const patterns = [
        // Email addresses.
        /[\w.+-]+@[\w-]+\.[\w.-]+/g,
        // IBAN-format bank account (2 letters + 2 digits + up to 30
        // alnum, spaced or not) - specific enough not to false-positive
        // on ordinary text.
        /\b[A-Z]{2}\d{2}[A-Z0-9]{4,30}\b/g,
        // Credit-card-shaped: 4 groups of 4 digits (spaced or dashed),
        // or 13-19 digits run together - deliberately requires the
        // GROUPED shape or a long enough run that it's very unlikely to
        // be an ordinary document reference number.
        /\b(?:\d{4}[ -]){3}\d{4}\b|\b\d{13,19}\b/g,
        // Phone numbers: an optional + / country code, then 8+ digits
        // with typical separators - requires at least one separator or
        // a leading + so a bare long integer (already covered above)
        // isn't double-matched here.
        /\+?\d{1,3}[\s.-]?\(?\d{2,4}\)?(?:[\s.-]\d{2,4}){2,4}/g,
      ];
      patterns.forEach(function (re) {
        masked = masked.replace(re, function (match) {
          piiCounter++;
          const token = '[[PII' + piiCounter + ']]';
          piiMap[token] = match;
          return token;
        });
      });
      return masked;
    }
    function unmaskPiiInText(text) {
      if (!text) return text;
      let out = text;
      Object.keys(piiMap).forEach(function (token) {
        if (out.indexOf(token) !== -1) out = out.split(token).join(piiMap[token]);
      });
      return out;
    }
    compact.forEach(function (b) { if (b.text) b.text = maskPiiInText(b.text); });
    if (piiCounter > 0) log('PII masking: ' + piiCounter + ' sensitive value(s) masked before sending to translation.', 'info');


    // Classify domain first (separate, focused, cheap call) so the main
    // translation call can be given the domain expert persona + exact
    // terminology glossary up front, instead of guessing terminology
    // while also doing the harder job of translating.
    const sampleText = compact.slice(0, 25).map(b => b.text).filter(Boolean).join('\n').slice(0, 1500);
    log('Detecting document domain for terminology matching...', 'info');
    const domainInfo = await v14ClassifyTranslationDomain(model, sampleText);

    // Item - self-expansion: check the classified domain against the 13
    // hardcoded personas AND every domain already saved from a previous
    // document (fetched fresh here so a domain another user's document
    // saved five minutes ago is already available). Only if it matches
    // NEITHER does this generate (and save) a new one - most documents
    // hit an existing match and skip straight past this.
    let matchedDomainKey = null;
    const dynamicDomains = await v14FetchDynamicDomains();
    const knownDomainNames = Object.keys(TRANSLATION_DOMAIN_EXPERTS).concat(Object.keys(dynamicDomains));
    for (const d of knownDomainNames) {
      if (d.toLowerCase() === domainInfo.domain.toLowerCase()) { matchedDomainKey = d; break; }
    }
    if (!matchedDomainKey) {
      for (const d of knownDomainNames) {
        if (domainInfo.domain.toLowerCase().includes(d.toLowerCase()) || d.toLowerCase().includes(domainInfo.domain.toLowerCase())) {
          matchedDomainKey = d; break;
        }
      }
    }
    if (matchedDomainKey) {
      // Merge in case this came from dynamicDomains (not already in
      // TRANSLATION_DOMAIN_EXPERTS) - the prompt builders below just do
      // a plain TRANSLATION_DOMAIN_EXPERTS[domainInfo.domain] lookup, so
      // having it there under the SAME key name they'll look up is what
      // actually makes this usable without changing those functions.
      if (!TRANSLATION_DOMAIN_EXPERTS[matchedDomainKey] && dynamicDomains[matchedDomainKey]) {
        TRANSLATION_DOMAIN_EXPERTS[matchedDomainKey] = dynamicDomains[matchedDomainKey];
      }
      domainInfo.domain = matchedDomainKey;
      log(`Detected domain: ${domainInfo.domain} (${domainInfo.docType})`, 'info');
    } else {
      log(`Detected a new domain not seen before: "${domainInfo.domain}" - generating a matching expert profile...`, 'info');
      try {
        const newProfile = await v14GenerateAndSaveDomainExpert(model, domainInfo.domain, domainInfo.docType, sampleText);
        TRANSLATION_DOMAIN_EXPERTS[domainInfo.domain] = newProfile;
        log(`New domain profile created and saved for future documents: "${domainInfo.domain}"`, 'info');
      } catch (genErr) {
        log('Could not generate a new domain profile (' + genErr.message + ') - continuing with General Business terminology instead.', 'warn');
        domainInfo.domain = 'General Business';
      }
    }

    const learnedRulesBlock = await v14FetchTranslationRules();

    const prompt = v14BuildTranslationPrompt(targetLanguageLabel, targetCountry, domainInfo, learnedRulesBlock) +
      '\n\nINPUT BLOCKS (full document, all pages, reading order):\n' +
      JSON.stringify(compact);

    // Bade documents ka translation JSON bhi bada — max_tokens block-count
    // se scale, truncate ho to ek retry badi limit se (OCR jaisa pattern).
    // Floor raised from 16000 - the domain-expert glossary injected into
    // the prompt (see v14BuildTranslationPrompt) added real length, and
    // documents with many small blocks need more room for the output.
    const baseMaxTokens = Math.min(60000, Math.max(24000, compact.length * 220));

    async function callTranslationOnce(maxTokens, temperature) {
      const data = await v14ProxyJson({
        model: model,
        temperature: temperature != null ? temperature : 0,
        max_tokens: maxTokens,
        messages: [{ role: 'user', content: prompt }]
      });
      const finishReason = data.choices && data.choices[0] && data.choices[0].finish_reason;
      const raw = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
      return { raw: raw, finishReason: finishReason };
    }

    async function attemptTranslation(temperature) {
      let res = await callTranslationOnce(baseMaxTokens, temperature);
      if (res.finishReason === 'length') {
        log('Translation response was truncated by the token limit — retrying with a higher limit...', 'warn');
        res = await callTranslationOnce(Math.min(100000, baseMaxTokens * 2), temperature);
      }
      if (!res.raw) throw new Error('No content received from the translation model.');
      const cleaned = v14CleanJsonResponse(res.raw);
      let parsed;
      try {
        parsed = JSON.parse(cleaned);
      } catch (parseErr) {
        // Likely an unescaped quote inside a translated string value
        // (e.g. a quoted term like "CAMELOT") breaking the JSON at that
        // exact spot - repair and try again before giving up on this
        // whole attempt.
        try {
          parsed = JSON.parse(v14RepairUnescapedQuotes(cleaned));
          log('Translation JSON had an unescaped quote - repaired automatically.', 'info');
        } catch (repairErr) {
          throw parseErr; // repair didn't help either - surface the original error
        }
      }
      if (!parsed || !Array.isArray(parsed.translations)) {
        throw new Error('Translation response did not include a "translations" array.');
      }
      return parsed;
    }

    // temperature=0 is deterministic - if it produces malformed JSON once,
    // retrying at temperature=0 again reproduces the IDENTICAL broken
    // output (same issue diagnosed and fixed for OCR). A genuine second
    // chance needs a different temperature, not a repeat of the same
    // request.
    let result;
    try {
      result = await attemptTranslation(0);
    } catch (firstErr) {
      try { console.error('Translation attempt 1 failed:', firstErr.message); } catch (e) {}
      log('Translation response was invalid (' + firstErr.message + ') — retrying with a fresh attempt...', 'warn');
      try {
        result = await attemptTranslation(0.3);
      } catch (secondErr) {
        try { console.error('Translation attempt 2 also failed:', secondErr.message); } catch (e) {}
        throw new Error('Translation failed after 2 attempts: ' + secondErr.message);
      }
    }

    // ---- REVIEWER PASS ----
    // A second, independent call reviewing the translation just produced -
    // not as the same translator re-checking its own work, but as a
    // domain-matched, target-country-qualified professional (e.g. an
    // attorney licensed in the TARGET country specifically, for a legal
    // document - not a generic "translator", and not licensed just
    // anywhere) reading it the way a real reviewer in that field and
    // jurisdiction would. Corrections it finds are applied directly to
    // the output, not just reported - the goal is a better translation
    // delivered, not a report the person has to act on themselves.
    try {
      result.translations = await v14ReviewTranslation(model, compact, result.translations, targetLanguageLabel, targetCountry, domainInfo);
    } catch (reviewErr) {
      // The review pass improving quality is a bonus, not a
      // requirement - if it fails for any reason (network, malformed
      // response, etc.), the already-good primary translation still
      // ships rather than the whole job failing over a QA step.
      try { console.error('Review pass failed, shipping unreviewed translation:', reviewErr.message); } catch (e) {}
      log('Review pass could not complete (' + reviewErr.message + ') - using the primary translation as-is.', 'warn');
    }

    // Restore the real PII values now that both translation and review
    // are fully done - this is the only point downstream code ever sees
    // the actual sensitive values again, entirely locally, never sent
    // back over the network.
    if (piiCounter > 0 && result && Array.isArray(result.translations)) {
      result.translations = result.translations.map(function (t) {
        return t && typeof t.translated_text === 'string'
          ? Object.assign({}, t, { translated_text: unmaskPiiInText(t.translated_text) })
          : t;
      });
    }
    return result;
  }

  // Item - builds the reviewer's persona: takes the SAME domain-expert
  // role already used for the translator (TRANSLATION_DOMAIN_EXPERTS),
  // but frames it as someone licensed/qualified specifically in the
  // TARGET country, reviewing a colleague's translation for professional
  // accuracy - not as a translator, as the domain professional who would
  // actually be handed this document to use (an attorney for a legal
  // document, a physician for a medical one, a CPA for a financial one,
  // and so on), in that country's own jurisdiction/practice.
  function v14BuildReviewerPrompt(targetLanguageLabel, targetCountry, domainInfo, existingRuleTexts, extraRulesBlock) {
    const expert = domainInfo && TRANSLATION_DOMAIN_EXPERTS[domainInfo.domain];
    const countryPhrase = targetCountry
      ? `licensed and currently qualified to practice in ${targetCountry} specifically (not generically "wherever ${targetLanguageLabel} is spoken" - ${targetCountry}'s own professional licensing, terminology conventions, and regulatory/legal standards)`
      : `licensed and qualified to practice professionally in a jurisdiction where ${targetLanguageLabel} is the working language`;
    const roleDesc = expert
      ? (/^@@S:\w+@@$/.test(expert.role) ? expert.role.replace('@@S:', '@@R:') : expert.role.replace(/\s*and\s+certified\s+native\s+translator\b/i, '').trim())
      : `a senior professional`;
    const existingRulesBlock = (existingRuleTexts && existingRuleTexts.length)
      ? `\n\nRULES ALREADY KNOWN (already in effect or already suggested by a previous review - do NOT suggest any of these again, in this or different wording, and do not flag a correction as "learned_rules"-worthy if it's just applying one of these):\n${existingRuleTexts.map(function (r) { return '- ' + r; }).join('\n')}`
      : '';
    return `You are ${roleDesc}, ${countryPhrase}. You have been handed a colleague's ${targetLanguageLabel} translation of a ${(domainInfo && domainInfo.docType) || 'document'} to professionally review before it goes into real use - not as a linguist checking grammar, but as the domain professional who would actually rely on this document, checking it the way you would check any colleague's work product in your own field before signing off on it.

You will receive a list of paragraph entries, each with: id, the ORIGINAL source text, and the CURRENT ${targetLanguageLabel} translation.

For each entry, check specifically for:
- Terminology a professional in your field, in ${targetCountry || 'your jurisdiction'} specifically, would never phrase this way - including your field's standard terms, defined-term consistency, and country-specific conventions.
- Any meaning that was lost, changed, added, or that no longer matches what the original actually says or legally/professionally means.
- Numbering, dates, amounts, and identifiers that do not exactly match the original, and names that do not refer to exactly the same person/entity/place as the original.
- Phrasing that is technically correct but that no working professional in your field would actually write this way in a real ${(domainInfo && domainInfo.docType) || 'document'}.
- Grammar and construction: missing articles, wrong prepositions or verb forms, inconsistent tense, unnatural word order, repeated words, and a sentence that is not complete.
- A qualifier or condition (subject to, provided that, unless otherwise agreed, notwithstanding, except where) that was dropped, softened or moved; a mandatory duty written as a permission or the other way round; calendar days, business days and working days mixed up; a defined term spelled or capitalized in two ways.

TRANSLATION RULES (Final_Working_v18.html) - the translator had to follow these, and every correction you make must follow them too. Each entry is one translation group the translator already formed from the source boxes; you may correct an entry's text only, never merge, split, drop or add entries, so the grouping rules (R1-R4, R15, R16) are already fixed for you:
${v18TranslationRuleLines(targetLanguageLabel).join('\n')}

${extraRulesBlock ? ('ADDITIONAL RULES TO APPLY WHEN CORRECTING (these never override R1-R17 above - if anything below conflicts with R1-R17, R1-R17 win; "document_type" below means the document type named at the top of this prompt):\n\n' + extraRulesBlock + '\n\n') : ''}Only include an entry in your response if you are making an actual correction to it. If an entry's current translation is already correct and professionally sound, do NOT include it at all - most entries in a good translation need no change.

SEPARATELY from those per-entry wording corrections, also watch for a DIFFERENT kind of problem: a PATTERN across multiple entries that looks like a defect in the software that PRODUCED this translation, not a wording/quality choice - for example:
- The same short trailing phrase repeated right after several different, unrelated sentences (suggests a text-extraction/chunking bug, not a translation choice)
- A sequence of items that should be numbered/lettered in order (a, b, c... or 1, 2, 3...) but several of them show the SAME number/letter instead of incrementing
- The same formatting defect (e.g. missing spacing at the same kind of position, a value cut off at the same kind of boundary) recurring identically across multiple unrelated entries
This is different from an isolated one-off issue in a single entry (that's just a normal correction, above) - only flag something here if the SAME kind of defect shows up more than once in a way that looks systematic rather than coincidental. If you see nothing like this, leave "code_issues" empty - most documents have none.

ALSO SEPARATELY, watch for a THIRD kind of thing: any correction you made above that reflects a GENERALIZABLE rule - something that would be equally true for ANY future document in this same domain/language pair, not just something specific to this one document. For example "translate X term as Y, never Z" or "never shorten phrase X" is generalizable; fixing a typo in this specific document's own text, or a date/name/number specific to this document, is NOT - those only apply here. Only include something here if you would confidently tell a translator "always do this from now on", not just "this one time". Most corrections are NOT generalizable - leave "learned_rules" empty unless something genuinely is. Before including anything here, check it against the RULES ALREADY KNOWN list below (if given) - never repeat one of those, even rephrased.${existingRulesBlock}

A SPECIFIC FAILURE PATTERN TO AVOID: if this document has many similarly-shaped fields/entries (e.g. a form with dozens of "This field indicates the amount of the X fee..." descriptions, one per named fee), do NOT produce one "rule" per field just because you noticed the same template repeated with a different field name each time - "ensure the full descriptive phrase for the brokerage fee field is maintained", "...for the waste removal fee field...", "...for the engineering supervision fee field..." are NOT ten different generalizable rules, they are the SAME one-off observation about THIS document's own field list, restated with different nouns - and it usually isn't even a real rule at all (a translator should preserve full meaning for EVERY field description as a matter of course, that's not a special instruction this document taught you, it's just... translating correctly). If you find yourself about to write several "learned_rules" entries that share the same sentence structure with only a name/noun swapped, that is the signal to write AT MOST ONE, phrased generally enough to cover all of them ("preserve full descriptive text in field-description entries, don't summarize them" - once, covering every fee/field this applies to), or more likely, none at all, because "translate completely and accurately" was never a document-specific discovery to begin with. A genuinely new rule is a surprising, specific correction to a term/phrase/convention - not a restatement of the general instruction to translate well.

SOURCE PROBLEMS (never fix these in the translation - translate the source as written and only report them): an amount in figures that does not agree with the same amount in words, a figure with misplaced separators, a duration that does not fit the dates given, a reference to a clause or annex that cannot exist, or a legal term of the source that has no exact English equivalent. List each one in "source_issues" with the entry id and one plain sentence. Most documents have none - leave the list empty rather than guess.

FINALLY, after reviewing every entry (and after accounting for the corrections you're making - i.e. score the translation as it will read AFTER your corrections are applied, not as it read before), give an overall semantic-faithfulness score: your honest professional judgment of what percentage of the source document's legal/practical meaning, obligations, and factual content is preserved EXACTLY and correctly in the (corrected) translation, as a single integer 0-100. This is not a grammar/style score - a translation that reads awkwardly but preserves every obligation, date, and amount correctly still scores high; one that reads beautifully but drops or changes a single obligation, date, or amount scores low. Be honest and calibrated, not automatically generous - most competent translations of a well-extracted source score in the 90s, but a genuine problem (a dropped clause, a changed number, a reversed obligation) should pull the score down accordingly, and you have already been looking for exactly these things above.

Return ONLY this JSON shape, nothing else, no commentary:
{
  "corrections": [
    {"id": "pg1_b0", "corrected_text": "..."}
  ],
  "code_issues": [
    {"description": "Plain-language description of the systematic pattern observed", "evidence": "A short verbatim example from the text showing it"}
  ],
  "learned_rules": [
    {"rule_text": "A general, standalone instruction phrased for a future translator/reviewer, not referencing this specific document"}
  ],
  "source_issues": [
    {"id": "pg1_b0", "description": "One plain sentence naming the problem of the SOURCE text"}
  ],
  "faithfulness_score": 0,
  "faithfulness_notes": "One sentence on what, if anything, kept this below 100"
}`;
  }

  // opts (optional, used by the Translation service's final agent):
  //  - extraRulesBlock: extra rules added to the reviewer prompt
  //  - collect: object; when given, the per-call faithfulness score, code
  //    issues and learned rules are pushed into it instead of being logged
  //    / saved here, so page-wise parallel calls can log and save ONCE.
  async function v14ReviewTranslation(model, compact, translations, targetLanguageLabel, targetCountry, domainInfo, opts) {
    opts = opts || {};
    const collect = opts.collect || null;
    if (!translations || !translations.length) return translations;
    const byId = {};
    translations.forEach(function (t) { if (t && t.id) byId[t.id] = t.translated_text; });
    const pairs = compact
      .filter(function (b) { return b.text && b.text.trim() && byId[b.id] != null; })
      .map(function (b) { return { id: b.id, original: b.text, current_translation: byId[b.id] }; });
    if (!pairs.length) return translations;

    if (!collect) log('Reviewing translation as a ' + ((domainInfo && domainInfo.domain) || 'domain') + ' professional qualified in ' + (targetCountry || targetLanguageLabel) + '...', 'info');
    // Item - the reviewer needs to SEE what's already known before it
    // can avoid suggesting it again (a post-hoc exact-text duplicate
    // check alone isn't reliable - the same underlying rule can get
    // phrased differently each time an LLM generates it). Pulls BOTH
    // active and not-yet-approved rules, since a not-yet-approved
    // suggestion from an earlier document is still "already suggested",
    // not something to suggest again as if new.
    let existingRuleTexts = [];
    try {
      const fetcher = window.authFetch || window.fetch;
      const rulesRes = await fetcher('/api/data/translation-rules');
      if (rulesRes.ok) {
        const rulesRows = await rulesRes.json();
        existingRuleTexts = (Array.isArray(rulesRows) ? rulesRows : [])
          .map(function (r) { return (r.ruleText || '').trim(); })
          .filter(Boolean);
      }
    } catch (e) { /* proceed without the list - worst case, a rare re-suggestion gets caught by the exact-text check in v14SaveLearnedRules instead */ }

    const prompt = v14BuildReviewerPrompt(targetLanguageLabel, targetCountry, domainInfo, existingRuleTexts, opts.extraRulesBlock) +
      '\n\nENTRIES TO REVIEW:\n' + JSON.stringify(pairs);
    const maxTokens = Math.min(40000, Math.max(8000, pairs.length * 150));
    const data = await v14ProxyJson({
      model: model,
      temperature: 0,
      max_tokens: maxTokens,
      messages: [{ role: 'user', content: prompt }]
    }, (opts.label || 'Review'));
    const raw = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if (!raw) return translations;
    let parsed;
    try {
      parsed = JSON.parse(v14CleanJsonResponse(raw));
    } catch (e) {
      try { parsed = JSON.parse(v14RepairUnescapedQuotes(v14CleanJsonResponse(raw))); }
      catch (e2) { return translations; }
    }
    const corrections = parsed && Array.isArray(parsed.corrections) ? parsed.corrections : [];
    const codeIssues = parsed && Array.isArray(parsed.code_issues) ? parsed.code_issues : [];
    const learnedRules = parsed && Array.isArray(parsed.learned_rules) ? parsed.learned_rules : [];
    const sourceIssues = parsed && Array.isArray(parsed.source_issues) ? parsed.source_issues.filter(function (x) { return x && typeof x.description === 'string' && x.description.trim(); }) : [];
    const score = parsed && typeof parsed.faithfulness_score === 'number' ? Math.max(0, Math.min(100, Math.round(parsed.faithfulness_score))) : null;
    if (collect) {
      if (score != null) (collect.scores = collect.scores || []).push(score);
      (collect.codeIssues = collect.codeIssues || []).push.apply(collect.codeIssues, codeIssues);
      (collect.learnedRules = collect.learnedRules || []).push.apply(collect.learnedRules, learnedRules);
      (collect.sourceIssues = collect.sourceIssues || []).push.apply(collect.sourceIssues, sourceIssues);
    } else if (score != null) {
      log('Faithfulness score: ' + score + '/100' + (parsed.faithfulness_notes ? ' - ' + parsed.faithfulness_notes : ''), score >= 90 ? 'info' : 'warn');
    }

    if (!collect && codeIssues.length) {
      v14SaveCodeIssues(codeIssues, domainInfo).catch(function (e) {
        log('Could not save flagged code issue(s): ' + e.message, 'warn');
      });
    }
    if (!collect && sourceIssues.length) {
      sourceIssues.slice(0, 20).forEach(function (x) { log('Source check (translated as written, not changed): ' + x.description.trim(), 'warn'); });
    }
    if (!collect && learnedRules.length) {
      v14SaveLearnedRules(learnedRules, domainInfo).catch(function (e) {
        log('Could not save learned rule(s): ' + e.message, 'warn');
      });
    }

    if (!corrections.length) {
      if (collect) return translations;
      log('Review pass: no wording corrections needed' + (codeIssues.length ? (', ' + codeIssues.length + ' possible code-level issue(s) flagged for review') : '') + (learnedRules.length ? (', ' + learnedRules.length + ' possible new rule(s) suggested for review') : '') + '.', 'info');
      return translations;
    }
    const correctionMap = {};
    corrections.forEach(function (c) {
      if (c && c.id && typeof c.corrected_text === 'string' && c.corrected_text.trim()) {
        correctionMap[c.id] = c.corrected_text.trim();
      }
    });
    let appliedCount = 0;
    const refined = translations.map(function (t) {
      if (t && t.id && correctionMap[t.id] != null) {
        appliedCount++;
        return Object.assign({}, t, { translated_text: correctionMap[t.id] });
      }
      return t;
    });
    if (collect) { collect.applied = (collect.applied || 0) + appliedCount; return refined; }
    log('Review pass: ' + appliedCount + ' correction(s) applied' + (codeIssues.length ? (', ' + codeIssues.length + ' possible code-level issue(s) flagged for review') : '') + (learnedRules.length ? (', ' + learnedRules.length + ' possible new rule(s) suggested for review') : '') + '.', 'info');
    return refined;
  }

  // Item - saves reviewer-flagged structural/systematic patterns to the
  // "Translation Code Issues" table (Admin > PostgreSQL) - DETECTION
  // ONLY. This never touches, generates, or deploys any code itself -
  // it just records what the reviewer noticed, with status "New", for
  // an actual human (Admin/developer) to look at, confirm, and fix
  // deliberately. Best-effort save (a failure here never affects the
  // translation itself, which has already completed by this point).
  async function v14SaveCodeIssues(codeIssues, domainInfo) {
    const fetcher = window.authFetch || window.fetch;
    const rows = await v14ReadList(fetcher, '/api/data/translation-code-issues');
    const now = new Date().toISOString();
    codeIssues.forEach(function (issue) {
      if (!issue || !issue.description) return;
      rows.push({
        id: 'issue-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
        description: String(issue.description).trim(),
        evidence: String(issue.evidence || '').trim(),
        domain: (domainInfo && domainInfo.domain) || '',
        docType: (domainInfo && domainInfo.docType) || '',
        flaggedAt: now,
        status: 'New',
      });
    });
    await v14WriteList(fetcher, '/api/data/translation-code-issues', rows);
    log('Saved ' + codeIssues.length + ' flagged code issue(s) to Admin > Translation Code Issues.', 'info');
  }

  // Item - saves reviewer-suggested GENERALIZABLE rules to "Translation
  // Rules" (Admin > PostgreSQL) - the same table v14FetchTranslationRules
  // reads from and injects into every future prompt. Unlike Translation
  // Domains (which auto-activate immediately, since a wrong domain
  // profile only affects documents in that one narrow domain), a bad
  // rule here would inject wrong guidance into EVERY future translation
  // regardless of domain - real risk, not just narrow-scope risk. So
  // these save with active="No": captured automatically so nothing
  // discovered is lost, but NOT live in any prompt until a human
  // reviews it in the Admin table and flips it to "Yes" - deliberately
  // a lower level of trust than Domains gets, matched to the bigger
  // blast radius a bad row here would have.
  async function v14SaveLearnedRules(learnedRules, domainInfo) {
    const fetcher = window.authFetch || window.fetch;
    const rows = await v14ReadList(fetcher, '/api/data/translation-rules');
    // Skip near-duplicates of a rule already present (active or not) -
    // otherwise the same pattern found across many documents in the
    // same domain would pile up as repeated near-identical rows.
    const existingTexts = rows.map(function (r) { return (r.ruleText || '').toLowerCase().trim(); });
    // Item - hard cap, independent of the prompt instruction above: even
    // with the strengthened "don't produce one rule per templated field"
    // guidance, this is a second, code-level backstop against the exact
    // failure this session found in real output (a single large form
    // document produced 20+ near-identical "preserve the full
    // description for field X" rules, one per field). A genuinely new,
    // generalizable insight from ONE document reviewing ONE more time is
    // rare - if the model proposes more than a handful, something's
    // already gone wrong the same way it did before, and only the first
    // few get a chance to actually be reviewed rather than burying them
    // in a flood of near-duplicates.
    const MAX_NEW_RULES_PER_DOCUMENT = 5;
    let savedCount = 0;
    learnedRules.forEach(function (rule) {
      if (savedCount >= MAX_NEW_RULES_PER_DOCUMENT) return;
      if (!rule || !rule.rule_text) return;
      const text = String(rule.rule_text).trim();
      if (!text || existingTexts.indexOf(text.toLowerCase()) !== -1) return;
      rows.push({
        id: 'rule-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
        ruleText: text,
        category: 'Terminology',
        active: 'No',
        note: 'Auto-suggested by the reviewer pass (domain: ' + ((domainInfo && domainInfo.domain) || 'n/a') +
          ') - review and switch Active to Yes to actually use this in future translations.',
      });
      savedCount++;
    });
    if (learnedRules.length > MAX_NEW_RULES_PER_DOCUMENT) {
      log('Review pass suggested ' + learnedRules.length + ' new rule(s) - only the first ' + MAX_NEW_RULES_PER_DOCUMENT + ' were saved (likely template-repetition, see Translation Health).', 'warn');
    }
    if (!savedCount) return;
    await v14WriteList(fetcher, '/api/data/translation-rules', rows);
    log('Saved ' + savedCount + ' suggested rule(s) to Admin > Translation Rules (Active = No until reviewed).', 'info');
  }

  // id-match karke original text ko translated text se REPLACE karta hai.
  // Redistributes ONE translated paragraph string across the N original
  // blocks it came from, word by word, using each block's own width/
  // font-size as the wrap boundary (same measurement tool used for
  // font-size fitting) - this replaces asking the model to guess how to
  // split translated text across blocks, which needed the model to
  // output N separate entries per paragraph. Now it only needs to
  // output ONE translated string per paragraph, and we handle the
  // line-splitting locally, deterministically.
  function v14ReflowTextIntoBlocks(translatedText, blocks) {
    const words = String(translatedText || '').split(/\s+/).filter(Boolean);
    if (!blocks.length) return [];
    if (blocks.length === 1 || words.length === 0) {
      return blocks.map((b, i) => (i === 0 ? translatedText : ''));
    }

    const fontPt = Number(blocks[0].font_size_px) ? Number(blocks[0].font_size_px) * 0.75 : 10;
    const bold = String(blocks[0].style || '').toLowerCase().indexOf('bold') !== -1;

    const linesOut = [];
    let wordIdx = 0;
    for (let li = 0; li < blocks.length; li++) {
      const isLastBlock = li === blocks.length - 1;
      const maxWidthPx = Math.max(10, Number(blocks[li].width) || 100);
      let current = '';
      if (isLastBlock) {
        // Last available block gets everything remaining, however much
        // that is - better a slightly-overflowing final line (font-fit
        // step already handles that) than silently dropped words.
        current = words.slice(wordIdx).join(' ');
        wordIdx = words.length;
      } else {
        while (wordIdx < words.length) {
          const candidate = current ? current + ' ' + words[wordIdx] : words[wordIdx];
          const w = v14MeasureTextWidthPx(candidate, fontPt, bold);
          if (w <= maxWidthPx || !current) {
            current = candidate;
            wordIdx++;
          } else {
            break;
          }
        }
      }
      linesOut.push(current);
    }
    return linesOut;
  }

  function v14ApplyTranslations(allPagesJsonArr, translations) {
    const blockMap = {};    // block id -> translated text
    const paragraphMap = {}; // paragraph_id -> combined translated text
    translations.forEach(t => {
      if (!t || typeof t.translated_text !== 'string' || !t.translated_text.trim()) return;
      if (typeof t.id === 'string' && t.id.indexOf('para_') === 0) {
        paragraphMap[t.id.slice(5)] = t.translated_text.trim();
      } else if (t.id) {
        blockMap[t.id] = t.translated_text.trim();
      }
    });

    // Group original blocks by paragraph_id so paragraph-level
    // translations can be reflowed across the right set of blocks, in
    // their original reading order.
    const byParagraph = {};
    allPagesJsonArr.forEach(function (b) {
      if (!b.paragraph_id) return;
      if (!byParagraph[b.paragraph_id]) byParagraph[b.paragraph_id] = [];
      byParagraph[b.paragraph_id].push(b);
    });
    const reflowedByBlockId = {};
    Object.keys(paragraphMap).forEach(function (pid) {
      const group = (byParagraph[pid] || []).slice().sort((a, c) => (Number(a.reading_order) || 0) - (Number(c.reading_order) || 0));
      if (!group.length) return;
      const lines = v14ReflowTextIntoBlocks(paragraphMap[pid], group);
      group.forEach(function (b, i) { reflowedByBlockId[b.id] = lines[i] || ''; });
    });

    let replacedCount = 0;
    const result = allPagesJsonArr.map(b => {
      if (b.id && reflowedByBlockId[b.id] !== undefined) {
        replacedCount++;
        return Object.assign({}, b, { text: reflowedByBlockId[b.id] });
      }
      if (b.id && blockMap[b.id] !== undefined) {
        replacedCount++;
        return Object.assign({}, b, { text: blockMap[b.id] });
      }
      return b;
    });
    return { blocks: result, replacedCount: replacedCount };
  }


  // ===== VERBATIM FROM PROJECT js/engine-translation.js lines 5625-8860 (pdf.js text-layer pipeline, v18 rules, 3-step translation) =====
  function makePositionId(prefix, left, top, w, h) {
    return prefix + '_' + Math.round(left) + 'x' + Math.round(top) + '_' + Math.round(w) + 'x' + Math.round(h);
  }

  let lastThinRules = [];
  function extractFillRectsSimple(ops, pageH, scale) {
    lastThinRules = [];
    const OPS = pdfjsLib.OPS;
    function toHex(r, g, b) {
      if (r <= 1 && g <= 1 && b <= 1) { r *= 255; g *= 255; b *= 255; }
      return [r, g, b].map(function(v) {
        return Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
      }).join('').toUpperCase();
    }
    function multiply(m1, m2) {
      return [
        m1[0]*m2[0]+m1[1]*m2[2], m1[0]*m2[1]+m1[1]*m2[3],
        m1[2]*m2[0]+m1[3]*m2[2], m1[2]*m2[1]+m1[3]*m2[3],
        m1[4]*m2[0]+m1[5]*m2[2]+m2[4], m1[4]*m2[1]+m1[5]*m2[3]+m2[5]
      ];
    }
    let ctm = [1,0,0,1,0,0];
    const stack = [];
    let fillColor = '000000';
    let minMax = null;
    const rects = [];
    for (let i = 0; i < ops.fnArray.length; i++) {
      const fn = ops.fnArray[i];
      const args = ops.argsArray[i] || [];
      if (fn === OPS.save) stack.push(ctm.slice());
      else if (fn === OPS.restore) { if (stack.length) ctm = stack.pop(); }
      else if (fn === OPS.transform) ctm = multiply(args, ctm);
      else if (fn === OPS.setFillRGBColor && args.length >= 3) fillColor = toHex(args[0], args[1], args[2]);
      else if (fn === OPS.setFillGray && args.length >= 1) fillColor = toHex(args[0], args[0], args[0]);
      else if (fn === OPS.setFillCMYKColor && args.length >= 4) {
        const c = args[0], m = args[1], y = args[2], k = args[3];
        fillColor = toHex((1-c)*(1-k), (1-m)*(1-k), (1-y)*(1-k));
      } else if (fn === OPS.constructPath && args && args[0] && args[1]) {
        const opTypes = args[0], coords = args[1];
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        let curX = 0, curY = 0, j = 0;
        function mark(px, py) {
          if (px < minX) minX = px; if (px > maxX) maxX = px;
          if (py < minY) minY = py; if (py > maxY) maxY = py;
        }
        for (let oi = 0; oi < opTypes.length; oi++) {
          const op = opTypes[oi];
          if (op === OPS.rectangle) {
            const x = coords[j++], y = coords[j++], w = coords[j++], h = coords[j++];
            mark(x, y); mark(x + w, y + h); curX = x; curY = y;
          } else if (op === OPS.moveTo || op === OPS.lineTo) {
            curX = coords[j++]; curY = coords[j++]; mark(curX, curY);
          } else if (op === OPS.curveTo) {
            mark(coords[j], coords[j+1]); mark(coords[j+2], coords[j+3]); mark(coords[j+4], coords[j+5]);
            curX = coords[j+4]; curY = coords[j+5]; j += 6;
          } else if (op === OPS.curveTo2) {
            mark(curX, curY); mark(coords[j], coords[j+1]); mark(coords[j+2], coords[j+3]);
            curX = coords[j+2]; curY = coords[j+3]; j += 4;
          } else if (op === OPS.curveTo3) {
            mark(curX, curY); mark(coords[j], coords[j+1]); mark(coords[j+2], coords[j+3]);
            curX = coords[j+2]; curY = coords[j+3]; j += 4;
          }
        }
        if (minX <= maxX && minY <= maxY) minMax = [minX, maxX, minY, maxY];
      } else if (fn === OPS.fill || fn === OPS.eoFill) {
        if (minMax) {
          const minX = minMax[0], maxX = minMax[1], minY = minMax[2], maxY = minMax[3];
          const a = ctm[0], b = ctm[1], c = ctm[2], d = ctm[3], e = ctm[4], f = ctm[5];
          const corners = [[minX,minY],[maxX,minY],[minX,maxY],[maxX,maxY]].map(function(xy) {
            return [a*xy[0]+c*xy[1]+e, b*xy[0]+d*xy[1]+f];
          });
          const xs = corners.map(function(p) { return p[0]; });
          const ys = corners.map(function(p) { return p[1]; });
          const w = Math.max.apply(null, xs) - Math.min.apply(null, xs);
          const h = Math.max.apply(null, ys) - Math.min.apply(null, ys);
          if ((w > 0.5 && h > 0.5) === false && Math.max(w, h) > 3 && Math.min(w, h) > 0.15) lastThinRules.push({ x: Math.min.apply(null, xs) * scale, yTop: (pageH - Math.max.apply(null, ys)) * scale, w: w * scale, h: h * scale, color: fillColor });
          if (w > 0.5 && h > 0.5) {
            rects.push({
              x: Math.min.apply(null, xs) * scale,
              yTop: (pageH - Math.max.apply(null, ys)) * scale,
              w: w * scale, h: h * scale, color: fillColor
            });
          }
        }
        minMax = null;
      }
    }
    return rects;
  }

  // Straight vertical lines that are STROKED (not filled), e.g. a column border or a page rule. They are not rectangles, so
  // extractFillRectsSimple never sees them; they are only used as borders that text beside them must not run past.
  function extractStrokedVerticalLines(ops, pageH, scale) {
    const OPS = pdfjsLib.OPS;
    function multiply(m1, m2) {
      return [
        m1[0]*m2[0]+m1[1]*m2[2], m1[0]*m2[1]+m1[1]*m2[3],
        m1[2]*m2[0]+m1[3]*m2[2], m1[2]*m2[1]+m1[3]*m2[3],
        m1[4]*m2[0]+m1[5]*m2[2]+m2[4], m1[4]*m2[1]+m1[5]*m2[3]+m2[5]
      ];
    }
    const strokeOps = [OPS.stroke, OPS.closeStroke, OPS.fillStroke, OPS.eoFillStroke, OPS.closeFillStroke, OPS.closeEOFillStroke];
    let ctm = [1, 0, 0, 1, 0, 0];
    const stack = [];
    let pts = null;
    const lines = [];
    for (let i = 0; i < ops.fnArray.length; i++) {
      const fn = ops.fnArray[i];
      const args = ops.argsArray[i] || [];
      if (fn === OPS.save) stack.push(ctm.slice());
      else if (fn === OPS.restore) { if (stack.length) ctm = stack.pop(); }
      else if (fn === OPS.transform) ctm = multiply(args, ctm);
      else if (fn === OPS.constructPath && args && args[0] && args[1]) {
        pts = [];
        const opTypes = args[0], coords = args[1];
        let j = 0;
        for (let oi = 0; oi < opTypes.length; oi++) {
          const op = opTypes[oi];
          if (op === OPS.moveTo || op === OPS.lineTo) { pts.push([coords[j], coords[j + 1]]); j += 2; }
          else if (op === OPS.rectangle) { pts.push([coords[j], coords[j + 1]], [coords[j] + coords[j + 2], coords[j + 1] + coords[j + 3]]); j += 4; }
          else if (op === OPS.curveTo) { pts.push([coords[j + 4], coords[j + 5]], [NaN, NaN]); j += 6; }
          else if (op === OPS.curveTo2 || op === OPS.curveTo3) { pts.push([coords[j + 2], coords[j + 3]], [NaN, NaN]); j += 4; }
        }
      } else if (strokeOps.indexOf(fn) >= 0) {
        if (pts && pts.length >= 2 && !pts.some(function (p) { return !isFinite(p[0]) || !isFinite(p[1]); })) {
          const t = pts.map(function (p) { return [ctm[0] * p[0] + ctm[2] * p[1] + ctm[4], ctm[1] * p[0] + ctm[3] * p[1] + ctm[5]]; });
          const xs = t.map(function (p) { return p[0]; }), ys = t.map(function (p) { return p[1]; });
          const w = Math.max.apply(null, xs) - Math.min.apply(null, xs);
          const h = Math.max.apply(null, ys) - Math.min.apply(null, ys);
          if (w <= 1.5 && h * scale > 20) lines.push({ x: Math.min.apply(null, xs) * scale, yTop: (pageH - Math.max.apply(null, ys)) * scale, w: Math.max(w * scale, 0.5), h: h * scale });
        }
        pts = null;
      } else if (fn === OPS.fill || fn === OPS.eoFill || fn === OPS.endPath) pts = null;
    }
    return lines;
  }

  function isNearWhite(hex) {
    const m = /^([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
    if (!m) return false;
    const r = parseInt(m[1], 16), g = parseInt(m[2], 16), b = parseInt(m[3], 16);
    return Math.sqrt(Math.pow(255-r,2) + Math.pow(255-g,2) + Math.pow(255-b,2)) < 25;
  }

  function rgbTripleToHex(r, g, b) {
    if (r <= 1 && g <= 1 && b <= 1) { r *= 255; g *= 255; b *= 255; }
    return [r, g, b].map(function (v) {
      return Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
    }).join('').toUpperCase();
  }

  function pixelToHex(r, g, b) {
    return [r, g, b].map(function (v) { return Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0'); }).join('').toUpperCase();
  }

  function sampleTextColorFromPixels(imgData, width, height, cx, cy, halfW, halfH) {
    // colours are counted in coarse bins (a picture's background is a texture: no two pixels have exactly the same value);
    // the colour of a bin is the average of its pixels
    function colorCounts(x0, y0, x1, y1) {
      const counts = new Map();
      x0 = Math.max(0, Math.floor(x0)); y0 = Math.max(0, Math.floor(y0));
      x1 = Math.min(width - 1, Math.ceil(x1)); y1 = Math.min(height - 1, Math.ceil(y1));
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const idx = (y * width + x) * 4;
          const key = (imgData[idx] >> 4) + ',' + (imgData[idx + 1] >> 4) + ',' + (imgData[idx + 2] >> 4);
          const e = counts.get(key);
          if (e) { e.n++; e.r += imgData[idx]; e.g += imgData[idx + 1]; e.b += imgData[idx + 2]; }
          else counts.set(key, { n: 1, r: imgData[idx], g: imgData[idx + 1], b: imgData[idx + 2] });
        }
      }
      return counts;
    }
    const inner = colorCounts(cx - halfW, cy - halfH, cx + halfW, cy + halfH);
    const outer = colorCounts(cx - halfW * 2.5, cy - halfH * 2.5, cx + halfW * 2.5, cy + halfH * 2.5);
    // the background is read OUTSIDE the text's own box: big letters fill most of their box, so their ink would otherwise count as the background
    const own = colorCounts(cx - halfW * 1.15, cy - halfH * 1.15, cx + halfW * 1.15, cy + halfH * 1.15);
    own.forEach(function (c, k) { const o = outer.get(k); if (o) { o.n -= c.n; o.r -= c.r; o.g -= c.g; o.b -= c.b; if (o.n <= 0) outer.delete(k); } });
    let bgKey = null, bgCount = -1;
    outer.forEach(function (c, k) { if (c.n > bgCount) { bgCount = c.n; bgKey = k; } });
    if (bgKey === null) own.forEach(function (c, k) { if (c.n > bgCount) { bgCount = c.n; bgKey = k; } });
    const bgParts = bgKey ? bgKey.split(',').map(function (v) { return Number(v) * 16 + 8; }) : [255, 255, 255];
    function distFromBg(e) {
      return Math.sqrt(Math.pow(e.r / e.n - bgParts[0], 2) + Math.pow(e.g / e.n - bgParts[1], 2) + Math.pow(e.b / e.n - bgParts[2], 2));
    }
    // Prefer the color farthest from the background (genuine ink), requiring
    // at least 2 pixels to ignore single-pixel noise; fall back to any
    // non-background occurrence if nothing meets that bar.
    let best = null, bestDist = -1;
    inner.forEach(function (e, k) {
      if (k === bgKey || e.n < 2) return;
      const d = distFromBg(e);
      if (d > bestDist) { bestDist = d; best = e; }
    });
    if (!best) {
      inner.forEach(function (e, k) {
        if (k === bgKey) return;
        const d = distFromBg(e);
        if (d > bestDist) { bestDist = d; best = e; }
      });
    }
    if (!best) best = inner.get(bgKey) || (function () { let b0 = null; inner.forEach(function (e) { if (!b0 || e.n > b0.n) b0 = e; }); return b0; })();
    if (!best) return '000000';
    return pixelToHex(Math.round(best.r / best.n), Math.round(best.g / best.n), Math.round(best.b / best.n));
  }

  function classifyFontBoldItalic(fontObj) {
    if (!fontObj) return { bold: false, italic: false };
    const name = (fontObj.name || '') + '';
    const bold = !!fontObj.bold || /bold|black|heavy/i.test(name);
    const italic = !!fontObj.italic || /italic|oblique/i.test(name);
    return { bold: bold, italic: italic };
  }

  // ===== Rotated text (any angle) =====
  // A text item whose baseline is not horizontal (a vertical side note, an upside-down footer, a diagonal stamp ...).
  // These are kept out of the normal row/column detection and become their own one-line regions: the line is laid out
  // horizontally in a private area below the page (so it never meets other text), translated and fitted like any other
  // line, and drawn back at its real place by rotating that area ('rot.matrix').
  function itemAngleDeg(item) { const t = item.transform; return Math.atan2(t[1], t[0]) * 180 / Math.PI; }
  // An OCR layer may write a right-to-left word with a negative x scale ([-a 0 0 d]): the text is upright, it just runs leftwards from its start point.
  function isMirroredUprightItem(item) { const t = item.transform; return t[0] < 0 && t[3] > 0 && Math.abs(t[1]) < 0.2 * Math.abs(t[0]) && Math.abs(t[2]) < 0.2 * Math.abs(t[3]); }
  function isRotatedItem(item) { return !isMirroredUprightItem(item) && Math.abs(itemAngleDeg(item)) > 10; }   // up to 10 degrees is a slightly crooked line of text: an upright box   // up to 10 degrees is a slightly crooked line of text: an upright box

  async function extractRotatedLineRegions(page, pageNum, scale, pageH, sx, sy, ph, pageImgData, pageImgWidth, pageImgHeight, colorSampleRatio) {
    const tc = await page.getTextContent();
    const styleByFont = {};
    const its = [];
    tc.items.forEach(function (item) {
      if (!item.str || !item.str.trim() || !isRotatedItem(item)) return;
      if (!/[\p{L}\p{N}]/u.test(item.str)) return;   // a dash or a mark alone is no text to turn (OCR often reads a cell line as a rotated dash)
      if ((item.str.match(/[\p{L}\p{N}]/gu) || []).length < 2) return;   // one lone letter/digit is an OCR fragment, not a line of text
      const t = item.transform;
      const ang = itemAngleDeg(item), rad = ang * Math.PI / 180;
      const c = Math.cos(rad), sn = Math.sin(rad);
      const fs = Math.hypot(t[0], t[1]) * scale || 10;
      const e = t[4] * scale, f = t[5] * scale;               // baseline start, detection units, y up
      let st = styleByFont[item.fontName];
      if (st === undefined) {
        let fo = null; try { fo = page.commonObjs.get(item.fontName); } catch (x) { fo = null; }
        st = classifyFontBoldItalic(fo); styleByFont[item.fontName] = st;
      }
      its.push({ str: item.str, ang: ang, c: c, s: sn, fs: fs, e: e, f: f, w: (item.width ? item.width * scale : fs * 0.6),
        u: e * c + f * sn, v: -e * sn + f * c, bold: st.bold, italic: st.italic });
    });
    if (!its.length) return [];
    // one line = same angle (within 2 degrees), same baseline offset, items following each other along the baseline
    const lines = [];
    its.sort(function (a, b) { return a.u - b.u; });
    its.forEach(function (it) {
      const ln = lines.find(function (l) {
        const da = Math.abs(((l.ang - it.ang + 540) % 360) - 180);
        if (da > 2 || Math.abs(l.v - it.v) > 0.5 * Math.max(l.fs, it.fs)) return false;
        const gap = it.u - l.uEnd;
        return gap <= 4 * it.fs && gap >= -0.5 * it.fs;
      });
      if (ln) { ln.items.push(it); ln.uEnd = Math.max(ln.uEnd, it.u + it.w); }
      else lines.push({ ang: it.ang, c: it.c, s: it.s, v: it.v, fs: it.fs, uEnd: it.u + it.w, items: [it] });
    });
    const regions = [];
    let k = 0;
    lines.forEach(function (ln) {
      const first = ln.items[0];
      let text = '';
      ln.items.forEach(function (it, i) {
        if (i > 0) {
          const prev = ln.items[i - 1];
          if (it.u - (prev.u + prev.w) > 0.15 * it.fs && !/\s$/.test(text) && !/^\s/.test(it.str)) text += ' ';
        }
        text += it.str;
      });
      text = text.replace(/\s+/g, ' ').trim();
      if (!text) return;
      const dir = classifyDirection(text);
      if (dir === 'rtl') {
        // items were read left to right along the baseline: for right-to-left script the logical order is the reverse
        const rev = ln.items.slice().reverse(); text = '';
        rev.forEach(function (it, i) { if (i > 0) text += ' '; text += it.str; });
        text = text.replace(/\s+/g, ' ').trim();
      }
      const fs = Math.max.apply(null, ln.items.map(function (it) { return it.fs; }));
      const L = Math.max(1, ln.uEnd - first.u);
      const hgt = fs * 1.2, lx = 20, vy = pageH + 40 + k * (fs * 2.5 + 10);
      k++;
      // matrix (points) that turns the private horizontal layout back onto the page
      const Bx = lx * sx, By = ph - (vy + 0.85 * fs) * sy;
      const P0x = first.e * sx, P0y = ph - (pageH - first.f) * sy;
      const cc = ln.c, ss = ln.s;
      const matrix = [cc, ss, -ss, cc, P0x - (cc * Bx - ss * By), P0y - (ss * Bx + cc * By)];
      // axis-aligned box of the real (rotated) text, detection units, y down: used to find the background colour
      const xs = [], ys = [];
      [[0, -0.85 * fs], [L, -0.85 * fs], [0, 0.35 * fs], [L, 0.35 * fs]].forEach(function (p) {
        const px = first.e + p[0] * cc - p[1] * ss, py = first.f + p[0] * ss + p[1] * cc;
        xs.push(px); ys.push(pageH - py);
      });
      const bx0 = Math.min.apply(null, xs), by0 = Math.min.apply(null, ys);
      let color = '000000';
      if (pageImgData) {
        const mx = first.e + (first.w / 2) * cc - (0.3 * fs) * ss, my = pageH - (first.f + (first.w / 2) * ss + (0.3 * fs) * cc);
        const half = Math.max(3, fs * 0.3);
        color = sampleTextColorFromPixels(pageImgData, pageImgWidth, pageImgHeight, mx * colorSampleRatio, my * colorSampleRatio, half * colorSampleRatio, half * colorSampleRatio);
      }
      const bold = ln.items.filter(function (it) { return it.bold; }).length * 2 >= ln.items.length;
      const italic = ln.items.filter(function (it) { return it.italic; }).length * 2 >= ln.items.length;
      const rid = makePositionId('P' + pageNum + '_ROT', lx, vy, L, hgt);
      regions.push({
        region_id: rid, region_type: 'rotated',
        region_box: { left: lx, top: vy, w: L, h: hgt },
        blue_boxes: [{
          id: rid + '_BLUE_0', yTop: vy, height: hgt, left: lx, right: lx + L, naturalLeft: lx, naturalRight: lx + L,
          text: text, markupText: bold ? '<b>' + text + '</b>' : text, fontSize: fs, direction: dir,
          color: color, bold: bold, italic: italic, underline: false
        }],
        rot: { matrix: matrix, angle: Math.round(ln.ang * 10) / 10, realBox: { x: bx0, yTop: by0, w: Math.max.apply(null, xs) - bx0, h: Math.max.apply(null, ys) - by0 } }
      });
    });
    return regions;
  }

  async function extractTextItemsSimple(page, scale, pageH, ops, pageImgData, pageImgWidth, pageImgHeight, colorSampleRatio) {
    const textContent = await page.getTextContent();
    const ratio = colorSampleRatio || 1;
    const styleByFontName = {};
    const items = [];
    textContent.items.forEach(function(item) {
      if (!item.str || !item.str.trim()) return;
      if (isRotatedItem(item)) return;   // rotated text is handled by extractRotatedLineRegions
      const visible = item.str.replace(/[\s\u200B-\u200F\u202A-\u202E\uFEFF]/g, '');
      if (visible.length === 0) return;
      const tr = item.transform;
      const mirroredUpright = isMirroredUprightItem(item);
      const pdfY = tr[5] * scale;
      const fontSize = (item.height ? item.height * scale : Math.hypot(tr[2], tr[3]) * scale) || 10;
      const yTop = pageH - pdfY - fontSize;
      const itemWidth = (item.width ? Math.abs(item.width) * scale : fontSize * 0.6);
      const pdfX = mirroredUpright ? tr[4] * scale - itemWidth : tr[4] * scale;
      let style = styleByFontName[item.fontName];
      if (style === undefined) {
        let fontObj = null;
        try { fontObj = page.commonObjs.get(item.fontName); } catch (e) { fontObj = null; }
        style = classifyFontBoldItalic(fontObj);
        styleByFontName[item.fontName] = style;
      }
      let color = '000000';
      if (pageImgData) {
        const cx = (pdfX + itemWidth / 2) * ratio;
        const cy = ((pageH - pdfY) - fontSize * 0.35) * ratio;
        const halfW = Math.max(4, itemWidth / 2) * ratio;
        const halfH = Math.max(4, fontSize * 0.4) * ratio;
        color = sampleTextColorFromPixels(pageImgData, pageImgWidth, pageImgHeight, cx, cy, halfW, halfH);
      }
      items.push({
        x: pdfX, yTop: yTop, width: itemWidth, fontSize: fontSize, str: item.str,
        color: color,
        bold: style.bold, italic: style.italic
      });
    });
    fixVisualOrderArabic(items);
    return items;
  }

  // Some searchable PDFs (OCR output) store Arabic words with the characters in VISUAL
  // (left-to-right) order, i.e. every Arabic word is written backwards. Detect that from the
  // page's own words: in correct Arabic many words START with the article "ال"; in reversed
  // text they END with "لا". When the reversed pattern clearly dominates, every Arabic word
  // is turned back (letters with their marks stay together; Latin/number runs stay as they are).
  function fixVisualOrderArabic(items) {
    const arWords = [];
    items.forEach(function (it) {
      const w = it.str.replace(/[ً-ٰٟـ]/g, '').replace(/^[^ء-ي]+|[^ء-ي]+$/g, '');
      if (w.length >= 3 && /^[ء-ي]+$/.test(w)) arWords.push(w);
    });
    if (arWords.length < 6) return;
    let starts = 0, ends = 0;
    arWords.forEach(function (w) {
      if (w.slice(0, 2) === 'ال') starts++;
      if (w.slice(-2) === 'لا') ends++;
    });
    if (!(ends >= 3 && ends > starts * 1.5)) return;
    items.forEach(function (it) {
      if (!/[ء-ي]/.test(it.str)) return;
      const clusters = it.str.match(/[\s\S][ً-ٰٟ]*/g) || [];
      let s = clusters.reverse().join('');
      s = s.replace(/[A-Za-z0-9]+(?:[.,][A-Za-z0-9]+)*/g, function (run) { return run.split('').reverse().join(''); });
      it.str = s;
    });
  }

  function dominantFormat(entries, textOf) {
    const counts = new Map();
    entries.forEach(function (e) {
      const key = (e.color || '000000') + '|' + (e.bold ? '1' : '0') + '|' + (e.italic ? '1' : '0') + '|' + (e.underline ? '1' : '0');
      const weight = Math.max(1, ((textOf(e) || '') + '').length);
      counts.set(key, (counts.get(key) || 0) + weight);
    });
    let best = null, bestCount = -1;
    counts.forEach(function (count, key) { if (count > bestCount) { bestCount = count; best = key; } });
    if (!best) return { color: '000000', bold: false, italic: false, underline: false };
    const parts = best.split('|');
    return { color: parts[0], bold: parts[1] === '1', italic: parts[2] === '1', underline: parts[3] === '1' };
  }

  function hasVisibleText(items, mode) {
    return items.some(function(it) {
      let visible;
      if (mode && mode.indexOf('C') >= 0) {
        visible = (it.str || '').replace(/[\s\u200B-\u200F\u202A-\u202E\uFEFF]/g, '');
      } else {
        visible = (it.str || '').replace(/[\s\u200B-\u200F\u202A-\u202E\uFEFF\u064B-\u065F\u0670]/g, '');
      }
      return visible.length > 0;
    });
  }

  function groupItemsIntoLines(items) {
    const lines = [];
    items.forEach(function(item) {
      // ===== PATCH (standalone, not in project): size-aware line matching =====
      // The project lets a BIG item pull in everything within half of ITS size above/below it
      // (a huge title swallowed the small banner text next to it). When the sizes differ 2x or
      // more, the tolerance is taken from the SMALLER size instead. Similar sizes: unchanged.
      // Words of one line share a BASELINE, not a top edge: on a scanned page (OCR words) a word drawn in a smaller size (OCR gives
      // capitals and short words a smaller size than the lowercase words next to them) has its top edge lower than its neighbours
      // although it stands on the same line. OCR lines are therefore matched on the baseline (top + size); real text keeps the top edge.
      const itemBase = item.yTop + item.fontSize;
      let line = lines.find(function(ln) {
        const lo = Math.min(item.fontSize, ln.minFs), hi = Math.max(item.fontSize, ln.maxFs);
        const tol = (hi / lo >= 2) ? Math.max(3, lo * 0.5) : Math.max(3, item.fontSize * 0.5);
        if (item.pic && ln.allPic) return Math.abs(ln.base - itemBase) <= tol;
        return Math.abs(ln.yTop - item.yTop) <= tol;
      });
      if (!line) { line = { yTop: item.yTop, base: itemBase, allPic: !!item.pic, items: [], minFs: item.fontSize, maxFs: item.fontSize }; lines.push(line); }
      if (!item.pic) line.allPic = false;
      line.items.push(item);
      line.minFs = Math.min(line.minFs, item.fontSize);
      line.maxFs = Math.max(line.maxFs, item.fontSize);
      line.yTop = Math.min(line.yTop, item.yTop);
    });
    // A lone combining mark (an Arabic shadda / fatha drawn as its own item at a slightly different height) is not a line: it belongs to
    // the line it sits over, so it no longer stands between two lines of one paragraph.
    const MARK_ONLY = /^[\s\u064B-\u065F\u0670\u06D6-\u06ED\u0300-\u036F]*$/;
    for (let li = lines.length - 1; li >= 0; li--) {
      const ln = lines[li];
      if (!ln.items.every(function (it) { return MARK_ONLY.test(String(it.str || '')) && String(it.str || '').trim().length > 0; })) continue;
      let best = null, bestD = Infinity;
      lines.forEach(function (o) {
        if (o === ln) return;
        const d = Math.abs(o.yTop - ln.yTop);
        const ox = o.items.some(function (it) { return ln.items.some(function (m) { return m.x >= it.x - 1 && m.x <= it.x + it.width + 1; }); });
        if (ox && d < bestD && d <= 2 * (o.maxFs || 10)) { best = o; bestD = d; }
      });
      if (best) { ln.items.forEach(function (it) { best.items.push(it); }); lines.splice(li, 1); }
    }
    // An item that has another word of its own line lying inside it (a watermark, a stamp word seen through the page) is not a word of
    // that line: real words of one line never lie inside one another. It becomes a line of its own.
    {
      for (let li = lines.length - 1; li >= 0; li--) {
        const ln = lines[li];
        if (ln.items.length < 3) continue;
        const over = ln.items.filter(function (o) {
          return o.width > 0 && ln.items.some(function (it) {
            if (it === o || !(it.width > 0)) return false;
            const inside = Math.min(o.x + o.width, it.x + it.width) - Math.max(o.x, it.x);
            return inside >= 0.8 * it.width && o.width >= 2.5 * it.width && String(it.str || '').replace(/[^\p{L}\p{N}]/gu, '').length >= 3 && it.width >= 1.5 * (it.fontSize || 10);
          });
        });
        if (!over.length || over.length === ln.items.length) continue;
        over.forEach(function (o) {
          ln.items.splice(ln.items.indexOf(o), 1);
          lines.push({ yTop: o.yTop, base: o.yTop + o.fontSize, allPic: !!o.pic, items: [o], minFs: o.fontSize, maxFs: o.fontSize });
        });
        ln.yTop = Math.min.apply(null, ln.items.map(function (it) { return it.yTop; }));
      }
    }
    lines.forEach(function(ln) {
      ln.left = Math.min.apply(null, ln.items.map(function(it) { return it.x; }));
      ln.right = Math.max.apply(null, ln.items.map(function(it) { return it.x + it.width; }));
      ln.maxFontSize = Math.max.apply(null, ln.items.map(function(it) { return it.fontSize; }));
      ln.items.sort(function(a, b) { return a.x - b.x; });
    });
    return lines;
  }

  function scriptOf(str) {
    if (/[a-zA-Z]/.test(str)) return 'latin';
    if (/[\u0600-\u06FF\uFB50-\uFDFF\uFE70-\uFEFF]/.test(str)) return 'arabic';
    return 'neutral';
  }

  function scriptOfChar(ch) { return scriptOf(ch); }

  function classifyDirection(text) {
    let arabicCount = 0, latinCount = 0;
    for (const ch of text) {
      const s = scriptOfChar(ch);
      if (s === 'arabic') arabicCount++;
      else if (s === 'latin') latinCount++;
    }
    return arabicCount > latinCount ? 'rtl' : 'ltr';
  }

  function ltrNumberRunsFixed(sorted) {
    const numLike = function (s) { return /^[0-9\u0660-\u0669\-\.\/:,]+$/.test(String(s || '').trim()) && String(s || '').trim().length > 0; };
    const out = sorted.slice();
    let k = 0;
    while (k < out.length) {
      if (!numLike(out[k].str)) { k++; continue; }
      let e = k;
      while (e + 1 < out.length && numLike(out[e + 1].str)) e++;
      if (e > k) {
        const run = out.slice(k, e + 1).reverse();
        for (let q = 0; q < run.length; q++) out[k + q] = run[q];
      }
      k = e + 1;
    }
    return out;
  }

  function reconstructLogicalText(items, direction, fontSize) {
    if (items.length === 0) return '';
    const sorted = (function () { const s = items.slice().sort(function (a, b) {
      return direction === 'rtl' ? b.x - a.x : a.x - b.x;
    }); return direction === 'rtl' ? ltrNumberRunsFixed(s) : s; })();
    const boundaryThreshold = Math.max(0.5, fontSize * 0.15);
    let text = sorted[0].str;
    for (let i = 1; i < sorted.length; i++) {
      const prev = sorted[i - 1], cur = sorted[i];
      const gap = direction === 'rtl' ? prev.x - (cur.x + cur.width) : cur.x - (prev.x + prev.width);
      const combined = text + cur.str;
      const looksLikeEmailOrUrl = /[@]|^www\.|\.(com|org|net|gov|edu|io|co)/i.test(combined) ||
                                   /[@]|^www\./i.test(text) || /[@]|^www\./i.test(cur.str);
      if (gap > boundaryThreshold && !looksLikeEmailOrUrl && !/\s$/.test(text) && !/^\s/.test(cur.str)) {
        text += ' ';
      }
      text += cur.str;
    }
    return text;
  }

  function reconstructLogicalTextWithMarkup(items, direction, fontSize) {
    if (items.length === 0) return '';
    const sorted = (function () { const s = items.slice().sort(function (a, b) {
      return direction === 'rtl' ? b.x - a.x : a.x - b.x;
    }); return direction === 'rtl' ? ltrNumberRunsFixed(s) : s; })();
    const boundaryThreshold = Math.max(0.5, fontSize * 0.15);
    function openTags(st) { return (st.bold ? '<b>' : '') + (st.italic ? '<i>' : '') + (st.underline ? '<u>' : ''); }
    function closeTags(st) { return (st.underline ? '</u>' : '') + (st.italic ? '</i>' : '') + (st.bold ? '</b>' : ''); }
    let text = '';
    let cur = { bold: false, italic: false, underline: false };
    let plainSoFar = '';
    for (let i = 0; i < sorted.length; i++) {
      const it = sorted[i];
      const st = { bold: !!it.bold, italic: !!it.italic, underline: !!it.underline };
      if (i > 0) {
        const prev = sorted[i - 1];
        const gap = direction === 'rtl' ? prev.x - (it.x + it.width) : it.x - (prev.x + prev.width);
        const combined = plainSoFar + it.str;
        const looksLikeEmailOrUrl = /[@]|^www\.|\.(com|org|net|gov|edu|io|co)/i.test(combined) ||
                                     /[@]|^www\./i.test(plainSoFar) || /[@]|^www\./i.test(it.str);
        if (gap > boundaryThreshold && !looksLikeEmailOrUrl && !/\s$/.test(plainSoFar) && !/^\s/.test(it.str)) {
          text += ' '; plainSoFar += ' ';
        }
      }
      if (st.bold !== cur.bold || st.italic !== cur.italic || st.underline !== cur.underline) {
        text += closeTags(cur);
        text += openTags(st);
        cur = st;
      }
      text += it.str;
      plainSoFar += it.str;
    }
    text += closeTags(cur);
    return text;
  }

  function parseMarkupSpans(text) {
    const spans = [];
    let bold = false, italic = false, underline = false;
    let lastIndex = 0;
    const tagRe = /<\/?[biu]>/gi;
    let m;
    function flush(endIndex) {
      if (endIndex > lastIndex) {
        spans.push({ text: text.slice(lastIndex, endIndex), bold: bold, italic: italic, underline: underline });
      }
      lastIndex = endIndex;
    }
    while ((m = tagRe.exec(text))) {
      flush(m.index);
      const tag = m[0].toLowerCase();
      if (tag === '<b>') bold = true;
      else if (tag === '</b>') bold = false;
      else if (tag === '<i>') italic = true;
      else if (tag === '</i>') italic = false;
      else if (tag === '<u>') underline = true;
      else if (tag === '</u>') underline = false;
      lastIndex = tagRe.lastIndex;
    }
    flush(text.length);
    if (spans.length === 0) spans.push({ text: text, bold: false, italic: false, underline: false });
    return spans;
  }

  function buildStyledSpansFromMarkup(text, groupFormat) {
    const parsed = parseMarkupSpans(insertListLineBreaksIntoText(text));
    const hasAnyTag = parsed.some(function (sp) { return sp.bold || sp.italic || sp.underline; });
    return parsed.map(function (sp) {
      return {
        text: sp.text,
        color: groupFormat.color,
        bold: hasAnyTag ? sp.bold : groupFormat.bold,
        italic: hasAnyTag ? sp.italic : groupFormat.italic,
        underline: hasAnyTag ? sp.underline : !!groupFormat.underline
      };
    });
  }

  function escapeXml(str) {
    return String(str).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c];
    });
  }

  function docxMultiplyCtm(m1, m2) {
    return [
      m1[0]*m2[0]+m1[1]*m2[2], m1[0]*m2[1]+m1[1]*m2[3],
      m1[2]*m2[0]+m1[3]*m2[2], m1[2]*m2[1]+m1[3]*m2[3],
      m1[4]*m2[0]+m1[5]*m2[2]+m2[4], m1[4]*m2[1]+m1[5]*m2[3]+m2[5]
    ];
  }

  function docxImageObjToPngBase64(imgObj) {
    const width = imgObj.width, height = imgObj.height, kind = imgObj.kind, data = imgObj.data;
    const canvas = document.createElement('canvas');
    canvas.width = width; canvas.height = height;
    const ctx = canvas.getContext('2d');
    const imgData = ctx.createImageData(width, height);
    const out = imgData.data;
    if (kind === 3) {
      out.set(data);
    } else if (kind === 2) {
      for (let i = 0, j = 0; i < data.length; i += 3, j += 4) {
        out[j] = data[i]; out[j+1] = data[i+1]; out[j+2] = data[i+2]; out[j+3] = 255;
      }
    } else if (kind === 1) {
      const bytesPerRow = Math.ceil(width / 8);
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const byte = data[y * bytesPerRow + (x >> 3)];
          const bit = (byte >> (7 - (x & 7))) & 1;
          const v = bit ? 255 : 0;
          const j = (y * width + x) * 4;
          out[j] = v; out[j+1] = v; out[j+2] = v; out[j+3] = 255;
        }
      }
    } else {
      out.fill(255);
    }
    ctx.putImageData(imgData, 0, 0);
    return canvas.toDataURL('image/png').split(',')[1];
  }

  async function extractPageImagesForDocx(page, renderScale, pageHPt) {
    const viewport = page.getViewport({ scale: renderScale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.ceil(viewport.width));
    canvas.height = Math.max(1, Math.ceil(viewport.height));
    const ctx = canvas.getContext('2d');
    const images = [];
    const origDrawImage = ctx.drawImage.bind(ctx);
    ctx.drawImage = function (source) {
      const rest = Array.prototype.slice.call(arguments, 1);
      try {
        const t = ctx.getTransform();
        const sw = source.width || source.naturalWidth || 1, sh = source.height || source.naturalHeight || 1;
        let dx, dy, dw, dh;
        if (rest.length >= 8) { dx = rest[4]; dy = rest[5]; dw = rest[6]; dh = rest[7]; }
        else if (rest.length >= 4) { dx = rest[0]; dy = rest[1]; dw = rest[2]; dh = rest[3]; }
        else { dx = rest[0]; dy = rest[1]; dw = sw; dh = sh; }
        const pts = [[dx, dy], [dx + dw, dy], [dx, dy + dh], [dx + dw, dy + dh]].map(function (p) {
          return { x: t.a * p[0] + t.c * p[1] + t.e, y: t.b * p[0] + t.d * p[1] + t.f };
        });
        const xs = pts.map(function (p) { return p.x; }), ys = pts.map(function (p) { return p.y; });
        const x0 = Math.min.apply(null, xs), y0 = Math.min.apply(null, ys);
        const x1 = Math.max.apply(null, xs), y1 = Math.max.apply(null, ys);
        if ((x1 - x0) > 0.3 && (y1 - y0) > 0.3) {
          const tmp = document.createElement('canvas');
          tmp.width = Math.max(1, Math.round(sw)); tmp.height = Math.max(1, Math.round(sh));
          tmp.getContext('2d').drawImage(source, 0, 0, tmp.width, tmp.height);
          const base64 = tmp.toDataURL('image/png').split(',')[1];
          images.push({
            x: x0 / renderScale, yTop: y0 / renderScale,
            w: (x1 - x0) / renderScale, h: (y1 - y0) / renderScale, base64: base64
          });
        }
      } catch (e) { /* capture failure for this one paint — still perform the real draw below */ }
      return origDrawImage.apply(ctx, [source].concat(rest));
    };
    await page.render({ canvasContext: ctx, viewport: viewport }).promise;
    return images;
  }

  function extractPageVectorsForDocx(ops, pageHPt) {
    const OPS = pdfjsLib.OPS;
    function toHex(r, g, b) {
      if (r <= 1 && g <= 1 && b <= 1) { r *= 255; g *= 255; b *= 255; }
      return [r, g, b].map(function (v) { return Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0'); }).join('').toUpperCase();
    }
    // Intersects two device-space rects; returns null if they don't overlap.
    function intersectRects(a, b) {
      if (!a) return b; if (!b) return a;
      const minX = Math.max(a.minX, b.minX), maxX = Math.min(a.maxX, b.maxX);
      const minY = Math.max(a.minY, b.minY), maxY = Math.min(a.maxY, b.maxY);
      if (maxX <= minX || maxY <= minY) return { minX: 0, maxX: 0, minY: 0, maxY: 0 };
      return { minX: minX, maxX: maxX, minY: minY, maxY: maxY };
    }
    let ctm = [1,0,0,1,0,0];
    let clipRect = null; // null = unclipped (no active clip path)
    const stack = [];
    let fillColor = '000000', strokeColor = '000000';
    let curPath = null;
    const simpleRects = [];
    const complexPaths = [];

    for (let i = 0; i < ops.fnArray.length; i++) {
      const fn = ops.fnArray[i], args = ops.argsArray[i] || [];
      if (fn === OPS.save) stack.push({ ctm: ctm.slice(), clip: clipRect });
      else if (fn === OPS.restore) { if (stack.length) { const s = stack.pop(); ctm = s.ctm; clipRect = s.clip; } }
      else if (fn === OPS.transform) ctm = docxMultiplyCtm(args, ctm);
      else if (fn === OPS.setFillRGBColor && args.length >= 3) fillColor = toHex(args[0], args[1], args[2]);
      else if (fn === OPS.setFillGray && args.length >= 1) fillColor = toHex(args[0], args[0], args[0]);
      else if (fn === OPS.setFillCMYKColor && args.length >= 4) {
        const c = args[0], m = args[1], y = args[2], k = args[3];
        fillColor = toHex((1 - c) * (1 - k), (1 - m) * (1 - k), (1 - y) * (1 - k));
      } else if (fn === OPS.setStrokeRGBColor && args.length >= 3) strokeColor = toHex(args[0], args[1], args[2]);
      else if (fn === OPS.setStrokeGray && args.length >= 1) strokeColor = toHex(args[0], args[0], args[0]);
      else if (fn === OPS.clip || fn === OPS.eoClip) {
        if (curPath && Number.isFinite(curPath.minX)) {
          const c = curPath.ctm;
          const x0 = c[0]*curPath.minX + c[2]*curPath.minY + c[4], y0 = c[1]*curPath.minX + c[3]*curPath.minY + c[5];
          const x1 = c[0]*curPath.maxX + c[2]*curPath.maxY + c[4], y1 = c[1]*curPath.maxX + c[3]*curPath.maxY + c[5];
          const newClip = { minX: Math.min(x0, x1), maxX: Math.max(x0, x1), minY: Math.min(y0, y1), maxY: Math.max(y0, y1) };
          clipRect = intersectRects(clipRect, newClip);
        }
      } else if (fn === OPS.constructPath && args && args[0] && args[1]) {
        const opTypes = args[0], coords = args[1];
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        let j = 0, rectCount = 0, hasCurve = false;
        const linePoints = [];
        function mark(px, py) { if (px < minX) minX = px; if (px > maxX) maxX = px; if (py < minY) minY = py; if (py > maxY) maxY = py; }
        for (let oi = 0; oi < opTypes.length; oi++) {
          const op = opTypes[oi];
          if (op === OPS.rectangle) { rectCount++; const x = coords[j++], y = coords[j++], w = coords[j++], h = coords[j++]; mark(x, y); mark(x + w, y + h); }
          else if (op === OPS.moveTo || op === OPS.lineTo) { const x = coords[j++], y = coords[j++]; mark(x, y); linePoints.push([x, y]); }
          else if (op === OPS.curveTo) { hasCurve = true; mark(coords[j], coords[j+1]); mark(coords[j+2], coords[j+3]); mark(coords[j+4], coords[j+5]); j += 6; }
          else if (op === OPS.curveTo2 || op === OPS.curveTo3) { hasCurve = true; mark(coords[j], coords[j+1]); mark(coords[j+2], coords[j+3]); j += 4; }
        }
        const isAxisAlignedCtm = Math.abs(ctm[1]) < 1e-6 && Math.abs(ctm[2]) < 1e-6;
        // Case A: exactly one `re` primitive and nothing else — unambiguously
        // one rectangle. Case B: no rectangle primitive at all, and EVERY
        // visited point lies exactly at one of the bbox's 4 corners (all 4
        // corners visited) — this is strictly the perimeter of one rectangle,
        // not just "no diagonal segments" (which an L-shape or staircase would
        // also satisfy while NOT being a rectangle — treating those as a rect
        // would wrongly fill in their notches). Case C: a single straight-line
        // stroke (just 2 points, one segment) — trivially a thin rect/line,
        // can't "visit 4 corners" because a line only has 2 endpoints.
        let isPerimeterRect = false;
        if (rectCount === 0 && linePoints.length >= 4 && linePoints.length <= 6 && Number.isFinite(minX)) {
          const tol = Math.max(1e-3, (maxX - minX) * 1e-4, (maxY - minY) * 1e-4);
          const corners = new Set();
          isPerimeterRect = linePoints.every(function (p) {
            const isLeft = Math.abs(p[0] - minX) <= tol, isRight = Math.abs(p[0] - maxX) <= tol;
            const isTop = Math.abs(p[1] - minY) <= tol, isBottom = Math.abs(p[1] - maxY) <= tol;
            if (!((isLeft || isRight) && (isTop || isBottom))) return false;
            corners.add((isLeft ? 'L' : 'R') + (isTop ? 'T' : 'B'));
            return true;
          }) && corners.size === 4;
        }
        const isSingleLine = rectCount === 0 && linePoints.length === 2;
        const isSimpleRect = !hasCurve && isAxisAlignedCtm && ((rectCount === 1 && opTypes.length === 1) || isPerimeterRect || isSingleLine);
        curPath = { minX: minX, maxX: maxX, minY: minY, maxY: maxY, isSimpleRect: isSimpleRect, hasCurve: hasCurve, ctm: ctm.slice(), clip: clipRect };
      } else if (fn === OPS.fill || fn === OPS.eoFill || fn === OPS.stroke || fn === OPS.closeStroke || fn === OPS.fillStroke || fn === OPS.eoFillStroke) {
        if (!curPath || !Number.isFinite(curPath.minX)) continue;
        const isStrokeOnly = (fn === OPS.stroke || fn === OPS.closeStroke);
        const c = curPath.ctm;
        const x0 = c[0]*curPath.minX + c[2]*curPath.minY + c[4], y0 = c[1]*curPath.minX + c[3]*curPath.minY + c[5];
        const x1 = c[0]*curPath.maxX + c[2]*curPath.maxY + c[4], y1 = c[1]*curPath.maxX + c[3]*curPath.maxY + c[5];
        let px = Math.min(x0, x1), py = Math.min(y0, y1);
        let pw = Math.max(0.4, Math.abs(x1 - x0)), ph = Math.max(0.4, Math.abs(y1 - y0));
        // Clip to whatever clip path was active when this shape was drawn —
        // a shape entirely outside its clip is invisible in the real PDF and
        // must not be exported at all; a partially-clipped one is truncated
        // to just its visible portion.
        if (curPath.clip) {
          const clipped = intersectRects({ minX: px, maxX: px + pw, minY: py, maxY: py + ph }, curPath.clip);
          if (clipped.maxX - clipped.minX < 0.4 || clipped.maxY - clipped.minY < 0.4) continue;
          px = clipped.minX; py = clipped.minY;
          pw = Math.max(0.4, clipped.maxX - clipped.minX); ph = Math.max(0.4, clipped.maxY - clipped.minY);
        }
        if (pw < 0.4 && ph < 0.4) continue;
        const shapeColor = isStrokeOnly ? strokeColor : fillColor;
        if (!isStrokeOnly && isNearWhite(shapeColor)) continue;
        if (curPath.isSimpleRect) {
          if (isStrokeOnly && pw > 2.5 && ph > 2.5) {
            // A genuinely 2D stroked rectangle (a cell/row border drawn as one
            // rectangle-stroke, not already a thin line) — draw its 4 edges,
            // not a solid fill of the whole area.
            const bw = 0.75;
            const boxTop = pageHPt - (py + ph), boxLeft = px;
            simpleRects.push({ x: boxLeft, yTop: boxTop, w: pw, h: bw, color: shapeColor });
            simpleRects.push({ x: boxLeft, yTop: boxTop + ph - bw, w: pw, h: bw, color: shapeColor });
            simpleRects.push({ x: boxLeft, yTop: boxTop, w: bw, h: ph, color: shapeColor });
            simpleRects.push({ x: boxLeft + pw - bw, yTop: boxTop, w: bw, h: ph, color: shapeColor });
          } else {
            simpleRects.push({ x: px, yTop: pageHPt - (py + ph), w: pw, h: ph, color: shapeColor });
          }
        } else {
          complexPaths.push({ x: px, yTop: pageHPt - (py + ph), w: pw, h: ph });
        }
      }
    }
    return { simpleRects: simpleRects, complexPaths: complexPaths };
  }

  function docxModeColorInRect(data, canvasWidth, canvasHeight, x0, y0, x1, y1) {
    const counts = new Map();
    x0 = Math.max(0, Math.floor(x0)); y0 = Math.max(0, Math.floor(y0));
    x1 = Math.min(canvasWidth - 1, Math.ceil(x1)); y1 = Math.min(canvasHeight - 1, Math.ceil(y1));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const idx = (y * canvasWidth + x) * 4;
        const key = data[idx] + ',' + data[idx + 1] + ',' + data[idx + 2];
        counts.set(key, (counts.get(key) || 0) + 1);
      }
    }
    let best = null, bestCount = -1;
    counts.forEach(function (c, k) { if (c > bestCount) { bestCount = c; best = k; } });
    return best;
  }

  async function renderComplexPathCrop(page, textItems, boxPt, renderScale) {
    const padX = Math.min(15, Math.max(2, boxPt.w * 0.15));
    const padY = Math.min(15, Math.max(2, boxPt.h * 0.15));
    const cropXPt = boxPt.x - padX, cropYPt = boxPt.yTop - padY;
    const cropWPt = boxPt.w + padX * 2, cropHPt = boxPt.h + padY * 2;
    const viewport = page.getViewport({ scale: renderScale });
    const fullCanvas = document.createElement('canvas');
    fullCanvas.width = Math.ceil(viewport.width); fullCanvas.height = Math.ceil(viewport.height);
    const fullCtx = fullCanvas.getContext('2d');
    await page.render({ canvasContext: fullCtx, viewport: viewport }).promise;

    const cropX = Math.max(0, Math.floor(cropXPt * renderScale));
    const cropY = Math.max(0, Math.floor(cropYPt * renderScale));
    const cropW = Math.min(fullCanvas.width - cropX, Math.ceil(cropWPt * renderScale));
    const cropH = Math.min(fullCanvas.height - cropY, Math.ceil(cropHPt * renderScale));
    if (cropW <= 0 || cropH <= 0) return null;

    const cropCanvas = document.createElement('canvas');
    cropCanvas.width = cropW; cropCanvas.height = cropH;
    const cropCtx = cropCanvas.getContext('2d');
    cropCtx.drawImage(fullCanvas, cropX, cropY, cropW, cropH, 0, 0, cropW, cropH);

    // wash any text that overlaps this crop
    const origImgData = cropCtx.getImageData(0, 0, cropW, cropH);
    const origData = origImgData.data;
    textItems.forEach(function (item) {
      const ix = item.x * renderScale - cropX, iyTop = item.yTop * renderScale - cropY;
      const iw = item.width * renderScale, ih = item.fontSize * 1.3 * renderScale;
      if (ix + iw < 0 || iyTop + ih < 0 || ix > cropW || iyTop > cropH) return;
      const padX = iw * 0.3 + 3, padY = ih * 0.5 + 3;
      const bg = docxModeColorInRect(origData, cropW, cropH, ix - padX, iyTop - padY, ix + iw + padX, iyTop + ih + padY);
      if (bg) { cropCtx.fillStyle = 'rgb(' + bg + ')'; cropCtx.fillRect(ix, iyTop, iw, ih); }
    });

    return { x: cropXPt, yTop: cropYPt, w: cropWPt, h: cropHPt, base64: cropCanvas.toDataURL('image/png').split(',')[1] };
  }

  function buildDocxImageShapeXml(id, x, yTop, w, h, rId, zIndex) {
    return '<w:r><w:pict><v:shape id="' + id + '" style="position:absolute;left:' + x.toFixed(2) + 'pt;top:' + yTop.toFixed(2) + 'pt;width:' + Math.max(0.1, w).toFixed(2) + 'pt;height:' + Math.max(0.1, h).toFixed(2) + 'pt;mso-position-horizontal-relative:page;mso-position-vertical-relative:page;z-index:' + zIndex + '">' +
      '<v:imagedata r:id="' + rId + '" o:title=""/></v:shape></w:pict></w:r>';
  }

  function buildDocxRectShapeXml(id, x, yTop, w, h, colorHex, zIndex) {
    return '<w:r><w:pict><v:rect id="' + id + '" style="position:absolute;left:' + x.toFixed(2) + 'pt;top:' + yTop.toFixed(2) + 'pt;width:' + Math.max(0.1, w).toFixed(2) + 'pt;height:' + Math.max(0.1, h).toFixed(2) + 'pt;mso-position-horizontal-relative:page;mso-position-vertical-relative:page;z-index:' + zIndex + '" fillcolor="#' + colorHex + '" stroked="f"/></w:pict></w:r>';
  }

  // indentLeftPt / firstLineOffsetPt (optional): paragraph left indent and
  // first-line offset (negative = hanging) in points.
  function buildDocxTextShapeXml(id, x, yTop, w, h, spans, fontSize, direction, align, zIndex, indentLeftPt, firstLineOffsetPt, noWrap) {
    if (!spans || spans.length === 0) return '';
    const combinedText = spans.map(function (s) { return s.text; }).join('');
    if (!combinedText || !combinedText.trim()) return '';
    const jc = align || (direction === 'rtl' ? 'right' : 'left');
    const halfPoints = Math.max(2, Math.round((fontSize || 10) * 2));
    const runsXml = spans.map(function (s) {
      if (!s.text) return '';
      const rPr = '' +
        (s.bold ? '<w:b/><w:bCs/>' : '') +
        (s.italic ? '<w:i/><w:iCs/>' : '') +
        (s.underline ? '<w:u w:val="single"/>' : '') +
        (direction === 'rtl' ? '<w:rtl/>' : '') +
        '<w:sz w:val="' + halfPoints + '"/><w:szCs w:val="' + halfPoints + '"/>' +
        '<w:color w:val="' + (s.color || '000000') + '"/>';
      const pieces = s.text.split('\n');
      const body = pieces.map(function (piece, i) {
        const t = piece ? '<w:t xml:space="preserve">' + escapeXml(piece) + '</w:t>' : '';
        return (i > 0 ? '<w:br/>' : '') + t;
      }).join('');
      return '<w:r><w:rPr>' + rPr + '</w:rPr>' + body + '</w:r>';
    }).join('');
    const indL = Math.round((indentLeftPt || 0) * 20);
    const indF = Math.round((firstLineOffsetPt || 0) * 20);
    const indXml = (indL || indF)
      ? '<w:ind w:left="' + indL + '"' + (indF > 0 ? ' w:firstLine="' + indF + '"' : (indF < 0 ? ' w:hanging="' + (-indF) + '"' : '')) + '/>'
      : '';
    const pPr = indXml + '<w:jc w:val="' + jc + '"/><w:spacing w:after="0" w:before="0" w:line="240" w:lineRule="auto"/>' + (direction === 'rtl' ? '<w:bidi/>' : '');
    return '<w:r><w:pict><v:shape id="' + id + '" style="position:absolute;left:' + x.toFixed(2) + 'pt;top:' + yTop.toFixed(2) + 'pt;width:' + Math.max(4, w).toFixed(2) + 'pt;height:' + Math.max(4, h).toFixed(2) + 'pt;mso-position-horizontal-relative:page;mso-position-vertical-relative:page;mso-fit-shape-to-text:t' + (noWrap ? ';mso-wrap-style:none' : '') + ';z-index:' + zIndex + '" filled="f" stroked="f">' +
      '<v:textbox inset="0,0,0,0" style="mso-fit-shape-to-text:t' + (noWrap ? ';mso-wrap-style:none' : '') + '"><w:txbxContent><w:p><w:pPr>' + pPr + '</w:pPr>' + runsXml + '</w:p></w:txbxContent></v:textbox></v:shape></w:pict></w:r>';
  }

  function estimateDocxTextHeight(text, fontSizePt, boxWidthPt, minHeightPt) {
    const avgCharWidthPt = Math.max(1, fontSizePt * 0.55);
    const charsPerLine = Math.max(1, Math.floor(boxWidthPt / avgCharWidthPt));
    const lines = Math.max(1, Math.ceil((text || '').length / charsPerLine));
    return Math.max(minHeightPt, lines * fontSizePt * 1.3);
  }

  function computeAutoShrinkFontSize(text, initialFontSizePt, boxWidthPt, boxHeightPt) {
    let fontSize = initialFontSizePt;
    const minFontSize = Math.max(5, initialFontSizePt * 0.5);
    for (let i = 0; i < 20 && fontSize > minFontSize; i++) {
      const estH = estimateDocxTextHeight(text, fontSize, boxWidthPt, 0);
      if (estH <= boxHeightPt * 1.1) break;
      fontSize = Math.max(minFontSize, fontSize - 0.5);
    }
    return fontSize;
  }

  function docxAlignmentToJc(alignment) {
    if (alignment === 'center') return 'center';
    if (alignment === 'justify') return 'both';
    if (alignment === 'right') return 'right';
    return 'left';
  }

  // Shaped scripts (Indic, Thai, Khmer, Arabic ...) are drawn with the font's own layout: marks take no room and
  // conjuncts are narrower than their separate letters. Measuring letter by letter therefore over-states a word by
  // about a quarter, so lines wrapped too early and the font was shrunk for nothing. Each word of a shaped font gets
  // its real laid-out width, shared over its letters (rc.wu = width at 1 pt); rc.wu is used by the measure functions.
  // getM(rc) -> { shaped, key, wordWidth(text, size), widthOfTextAtSize(ch, size) }
  function annotateShapedWidths(rich, getM) {
    let i = 0;
    while (i < rich.length) {
      const m = getM(rich[i]);
      if (!m || !m.shaped || /\s/.test(rich[i].ch)) { i++; continue; }
      let j = i, txt = '';
      while (j < rich.length && !/\s/.test(rich[j].ch)) {
        const mj = getM(rich[j]);
        if (!mj || mj.key !== m.key) break;
        txt += rich[j].ch; j++;
      }
      if (j === i) { i++; continue; }
      let total = 0, nominal = 0; const nom = [];
      try { total = m.wordWidth(txt, 1000) / 1000; } catch (e) { total = 0; }
      for (let k = i; k < j; k++) { const w = m.widthOfTextAtSize(rich[k].ch, 1000) / 1000; nom.push(w); nominal += w; }
      if (total > 0 && nominal > 0) { const sc = total / nominal; for (let k = i; k < j; k++) rich[k].wu = nom[k - i] * sc; }
      i = j;
    }
  }

  function computeFittedFontSizeRealSpans(spans, wPt, hPt, initialFontSizePt, fontForChar) {
    if (!spans || spans.length === 0 || !fontForChar) return initialFontSizePt;
    const richChars = richCharsFromTranslatedParagraphs([spans]);
    if (richChars.length === 0) return initialFontSizePt;
    annotateShapedWidths(richChars, function (rc) { return fontForChar(rc.ch, rc.bold, rc.italic); });
    const minFontSize = Math.max(5, initialFontSizePt * 0.4);
    const fit = fitTextToBoxRich(
      richChars,
      function (fontSizeRaw) { return function (rc) { return rc.wu != null ? rc.wu * fontSizeRaw : fontForChar(rc.ch, rc.bold, rc.italic).widthOfTextAtSize(rc.ch, fontSizeRaw); }; },
      Math.max(4, wPt), Math.max(4, hPt), initialFontSizePt,
      { minFontSize: minFontSize, shrinkFactor: 0.97, lineHeightMultiplier: 1.2 }
    );
    return fit.fontSize;
  }

  function computeFittedFontSizeReal(text, format, wPt, hPt, initialFontSizePt, fontForChar) {
    if (!text || !text.trim() || !fontForChar) return initialFontSizePt;
    const richChars = richCharsFromTranslatedParagraphs([
      [{ text: text, color: format.color, bold: format.bold, italic: format.italic }]
    ]);
    annotateShapedWidths(richChars, function (rc) { return fontForChar(rc.ch, rc.bold, rc.italic); });
    const minFontSize = Math.max(5, initialFontSizePt * 0.4);
    const fit = fitTextToBoxRich(
      richChars,
      function (fontSizeRaw) { return function (rc) { return rc.wu != null ? rc.wu * fontSizeRaw : fontForChar(rc.ch, rc.bold, rc.italic).widthOfTextAtSize(rc.ch, fontSizeRaw); }; },
      Math.max(4, wPt), Math.max(4, hPt), initialFontSizePt,
      { minFontSize: minFontSize, shrinkFactor: 0.97, lineHeightMultiplier: 1.2 }
    );
    return fit.fontSize;
  }

  function looksLikelyUntranslated(translatedText, targetLanguage) {
    const arabicTargetRe = /arabic|urdu|persian|farsi|pashto/i;
    if (arabicTargetRe.test(targetLanguage || '')) return false;
    const stripped = (translatedText || '').replace(/<\/?[biu]>/gi, '');
    if (!stripped.trim()) return false;
    const arabicCount = (stripped.match(/[\u0600-\u06FF]/g) || []).length;
    if (arabicCount === 0) return false;
    return (arabicCount / stripped.length) > 0.3;
  }

  function insertListLineBreaksIntoText(text) {
    const markerRe = /(?:^|[\s\n])(\d{1,3}|[a-zA-Z])[.\)]\s+/g;
    const matches = [];
    let m;
    while ((m = markerRe.exec(text))) {
      const raw = m[1];
      const isNum = /^\d+$/.test(raw);
      const val = isNum ? parseInt(raw, 10) : raw.toLowerCase().charCodeAt(0) - 96;
      const markerStart = m.index + m[0].indexOf(raw);
      matches.push({ markerStart: markerStart, val: val, isNum: isNum });
    }
    if (matches.length < 2) return text;
    const breakBefore = new Set();
    let runStart = 0;
    for (let i = 1; i <= matches.length; i++) {
      const prev = matches[i - 1];
      const cur = matches[i];
      const continues = cur && cur.isNum === prev.isNum && cur.val === prev.val + 1;
      if (!continues) {
        if (i - runStart >= 2) { for (let j = runStart; j < i; j++) breakBefore.add(matches[j].markerStart); }
        runStart = i;
      }
    }
    if (breakBefore.size === 0) return text;
    const positions = Array.from(breakBefore).sort(function (a, b) { return a - b; });
    let result = '', last = 0;
    positions.forEach(function (pos) {
      result += text.slice(last, pos).replace(/[\s\n]+$/, '') + '\n';
      last = pos;
    });
    result += text.slice(last);
    return result;
  }

  function docxRectsOverlap(a, b) {
    const ax1 = a.x + a.w, ay1 = a.yTop + a.h, bx1 = b.x + b.w, by1 = b.yTop + b.h;
    const ox = Math.min(ax1, bx1) - Math.max(a.x, b.x);
    const oy = Math.min(ay1, by1) - Math.max(a.yTop, b.yTop);
    if (ox <= 0 || oy <= 0) return 0;
    const areaA = Math.max(1, a.w * a.h);
    return (ox * oy) / areaA;
  }

  // patch_mirror.py: Arabic-Indic digits -> Western digits (LTR output only)
  function westernDigitsOnly(s) {
    return String(s).replace(/[\u0660-\u0669]/g, function (c) { return String(c.charCodeAt(0) - 0x0660); })
      .replace(/[\u06F0-\u06F9]/g, function (c) { return String(c.charCodeAt(0) - 0x06F0); });
  }
  function buildDocxTextPlacements(pageRegions, responseByRegionId, pd, fontForChar) {
    const groupPlacements = [];
    const fallbackCandidates = [];
    // Horizontal extent of all detected content on this page (points): a
    // widened single-token box is kept inside it, so e.g. white header
    // text is not pushed past a table's edge onto the white page.
    let contentMinX = Infinity, contentMaxX = -Infinity;
    pageRegions.forEach(function (r) {
      if (r.region_type === 'rotated') return;   // private layout area, not part of the page's content
      const rb = r.region_box;
      if (rb) { contentMinX = Math.min(contentMinX, rb.left); contentMaxX = Math.max(contentMaxX, rb.left + rb.w); }
      (r.blue_boxes || []).forEach(function (b) { contentMinX = Math.min(contentMinX, b.left); contentMaxX = Math.max(contentMaxX, b.right); });
    });

    // Right edge of the text itself (where the lines really end): on a picture page a free-text region can reach past it (a stamp or a
    // scan edge inside the region), and the translated lines must not run out to that wider edge.
    let textMaxX = -Infinity;
    pageRegions.forEach(function (r) { if (r.region_type === 'rotated') return; (r.blue_boxes || []).forEach(function (b) { if (b.pic) textMaxX = Math.max(textMaxX, b.naturalRight != null ? b.naturalRight : b.right); }); });
    // Picture pages: the OCR boxes give every line a slightly different height, although the page uses one body size.
    // Boxes close to the page's median size are drawn with that median, so the translated page keeps one size.
    const picSizes = [];
    pageRegions.forEach(function (r) { if (r.region_type === 'rotated') return; (r.blue_boxes || []).forEach(function (b) { if (b.pic && b.fontSize > 0) picSizes.push(b.fontSize); }); });
    picSizes.sort(function (x, y) { return x - y; });
    const picMedian = picSizes.length >= 8 ? picSizes[Math.floor((picSizes.length - 1) / 2)] : 0;
    const pageHasRtl = pageRegions.some(function (r) { return r.region_type !== 'rotated' && (r.blue_boxes || []).some(function (b) { return b.direction === 'rtl'; }); });
    pageRegions.forEach(function (region) {
      if (!region.blue_boxes || region.blue_boxes.length === 0) return;
      const blueById = new Map();
      region.blue_boxes.forEach(function (b) { blueById.set(b.id, b); });
      const groups = responseByRegionId.get(region.region_id) || [];
      const coveredIds = new Set();
      groups.forEach(function (group) {
        // status "skip" = already in the output language: nothing is injected, the boxes stay as they are
        // (an annotation's original text is removed from the file, so its skipped text must be drawn again)
        if (group.status === 'skip' && region.region_type !== 'annotation') return;
        const boxes0 = (group.source_box_ids || []).map(function (id) { return blueById.get(id); }).filter(Boolean);
        if (boxes0.length === 0) return;
        boxes0.forEach(function (b) { coveredIds.add(b.id); });
        // a box made of several wrapped lines is analysed line by line (same as before the lines were joined)
        const boxes = [];
        boxes0.forEach(function (b) {
          if (b._lines && b._lines.length > 1) b._lines.forEach(function (l, li) { boxes.push(Object.assign({}, b, l, { left: Math.max(l.left != null ? l.left : b.left, b.left), right: Math.min(l.right != null ? l.right : b.right, b.right), _lineText: l.text }, li > 0 ? { text: '', markupText: '' } : {})); });
          else boxes.push(b);
        });
        const left = Math.min.apply(null, boxes.map(function (b) { return b.left; }));
        const right = Math.max.apply(null, boxes.map(function (b) { return b.right; }));
        const top = Math.min.apply(null, boxes.map(function (b) { return b.yTop; }));
        const bottom = Math.max.apply(null, boxes.map(function (b) { return b.yTop + b.height; }));
        const fmt = dominantFormat(boxes, function (b) { return b._lineText != null ? b._lineText : b.text; });
        // fontSize/geometry are stored in the internal detection-scale units
        // (same as left/right/yTop) — must go through pd.sx/pd.sy exactly like
        // position does, or the font renders at the wrong (scaled) size.
        // ===== PATCH (standalone, not in project): robust group font size =====
        // OCR polygon heights are noisy (one line with tall glyphs/dots reads bigger), and the project's
        // max-of-lines then blew one paragraph up. Use the lower median of the lines' sizes instead.
        const fontSizeRaw = (function () {
          // a fragment cut off a line (id ends in _S1, _S2 ...) is a few words of that line: its own height is not a reliable size, the whole line's is
          const whole = boxes.filter(function (b) { return !/_S\d+$/.test(String(b.id)); });
          const a = (whole.length ? whole : boxes).map(function (b) { return b.fontSize || 10; }).sort(function (x, y) { return x - y; });
          const own = a[Math.floor((a.length - 1) / 2)];
          // snap to the median of the boxes of the SAME size class (within about 15 % of this one), not to the median of the whole page:
          // a page with body text, a heading and small table / address text has several real sizes, and one page median would pull
          // the body down (or the small text up) to a size none of them has
          if (picMedian && boxes.every(function (b) { return b.pic; })) {
            const near = picSizes.filter(function (v) { return v >= own * 0.87 && v <= own * 1.15; });
            if (near.length >= 3) return near[Math.floor((near.length - 1) / 2)];
          }
          return own;
        })();
        const fontSizePt = fontSizeRaw * pd.sy;
        let text = mergeSplitAddresses(group.translated_text || group.source_text || '',
          boxes.slice().sort(function (a, b) { return a.yTop - b.yTop; }).map(function (b) { return b.text; }));
        // Direction (character shaping/reading order) must reflect the
        // TRANSLATED text actually being shown, not the source box's own
        // script — translating Arabic to English changes which way the text
        // itself reads. Alignment (left/right/center/justify), on the other
        // hand, is a layout decision the SOURCE document made (e.g. a centered
        // heading) and is captured from the source geometry so it carries over.
        const direction0 = classifyDirection(text) === 'rtl' ? 'rtl' : 'ltr';
        if (direction0 === 'ltr') text = westernDigitsOnly(text);
        const direction = classifyDirection(text) === 'rtl' ? 'rtl' : 'ltr';
        const sourceDirection = boxes[0].direction || 'ltr';
        // First-line indent / hanging indent (e.g. "A. ..." or "a) ..." items
        // whose continuation lines start further right than the first line):
        // for a paragraph of 3+ lines whose continuation lines all start at
        // the SAME left edge, but the first line starts elsewhere, the text
        // column is the continuation lines' edge. Alignment is judged against
        // that edge (otherwise a justified hanging-indent paragraph was
        // misread as centered), and the indent is reproduced in the Word
        // paragraph. LTR only; RTL keeps the previous behaviour.
        const nlOf = function (b) { return (b.naturalLeft != null ? b.naturalLeft : b.left); };
        const orderedLines = boxes.slice().sort(function (a, b) { return a.yTop - b.yTop; });
        let indentInfo = null;
        if (sourceDirection !== 'rtl' && orderedLines.length >= 3) {
          const contLeftEdges = orderedLines.slice(1).map(nlOf);
          const contLeft = Math.min.apply(null, contLeftEdges);
          const sameTol = Math.max(3, (right - left) * 0.01);
          const contAligned = contLeftEdges.every(function (x) { return (x - contLeft) <= sameTol; });
          const firstLeft = nlOf(orderedLines[0]);
          if (contAligned && Math.abs(firstLeft - contLeft) > sameTol) {
            indentInfo = { firstLeft: firstLeft, contLeft: contLeft };
          }
        }
        // Direction rule (user, 2026-11-26): the placement side changes only when the source text is NOT centre/justify
        // AND the source direction differs from the target direction. Otherwise the source alignment is kept.
        const alignmentFromSource = detectGroupAlignment(boxes, indentInfo ? indentInfo.contLeft : left, right, sourceDirection, region.region_type);
        // Mixed region (LTR and RTL boxes in one region): the text keeps the side of its own source direction.
        // Normal region: the side follows the target direction when the source direction differs.
        const regionIsMixed = Array.from(new Set(region.blue_boxes.map(function (b) { return b.direction || 'ltr'; }))).length > 1;
        // Group status (from the translator, per region group): "multi" = the group holds both RTL and LTR
        // text, so no box of it changes side (source alignment kept); "LTR" = every box of the group is placed
        // with RTL alignment (right); "RTL" = every box is placed with LTR alignment (left). Centre/justify
        // text is never moved. No status (or "none") = the older rule below.
        let gStatus = String((group && group.groupstatus) || '').toLowerCase();
        // The LTR/RTL group status only flips sides on a page that has right-to-left source text. A page made only of
        // left-to-right text (e.g. Italian -> English) keeps the source alignment of every box.
        if (!pageHasRtl && (gStatus === 'ltr' || gStatus === 'rtl')) gStatus = 'multi';
        // Picture page: a group made only of right-to-left boxes is a pure-RTL group, whatever label the region as a whole got ("multi" because other cells of the region are Latin)
        if (picMedian && gStatus === 'multi' && region.region_box && boxes.every(function (b) { return b.pic && b.direction === 'rtl'; })) {
          // only text that sits flush against the right edge of its cell (a right-aligned Arabic label); centred or free-standing text keeps its place
          const rbx = region.region_box, nrMax = Math.max.apply(null, boxes.map(function (b) { return b.naturalRight != null ? b.naturalRight : b.right; }));
          if (nrMax >= rbx.left + rbx.w - 0.1 * rbx.w) gStatus = 'rtl';
        }
        // A continuous paragraph (two or more lines flowing into each other) that is alone in its region is
        // judged by its OWN direction, even when its region group is "multi": RTL paragraph -> placed LTR,
        // LTR -> RTL. (Several cells sharing one region keep the "multi" rule.)
        if (pageHasRtl && gStatus === 'multi' && boxes.length >= 2 && region.blue_boxes.length === boxes0.length) gStatus = (sourceDirection === 'rtl') ? 'rtl' : 'ltr';
        const alignment = (gStatus === 'multi')
          ? alignmentFromSource
          : ((gStatus === 'ltr' || gStatus === 'rtl')
            ? ((alignmentFromSource === 'center' || alignmentFromSource === 'justify') ? alignmentFromSource : (gStatus === 'ltr' ? 'right' : 'left'))
            : ((alignmentFromSource === 'center' || alignmentFromSource === 'justify' || sourceDirection === direction)
              ? alignmentFromSource
              : (regionIsMixed ? (sourceDirection === 'rtl' ? 'right' : 'left') : (direction === 'rtl' ? 'right' : 'left'))));

        // A paragraph's LAST line being shorter is just where the paragraph
        // ends, not a "shaped" layout - so it is left out of this check.
        // Otherwise almost every normal (e.g. justified) paragraph was laid
        // out line-by-line with a forced left alignment and a last-line width
        // budget copied from the source, which made the translation spill
        // onto an extra line even when it would fit in fewer.
        // "Shaped" = the lines do not all START at the same edge (e.g. text
        // flowing around something). Judged on the START edge in the source's
        // reading direction (left for LTR, right for RTL) of every line
        // except the first (a first-line / hanging indent is normal) - NOT on
        // line widths: ragged line ENDS (a short last line, or right-aligned
        // RTL lines of different lengths) are normal paragraph text and go
        // to the single-box path, which runs from the text's start edge to
        // the blue box's far edge. Centered text is never "shaped".
        // pieces of one text line (a line that was cut at a gap into several boxes) count as ONE line here
        const linesInOrder = (function () {
          const out = [];
          boxes.slice().sort(function (a, b) { return a.yTop - b.yTop; }).forEach(function (b) {
            const last = out[out.length - 1];
            if (last && Math.abs(last.yTop - b.yTop) <= 0.3 * Math.min(last.height, b.height)) {
              const nl = function (x) { return x.naturalLeft != null ? x.naturalLeft : x.left; }, nr = function (x) { return x.naturalRight != null ? x.naturalRight : x.right; };
              out[out.length - 1] = Object.assign({}, last, { left: Math.min(last.left, b.left), right: Math.max(last.right, b.right), naturalLeft: Math.min(nl(last), nl(b)), naturalRight: Math.max(nr(last), nr(b)), height: Math.max(last.height, b.height) });
            } else out.push(b);
          });
          return out;
        })();
        const startOf = function (b) {
          return sourceDirection === 'rtl' ? (b.naturalRight != null ? b.naturalRight : b.right) : (b.naturalLeft != null ? b.naturalLeft : b.left);
        };
        const shapeStarts = linesInOrder.slice(1).map(startOf);
        const startSpread = shapeStarts.length ? (Math.max.apply(null, shapeStarts) - Math.min.apply(null, shapeStarts)) : 0;
        // A line that runs beside a filled box (a sidebar) on its right ends at that box's left edge: the lines above/below it
        // reach the full width, so the paragraph is shaped around the sidebar.
        const rightLimitOf = function (b) {
          let lim = b.right;
          if (sourceDirection === 'rtl') return lim;
          const bl = (b.naturalLeft != null ? b.naturalLeft : b.left);
          (pageRegions || []).forEach(function (r2) {
            if (r2 === region || r2.region_type !== 'red' || !r2.region_box) return;
            const q = r2.region_box;
            if (Math.min(q.top + q.h, b.yTop + b.height) - Math.max(q.top, b.yTop) < 0.5 * b.height) return;
            if (q.left > bl + 30 && q.left - 4 < lim) lim = q.left - 4;
          });
          return lim;
        };
        const limSpread = linesInOrder.length >= 3 ? (Math.max.apply(null, linesInOrder.map(rightLimitOf)) - Math.min.apply(null, linesInOrder.map(rightLimitOf))) : 0;
        const isShaped = alignment !== 'center' && ((shapeStarts.length >= 2 && startSpread > Math.max(3, (right - left) * 0.02)) || limSpread > Math.max(10, (right - left) * 0.08));

        // A text that is one single unbreakable token (an e-mail address, a number) cannot flow line by line around anything:
        // it goes to the single-box path below, which keeps it whole on one line.
        const isOneToken = (function () {
          const pt = buildStyledSpansFromMarkup(text, fmt).map(function (sp) { return sp.text || ''; }).join('').trim();
          return !!pt && !/\s/.test(pt) && !NO_SPACE_SCRIPT_RE.test(pt);
        })();
        if (isShaped && fontForChar && !isOneToken) {
          const sortedBoxes = linesInOrder;
          // Each line's slot runs from its text's start pixel (source reading
          // direction) to the far edge of its blue box.
          const slots = sortedBoxes.map(function (b) {
            const nl = (b.naturalLeft != null ? b.naturalLeft : b.left);
            const nr = (b.naturalRight != null ? b.naturalRight : b.right);
            const x0 = sourceDirection === 'rtl' ? b.left : nl;
            const x1 = sourceDirection === 'rtl' ? nr : rightLimitOf(b);
            return { xPt: x0 * pd.sx, wPt: Math.max(1, x1 - x0) * pd.sx, hPt: b.height * pd.sy };
          });
          const styledSpans = buildStyledSpansFromMarkup(text, fmt);
          const totalHPt = slots.reduce(function (s, sl) { return s + sl.hPt; }, 0);
          const maxWPt = Math.max.apply(null, slots.map(function (sl) { return sl.wPt; }));
          const fittedSize = computeFittedFontSizeRealSpans(styledSpans, maxWPt, totalHPt, fontSizeRaw * pd.sy, fontForChar);
          const richChars = richCharsFromTranslatedParagraphs([styledSpans]);
          annotateShapedWidths(richChars, function (rc) { return fontForChar(rc.ch, rc.bold, rc.italic); });
          const measureFn = function (rc) { return rc.wu != null ? rc.wu * fittedSize : fontForChar(rc.ch, rc.bold, rc.italic).widthOfTextAtSize(rc.ch, fittedSize); };
          const wrappedLines = wrapLogicalStringRichMultiWidth(richChars, measureFn, function (lineIdx) {
            return slots[Math.min(lineIdx, slots.length - 1)].wPt;
          });
          // If the translation needs far more lines than the original had
          // slots for (every original line was short/narrow, so the per-line
          // width budget is tiny), stacking the overflow below the last slot
          // has no height limit and can run into the next paragraph — fall
          // through to the normal single-box path instead, which has font
          // auto-shrink to stay contained.
          if (wrappedLines.length <= slots.length + 3 && wrappedLines.length <= slots.length * 1.5) {
            let curYTop = sortedBoxes[0].yTop * pd.sy;
            wrappedLines.forEach(function (lineChars, idx) {
              const slot = slots[Math.min(idx, slots.length - 1)];
              const lineSpans = richCharsLineToSpans(lineChars);
              if (lineSpans.length === 0) { curYTop += slot.hPt; return; }
              groupPlacements.push({
                x: slot.xPt, yTop: curYTop, w: slot.wPt, h: slot.hPt,
                spans: lineSpans, fontSize: fittedSize,
                direction: direction, align: docxAlignmentToJc(direction === 'rtl' ? 'right' : 'left')
              });
              curYTop += slot.hPt;
            });
            return;
          }
        }
        // For left/right-aligned (non-centered, non-justified) text, the box
        // should run from the text's own natural starting edge to the
        // region's far border — not the full region width on both sides,
        // which made every line in a region equally wide regardless of where
        // its text actually began, and could visually shift/misalign it.
        let boxLeft = left, boxRight = right;
        let indentLeftPt = 0, firstLineOffsetPt = 0;
        if (indentInfo) {
          boxLeft = Math.min(indentInfo.firstLeft, indentInfo.contLeft);
          indentLeftPt = (indentInfo.contLeft - boxLeft) * pd.sx;
          firstLineOffsetPt = (indentInfo.firstLeft - indentInfo.contLeft) * pd.sx;
        } else if (alignment === 'justify' && sourceDirection !== 'rtl' && boxes.length >= 2) {
          // an indented justified paragraph (a sub-bullet): it keeps its own left edge, not the region's
          const srtB = boxes.slice().sort(function (a, b) { return a.yTop - b.yTop; });
          const nlB = function (b) { return b.naturalLeft != null ? b.naturalLeft : b.left; };
          const restL = Math.min.apply(null, srtB.slice(1).map(nlB)), firstL = nlB(srtB[0]);
          boxLeft = Math.max(left, Math.min(firstL, restL));
          // a bullet / first-line indent: the first line starts at its own place, the others at theirs (as in a paragraph of three or more lines)
          if (Math.abs(firstL - restL) > Math.max(3, (right - left) * 0.01)) {
            indentLeftPt = (Math.max(left, restL) - boxLeft) * pd.sx;
            firstLineOffsetPt = (Math.max(left, firstL) - Math.max(left, restL)) * pd.sx;
          }
        } else if (alignment === 'left' || alignment === 'right') {
          const naturalLeft = Math.min.apply(null, boxes.map(function (b) { return (b.naturalLeft != null ? b.naturalLeft : b.left); }));
          const naturalRight = Math.max.apply(null, boxes.map(function (b) { return (b.naturalRight != null ? b.naturalRight : b.right); }));
          if (sourceDirection === 'rtl') { boxRight = naturalRight; }
          else if (alignment === 'right' && region.region_type === 'green') { boxLeft = left; }   // right-aligned text grows to the left: the free space to its left is its room
          else { boxLeft = naturalLeft; }
          // Short hard-wrapped lines (a signature block, an address): the translation wraps at about the width the
          // original block had, not across the whole region.
          if (boxes.length >= 2) {
            if (sourceDirection === 'rtl' && alignment === 'right') {
              const w0 = naturalRight - Math.min.apply(null, boxes.map(function (b) { return (b.naturalLeft != null ? b.naturalLeft : b.left); }));
              if (w0 < 0.75 * (naturalRight - left)) boxLeft = Math.max(left, naturalRight - w0 * 1.15);
            } else if (sourceDirection !== 'rtl' && alignment === 'left') {
              const w0 = Math.max.apply(null, boxes.map(function (b) { return (b.naturalRight != null ? b.naturalRight : b.right); })) - naturalLeft;
              if (w0 < 0.75 * (right - naturalLeft)) boxRight = Math.min(right, naturalLeft + w0 * 1.15);
            }
          }
        }
        // RTL source placed left-aligned. Green (free text) regions: the translation starts at the box's
        // own left edge, no extra left inset. Red regions (table cells): the source's right-side space is
        // mirrored as the left inset, so the text keeps some air from the cell border.
        if (!indentInfo && alignment === 'left' && sourceDirection === 'rtl') {
          if (region.region_type === 'green') {
            boxLeft = left;
          } else {
            const mirrorNR = Math.max.apply(null, boxes.map(function (b) { return (b.naturalRight != null ? b.naturalRight : b.right); }));
            boxLeft = left + Math.max(0, right - mirrorNR);
          }
          boxRight = right;
        }
        // A vertical rule (page border, column line) right beside the box edge: the text keeps 3 units of air from it
        // instead of running into it (justified translated lines reach the box edge exactly).
        const natL = Math.min.apply(null, boxes.map(function (b) { return b.naturalLeft != null ? b.naturalLeft : b.left; })), natR = Math.max.apply(null, boxes.map(function (b) { return b.naturalRight != null ? b.naturalRight : b.right; }));
        (pd.rects || []).concat(pd.strokedRules || []).forEach(function (q) {
          if (!(q.w < 5 && q.h > 20)) return;
          const rx = q.x + q.w / 2;
          if (Math.min(q.yTop + q.h, bottom) - Math.max(q.yTop, top) < 0.6 * (bottom - top)) return;
          // a rule at or beyond the right end of the original text (it may lie inside a wider box): the text stops short of it
          if (rx >= natR - 3 && rx <= boxRight + 4 && rx - 3 > boxLeft + 10) boxRight = rx - 3;
          else if (rx <= natL + 3 && rx >= boxLeft - 4 && boxRight > rx + 13) boxLeft = rx + 3;
        });
        // the left edge of a neighbouring filled box (sidebar) is such a rule too: the text beside it keeps 4 units from it
        (pageRegions || []).forEach(function (r2) {
          if (r2 === region || r2.region_type !== 'red' || !r2.region_box) return;
          const q = r2.region_box;
          if (Math.min(q.top + q.h, bottom) - Math.max(q.top, top) < 0.5 * (bottom - top)) return;
          if (q.left > natL + 30 && q.left <= boxRight + 4 && q.left >= natR - 14 && q.left - 4 > boxLeft + 10 && q.left - 4 < boxRight) boxRight = q.left - 4;
        });
        let xPt = boxLeft * pd.sx, wPt = (boxRight - boxLeft) * pd.sx;
        const yTopPt = top * pd.sy;
        let hPt = (bottom - top) * pd.sy;
        // Picture page, a group that is the only content of its table cell: the translation may use the whole cell height
        // (a longer English text then wraps instead of shrinking to the height of the one-line Arabic original).
        if (picMedian && boxes.every(function (b) { return b.pic; }) && region.region_type === 'red' && region.region_box && boxes0.length === region.blue_boxes.length) {
          const cellBottom = (region.region_box.top + region.region_box.h) * pd.sy - 1;
          if (cellBottom - yTopPt > hPt) hPt = cellBottom - yTopPt;
        }
        // Text inside a table cell never touches or crosses the cell's own side borders (2 pt of air on each side)
        if (region.region_type === 'red' && region.region_box && region.region_box.w * pd.sx > 20) {
          const cL = region.region_box.left * pd.sx + 2, cR = (region.region_box.left + region.region_box.w) * pd.sx - 2;
          if (xPt < cL) { wPt -= cL - xPt; xPt = cL; }
          if (xPt + wPt > cR) wPt = Math.max(10, cR - xPt);
        }
        if (region.region_type === 'green' && isFinite(textMaxX) && boxes.every(function (b) { return b.pic; }) && sourceDirection !== 'rtl' && alignment !== 'right' && xPt + wPt > textMaxX * pd.sx + 1) {
          wPt = Math.max(10, textMaxX * pd.sx - xPt);
        }
        // Picture page, a free-text paragraph: the translation may use the empty space under it (up to the next text below),
        // so a longer English text is not shrunk to the height of the Arabic lines it replaces.
        if (region.region_type === 'green') {
          const gx0 = Math.min.apply(null, boxes.map(function (b) { return b.naturalLeft != null ? b.naturalLeft : b.left; })), gx1 = Math.max.apply(null, boxes.map(function (b) { return b.naturalRight != null ? b.naturalRight : b.right; }));
          const gBottom = bottom;
          let nextTop = Infinity;
          pageRegions.forEach(function (r2) {
            if (r2.region_type === 'rotated') return;
            // a table cell / coloured bar that starts below the paragraph also ends the free space (its own text can sit lower than its edge)
            if (r2 !== region && r2.region_type === 'red' && r2.region_box) {
              const cx0 = r2.region_box.left, cx1 = r2.region_box.left + r2.region_box.w;
              if (r2.region_box.top >= gBottom - 0.3 * (gBottom - top) && r2.region_box.top > top + 1 && Math.min(gx1, cx1) - Math.max(gx0, cx0) > 0.3 * Math.min(gx1 - gx0, cx1 - cx0)) {
                // the cell's own text starts a little lower than its edge: half of that padding may still be used
                const firstTop = Math.min.apply(null, (r2.blue_boxes || []).map(function (o) { return o.yTop; }).concat([Infinity]));
                const pad = isFinite(firstTop) && firstTop > r2.region_box.top ? 0.5 * (firstTop - r2.region_box.top) : 0;
                nextTop = Math.min(nextTop, r2.region_box.top + pad);
              }
            }
            (r2.blue_boxes || []).forEach(function (o) {
              if ((group.source_box_ids || []).indexOf(o.id) >= 0) return;   // the group's own lines (other groups of the same region below it do count)
              const ox0 = o.naturalLeft != null ? o.naturalLeft : o.left, ox1 = o.naturalRight != null ? o.naturalRight : o.right;
              const ov = Math.min(gx1, ox1) - Math.max(gx0, ox0);
              if (o.yTop >= gBottom - 0.3 * (gBottom - top) && o.yTop > top + 1 && ov > 0.3 * Math.min(gx1 - gx0, ox1 - ox0)) nextTop = Math.min(nextTop, o.yTop);
            });
          });
          const roomPt = (nextTop - 0.4 * Math.max.apply(null, boxes.map(function (b) { return b.fontSize || 10; }))) * pd.sy - yTopPt;   // leave a little air above the next text
          // with no text below, the room ends at the foot of the page (a 6 % margin kept) - never past it
          const pageFloorPt = pd.ph > 0 ? pd.ph * 0.94 - yTopPt : Infinity;
          if (roomPt > hPt) hPt = Math.max(hPt, Math.min(roomPt, 1.6 * hPt + 4, pageFloorPt));
        }
        // a list bullet the OCR read as a tiny middle dot (or another dot-like mark) is written as a proper round bullet
        const styledSpans = buildStyledSpansFromMarkup(String(text).replace(/^(\s*(?:<[^>]+>\s*)*)[\u00B7\u2219\u2027\u22C5\u2022]\s+/, '$1\u2022 '), fmt);
        // A single word / e-mail address / number (no whitespace) that is
        // wider than its box is never wrapped or shrunk: the box is widened
        // to fit it at its own font size, growing away from the side the
        // text is anchored to (left-aligned -> to the right, right-aligned
        // -> to the left, centered -> both sides).
        const plainText = styledSpans.map(function (sp) { return sp.text || ''; }).join('').trim();
        const singleToken = !!plainText && !/\s/.test(plainText) && !NO_SPACE_SCRIPT_RE.test(plainText);   // Chinese/Japanese/Thai text has no spaces but must still wrap
        let tokenFontPt = fontSizePt;
        if (fontForChar && singleToken) {
          let tokenW = 0;
          styledSpans.forEach(function (sp) {
            Array.from(sp.text || '').forEach(function (ch) { tokenW += fontForChar(ch, sp.bold, sp.italic).widthOfTextAtSize(ch, fontSizePt); });
          });
          // generous slack: Word/LibreOffice metrics differ slightly from
          // pdf-lib's, and a single token must never break onto a 2nd line
          let needW = tokenW * 1.08 + 4;
          // If even the whole region (table cell) is narrower than the
          // token, widening would run over the neighbouring cell's text:
          // shrink the font (down to 70% at most) to fit the region
          // first, and widen only for whatever still does not fit.
          const rbx0 = region.region_box;
          const regionW = rbx0 ? rbx0.w * pd.sx : 0;
          if (regionW > 0 && needW > Math.max(wPt, regionW)) {
            const f = Math.max(0.7, Math.max(wPt, regionW) / needW);
            tokenFontPt = fontSizePt * f;
            needW = tokenW * f * 1.08 + 4;
          }
          if (needW > wPt) {
            const extra = needW - wPt;
            if (alignment === 'right') xPt -= extra;
            else if (alignment === 'center') xPt -= extra / 2;
            wPt = needW;
            // Stay on the region's own background: never spill past the
            // region's far edge on the side it would overflow (the space
            // is taken from the other side instead).
            const rbx = region.region_box;
            if (rbx) {
              const rL = rbx.left * pd.sx, rR = (rbx.left + rbx.w) * pd.sx;
              if (wPt <= rR - rL) {
                if (xPt + wPt > rR) xPt = rR - wPt;
                if (xPt < rL) xPt = rL;
              } else {
                // wider than the region: keep the anchored edge inside it
                const anchorRight = alignment === 'right' || (alignment === 'center' && sourceDirection === 'rtl');
                xPt = anchorRight ? rR - wPt : rL;
              }
            }
            if (isFinite(contentMaxX) && isFinite(contentMinX)) {
              const minX = contentMinX * pd.sx, maxX = contentMaxX * pd.sx;
              if (wPt <= (maxX - minX)) {
                if (xPt + wPt > maxX) xPt = maxX - wPt;
                if (xPt < minX) xPt = minX;
              }
            }
          }
        }
        const fittedFontSizePt = computeFittedFontSizeRealSpans(styledSpans, wPt - indentLeftPt, hPt, tokenFontPt, fontForChar);
        groupPlacements.push({
          x: xPt, yTop: yTopPt, w: wPt, h: hPt,
          spans: styledSpans, fontSize: fittedFontSizePt,
          direction: direction, align: docxAlignmentToJc(alignment),
          indentLeftPt: indentLeftPt, firstLineOffsetPt: firstLineOffsetPt, noWrap: singleToken,
          // the last source line stops well short of the paragraph's width: the source did not stretch it, so the last line is not stretched either
          _lastShort: (function () { const ll = linesInOrder[linesInOrder.length - 1]; if (!ll || linesInOrder.length < 2) return false; return ((ll.naturalRight != null ? ll.naturalRight : ll.right) - (ll.naturalLeft != null ? ll.naturalLeft : ll.left)) < 0.75 * (right - left); })(),
          _rawFont: tokenFontPt, _para: region.region_type === 'green' || (picMedian > 0 && boxes.every(function (b) { return b.pic; })), _cell: region.region_type === 'red' && boxes.length === 1, _pic: boxes.every(function (b) { return b.pic; }), _rot: region.rot
        });
      });
      region.blue_boxes.forEach(function (b) {
        if (coveredIds.has(b.id)) return;
        if (!b.text || !b.text.trim()) return;
        const bDirection = b.direction || 'ltr';
        const naturalLeft = (b.naturalLeft != null ? b.naturalLeft : b.left);
        const naturalRight = (b.naturalRight != null ? b.naturalRight : b.right);
        const boxLeft = bDirection === 'rtl' ? b.left : naturalLeft;
        const boxRight = bDirection === 'rtl' ? naturalRight : b.right;
        const wPt = (boxRight - boxLeft) * pd.sx, hPt = b.height * pd.sy;
        const fontSizePt = (b.fontSize || 10) * pd.sy;
        const fallbackSpans = [{ text: b.text, color: b.color, bold: b.bold, italic: b.italic, underline: b.underline }];
        fallbackCandidates.push({
          x: boxLeft * pd.sx, yTop: b.yTop * pd.sy, w: wPt, h: hPt,
          spans: fallbackSpans, fontSize: computeFittedFontSizeRealSpans(fallbackSpans, wPt, hPt, fontSizePt, fontForChar),
          direction: bDirection, align: bDirection === 'rtl' ? 'right' : 'left', _rot: region.rot
        });
      });
    });

    // A fallback (untranslated/original) box that substantially overlaps a
    // translated group's box would just duplicate/clutter that same area —
    // skip it rather than render two texts on top of each other.
    // A single word that is wider than its box (it is never wrapped) can run into the label next to it on the same line, e.g. a narrow
    // source word "HUELLA" that becomes "FINGERPRINT" beside "INDEX FINGER": the word is made smaller (down to 60 %) to stop before the neighbour.
    (function separateSameLineLabels() {
      groupPlacements.forEach(function (p) {
        if (!p.noWrap || p._rot || p.direction === 'rtl' || p.align === 'right' || p.align === 'center' || !(p.w > 0) || !(p.h > 0)) return;
        let room = Infinity;
        groupPlacements.forEach(function (q) {
          if (q === p || q._rot || !(q.h > 0)) return;
          const vOv = Math.min(p.yTop + p.h, q.yTop + q.h) - Math.max(p.yTop, q.yTop);
          if (vOv < 0.5 * Math.min(p.h, q.h)) return;                  // not on the same line
          if (q.x > p.x + 1 && q.x < p.x + p.w) room = Math.min(room, q.x - p.x - 1.5);
        });
        if (room < p.w) {
          const f = Math.max(0.6, room / p.w);
          p.fontSize = p.fontSize * f;
          p.w = p.w * f;
        }
      });
    })();
    // Free-text (green region) blocks of the same source font size get ONE font size on the page (the smallest any of them needed to fit),
    // so the page does not mix e.g. 10.6 pt and 12 pt body text. Sizes within 12 % of the largest are made equal; a block that
    // had to shrink much more (a very dense paragraph) is left as it is and does not drag the others down.
    (function unifyParagraphFonts() {
      const paras = groupPlacements.filter(function (p) { return p._para && !p._rot && p._rawFont > 0; });   // rotated margin / stamp text is a size of its own: it must not set the size of the body text
      const used = new Set();
      paras.forEach(function (p) {
        if (used.has(p)) return;
        // a picture page's source sizes are measured from the picture, so they are only about equal: within 15 % is one size
        const sizeTol = p._pic ? 0.15 * p._rawFont : 0.5;
        const same = paras.filter(function (q) { return !used.has(q) && Math.abs(q._rawFont - p._rawFont) <= sizeTol && (q._pic === p._pic) && (p._pic || (q.direction || 'ltr') === (p.direction || 'ltr')); });
        same.forEach(function (q) { used.add(q); });
        const mx = Math.max.apply(null, same.map(function (q) { return q.fontSize; }));
        const eligible = same.filter(function (q) { return q.fontSize >= (p._pic ? 0.75 : 0.88) * mx; });
        if (eligible.length < 2) return;
        if (p._pic) {
          // a picture page's sizes are measured from the picture and are only about equal: the smallest one (often a short line with small
          // glyphs) must not set the size of the whole page. The page gets the median size, and no block is made larger than the size it fitted at.
          const sz = eligible.map(function (q) { return q.fontSize; }).sort(function (x, y) { return x - y; });
          const med = sz[Math.floor((sz.length - 1) / 2)];
          // paragraphs of one source size that all fitted within about 15 % of each other get exactly one size (the smallest), so the page does not
          // mix bigger and smaller body text; when the spread is wider, the smallest stays out of it and the median is used
          const target = sz[0] >= 0.85 * mx ? sz[0] : med;
          eligible.forEach(function (q) { q.fontSize = Math.min(q.fontSize, target); });
          return;
        }
        const m = Math.min.apply(null, eligible.map(function (q) { return q.fontSize; }));
        eligible.forEach(function (q) { q.fontSize = m; });
      });
    })();
    // Table-cell labels (red regions) of the same source size get one size too: sizes within 15 % of each other are one size class,
    // and every member that did not have to shrink much (>= 88 % of the largest fitted size in the class) is set to the smallest of them.
    (function unifyCellFonts() {
      const cells = groupPlacements.filter(function (p) { return !p._para && !p._rot && p._rawFont > 0 && p._cell; });
      const used = new Set();
      cells.slice().sort(function (x, y) { return x._rawFont - y._rawFont; }).forEach(function (p) {
        if (used.has(p)) return;
        const cls = cells.filter(function (q) { return !used.has(q) && q._rawFont <= p._rawFont * 1.15 && q._rawFont >= p._rawFont / 1.15; });
        cls.forEach(function (q) { used.add(q); });
        if (cls.length < 2) return;
        const mx = Math.max.apply(null, cls.map(function (q) { return q.fontSize; }));
        const eligible = cls.filter(function (q) { return q.fontSize >= 0.88 * mx; });
        if (eligible.length < 2) return;
        const m = Math.min.apply(null, eligible.map(function (q) { return q.fontSize; }));
        eligible.forEach(function (q) { q.fontSize = m; });
      });
    })();
    const placements = groupPlacements.slice();
    fallbackCandidates.forEach(function (fc) {
      const overlapsGroup = groupPlacements.some(function (gp) { return docxRectsOverlap(fc, gp) > 0.3; });
      if (!overlapsGroup) placements.push(fc);
    });
    return placements;
  }

  async function buildTranslatedDocxV2(pdfDoc, pageData, pageNumbers, responseByRegionId, onLog, fontForChar) {
    const zip = new JSZip();
    const relEntries = [];
    const mediaFiles = {};
    let rIdCounter = 1;
    let bodyXml = '';
    let maxWidthPt = 0, maxHeightPt = 0;

    for (let idx = 0; idx < pageNumbers.length; idx++) {
      const pageNum = pageNumbers[idx];
      const pd = pageData.get(pageNum);
      if (!pd) continue;
      onLog('Page ' + pageNum + ': extracting images, vectors, text...');
      const page = await pdfDoc.getPage(pageNum);
      const viewport = page.getViewport({ scale: 1 });
      const pageWPt = viewport.width, pageHPt = viewport.height;
      maxWidthPt = Math.max(maxWidthPt, pageWPt);
      maxHeightPt = Math.max(maxHeightPt, pageHPt);
      const ops = await page.getOperatorList();

      const images = await extractPageImagesForDocx(page, 2, pageHPt);
      const { simpleRects, complexPaths } = extractPageVectorsForDocx(ops, pageHPt);

      // A thin rect that the earlier underline-detection pass (in
      // buildBasePdf) already consumed - marking a text box's
      // box.underline=true, rendered as a text-level <w:u> that correctly
      // moves/resizes with the translated text - would otherwise ALSO get
      // rendered here as its own independent, fixed-position <v:rect>.
      // That duplicate does NOT move when the text is translated, leaving
      // a stray line at the original word's old coordinates. Drop any
      // thin rect that matches an underlined box's position.
      const underlinedBoxesPt = [];
      pd.pageRegions.forEach(function (region) {
        region.blue_boxes.forEach(function (b) {
          if (b.underline || (b.markupText && /<u>/.test(b.markupText))) {
            underlinedBoxesPt.push({
              left: b.left * pd.sx, right: b.right * pd.sx,
              bottom: (b.yTop + b.height) * pd.sy, height: b.height * pd.sy
            });
          }
        });
      });
      const simpleRectsFiltered = underlinedBoxesPt.length === 0 ? simpleRects : simpleRects.filter(function (r) {
        if (r.h > 3) return true;
        const consumed = underlinedBoxesPt.some(function (b) {
          const tolY = Math.max(2, b.height * 0.4);
          const withinY = Math.abs(r.yTop - b.bottom) <= tolY;
          const bw = b.right - b.left;
          const overlapsX = !(r.x + r.w < b.left + bw * 0.2 || r.x > b.left + bw * 0.8);
          return withinY && overlapsX;
        });
        return !consumed;
      });

      const textContentForCrop = await page.getTextContent();
      const cropTextItems = textContentForCrop.items.filter(function (it) { return it.str && it.str.trim(); }).map(function (it) {
        const tr = it.transform;
        const fontSize = (it.height ? it.height : Math.hypot(tr[2], tr[3])) || 10;
        return { x: tr[4], yTop: pageHPt - tr[5] - fontSize, width: (it.width || fontSize * 0.6), fontSize: fontSize };
      });

      let z = 1;
      let pageXml = '';
      for (const cp of complexPaths) {
        const crop = await renderComplexPathCrop(page, cropTextItems, cp, 2);
        if (!crop) continue;
        const fname = 'media/p' + pageNum + '_crop' + (z) + '.png';
        mediaFiles[fname] = crop.base64;
        const rId = 'rIdImg' + (rIdCounter++);
        relEntries.push({ id: rId, target: fname });
        pageXml += buildDocxImageShapeXml('crop' + pageNum + '_' + z, crop.x, crop.yTop, crop.w, crop.h, rId, z);
        z++;
      }
      simpleRectsFiltered.forEach(function (r) {
        pageXml += buildDocxRectShapeXml('rect' + pageNum + '_' + z, r.x, r.yTop, r.w, r.h, r.color, z);
        z++;
      });
      for (const im of images) {
        const fname = 'media/p' + pageNum + '_img' + (z) + '.png';
        mediaFiles[fname] = im.base64;
        const rId = 'rIdImg' + (rIdCounter++);
        relEntries.push({ id: rId, target: fname });
        pageXml += buildDocxImageShapeXml('img' + pageNum + '_' + z, im.x, im.yTop, im.w, im.h, rId, z);
        z++;
      }
      const placements = buildDocxTextPlacements(pd.pageRegions, responseByRegionId, pd, fontForChar);
      placements.forEach(function (p) {
        pageXml += buildDocxTextShapeXml('txt' + pageNum + '_' + z, p.x, p.yTop, p.w, p.h, p.spans, p.fontSize, p.direction, p.align, z + 1000, p.indentLeftPt, p.firstLineOffsetPt, p.noWrap);
        z++;
      });

      bodyXml += '<w:p>' + pageXml + '</w:p>';
      if (idx < pageNumbers.length - 1) bodyXml += '<w:p><w:r><w:br w:type="page"/></w:r></w:p>';
    }

    const widthTwips = Math.max(1, Math.round(maxWidthPt * 20));
    const heightTwips = Math.max(1, Math.round(maxHeightPt * 20));

    const documentXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<w:document xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:w10="urn:schemas-microsoft-com:office:word">' +
      '<w:body>' + bodyXml +
      '<w:sectPr><w:pgSz w:w="' + widthTwips + '" w:h="' + heightTwips + '"/><w:pgMar w:top="0" w:right="0" w:bottom="0" w:left="0" w:header="0" w:footer="0" w:gutter="0"/></w:sectPr>' +
      '</w:body></w:document>';

    const contentTypesXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="png" ContentType="image/png"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
      '<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>' +
      '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
      '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>' +
      '</Types>';

    const rootRelsXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' +
      '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>' +
      '</Relationships>';

    let docRelsInner = '<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
      '<Relationship Id="rIdSettings" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>';
    relEntries.forEach(function (r) {
      docRelsInner += '<Relationship Id="' + r.id + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="' + r.target + '"/>';
    });
    const docRelsXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + docRelsInner + '</Relationships>';

    const stylesXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      '<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial"/><w:sz w:val="20"/></w:rPr></w:rPrDefault></w:docDefaults>' +
      '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>' +
      '</w:styles>';

    const settingsXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>';

    const coreXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Translated Document</dc:title></cp:coreProperties>';

    const appXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>PDF Region Translator</Application></Properties>';

    zip.file('[Content_Types].xml', contentTypesXml);
    zip.file('_rels/.rels', rootRelsXml);
    zip.file('docProps/core.xml', coreXml);
    zip.file('docProps/app.xml', appXml);
    zip.file('word/document.xml', documentXml);
    zip.file('word/styles.xml', stylesXml);
    zip.file('word/settings.xml', settingsXml);
    zip.file('word/_rels/document.xml.rels', docRelsXml);
    Object.keys(mediaFiles).forEach(function (fname) {
      zip.file('word/' + fname, mediaFiles[fname], { base64: true });
    });

    return zip.generateAsync({ type: 'blob', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
  }

  function detectLanguageSimple(text) {
    const arabicCount = (text.match(/[\u0600-\u06FF]/g) || []).length;
    const latinCount = (text.match(/[a-zA-Z]/g) || []).length;
    const devanagariCount = (text.match(/[\u0900-\u097F]/g) || []).length;
    const chineseCount = (text.match(/[\u4E00-\u9FFF]/g) || []).length;
    const total = arabicCount + latinCount + devanagariCount + chineseCount;
    if (total === 0) return 'unknown';
    const maxCount = Math.max(arabicCount, latinCount, devanagariCount, chineseCount);
    if (maxCount / total > 0.9) {
      // Latin script alone is deliberately NOT treated as "English" here — it is
      // shared by many languages (Italian, French, Spanish, German, ...), so
      // guessing 'en' from script alone would wrongly skip translation for any
      // non-English Latin-script source whenever the target happens to be
      // English. Only scripts that map to one realistic target are pre-skipped;
      // for everything else the translation model's own rule (R10: "if already
      // in <targetLanguage>, return UNCHANGED") decides, since it actually
      // understands language, not just script.
      if (arabicCount === maxCount) return 'ar';
      if (devanagariCount === maxCount) return 'hi';
      if (chineseCount === maxCount) return 'zh';
    }
    return 'mixed';
  }

  function detectAlignment(naturalLeft, naturalRight, boxLeft, boxRight, fallbackDirection) {
    const leftMargin = naturalLeft - boxLeft;
    const rightMargin = boxRight - naturalRight;
    const boxWidth = boxRight - boxLeft;
    const tolerance = Math.max(3, boxWidth * 0.04);
    const leftSmall = leftMargin <= tolerance;
    const rightSmall = rightMargin <= tolerance;
    if (leftSmall && rightSmall) return fallbackDirection === 'rtl' ? 'right' : 'left';
    // a line that fills (almost) the whole box cannot be told apart from a centered one: it follows the text direction like the full lines around it
    if ((naturalRight - naturalLeft) >= 0.85 * boxWidth) return fallbackDirection === 'rtl' ? 'right' : 'left';
    if (Math.abs(leftMargin - rightMargin) <= tolerance) return 'center';
    return leftMargin < rightMargin ? 'left' : 'right';
  }

  // Joins the lines of one group with a space - EXCEPT where a line ends
  // in the middle of an e-mail address / URL that the PDF wrapped onto
  // the next line ("aalmajally@osoolre.co" + "m"): a space there would
  // split the address into two words.
  // Does the next line continue an address (e-mail / web) that the PDF wrapped? An address that already ends in a complete top-level
  // domain (".com") is finished: the next line ("www.g4s.com") is a new item. Only a 2-letter ending (".co") can still be cut
  // ("osoolre.co" + "m"), and then only by a short lowercase rest.
  function addressContinues(lastTok, nextText) {
    const last = String(lastTok || '').replace(/<[^>]*>/g, '');
    const next = String(nextText || '').replace(/^(?:<[^>]*>)+/, '');
    if (!/@|:\/\/|^www\./i.test(last) || /[,;:)\]]$/.test(last)) return false;
    if (/\.$/.test(last)) return /^[a-z0-9]/.test(next);
    const tld = /\.([A-Za-z]{2,})$/.exec(last);
    if (tld) {
      if (tld[1].length >= 3) {
        // finished-looking: only a clear continuation ("/path", ".com" or "ple.com/path") is joined; a new item (www.x.com, a name@, a word) is not
        if (/^(www\.|https?:|\S+@)/i.test(next)) return false;
        return /^[\/.]/.test(next) || /^[a-z0-9][a-z0-9-]*\.[a-z]{2,}/i.test(next);
      }
      const tok = (/^\S+/.exec(next) || [''])[0];
      return /^[a-z]{1,3}$/.test(tok) && (tld[1].length + tok.length) <= 4;
    }
    return /^[A-Za-z0-9.]/.test(next);
  }
  function joinGroupLineTexts(texts) {
    let out = '';
    texts.forEach(function (t) {
      const cur = String(t == null ? '' : t).trim();
      if (!cur) return;
      if (!out) { out = cur; return; }
      const lastTok = (out.match(/(\S+)$/) || ['', ''])[1];
      out += addressContinues(lastTok, cur) ? cur : (' ' + cur);
    });
    return out;
  }

  // The PDF wrapped an e-mail / URL across two lines and the translation
  // kept that break as a space ("aalmajally@osoolre.co m"): re-join it
  // using the unbroken address from the source lines.
  function mergeSplitAddresses(translated, sourceLineTexts) {
    let out = String(translated || '');
    const src = joinGroupLineTexts(sourceLineTexts || []).replace(/<[^>]*>/g, '');
    const addrs = src.split(/\s+/).map(function (t) { return t.replace(/[.,;:)\]]+$/, ''); })
      .filter(function (t) { return t.length > 4 && /@|:\/\/|^www\./i.test(t); });
    addrs.forEach(function (a) {
      if (out.indexOf(a) !== -1) return;
      const pat = Array.from(a).map(function (ch) { return ch.replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&'); }).join('(?:\\s|<[^>]*>)*');
      out = out.replace(new RegExp(pat, 'g'), function (m) { return m.replace(/\s+/g, ''); });
    });
    return out;
  }

  function detectGroupAlignment(groupBlueBoxes, areaLeft, areaRight, direction, regionType) {
    const boxWidth = areaRight - areaLeft;
    const tol = Math.max(3, boxWidth * 0.04);
    if (groupBlueBoxes.length >= 2) {
      const sorted = groupBlueBoxes.slice().sort(function (a, b) { return a.yTop - b.yTop; });
      const nonLast = sorted.slice(0, -1);
      // A justified paragraph can have the occasional short INTERNAL line
      // (a sentence ending mid-paragraph, before the next sentence starts
      // a new line) that doesn't reach the right margin - requiring EVERY
      // non-last line to touch both margins broke on exactly that case.
      // A large majority matching is enough to call the paragraph justified.
      const touchesBothMargins = function (b) {
        const nl = (b.naturalLeft != null) ? b.naturalLeft : b.left;
        const nr = (b.naturalRight != null) ? b.naturalRight : b.right;
        return (nl - areaLeft) <= tol && (areaRight - nr) <= tol;
      };
      const justifiedMatches = nonLast.filter(touchesBothMargins).length;
      const isJustified = nonLast.length > 0 && (justifiedMatches / nonLast.length) >= 0.7;
      if (isJustified) return 'justify';
      // Picture page: the region box is wider than the printed column (page margins around it), so the margins cannot be
      // used as the edges. A paragraph whose full lines all end at the same two edges, and that fills most of the area, is justified.
      if (nonLast.length > 0 && nonLast.every(function (b) { return b.pic; })) {
        // a short first line (a heading that the text continues after) does not count; the full lines after it decide
        const sets = [nonLast]; if (nonLast.length >= 3) sets.push(nonLast.slice(1));
        for (let si = 0; si < sets.length; si++) {
          const set = sets[si];
          const lefts = set.map(function (b) { return (b.naturalLeft != null) ? b.naturalLeft : b.left; }), rights = set.map(function (b) { return (b.naturalRight != null) ? b.naturalRight : b.right; });
          const cl = Math.min.apply(null, lefts), cr = Math.max.apply(null, rights);
          const lineTol = Math.max(3, (cr - cl) * 0.02);
          const edgesAgree = lefts.every(function (x) { return x - cl <= lineTol; }) && rights.every(function (x) { return cr - x <= lineTol; });
          if (edgesAgree && (cr - cl) >= 0.75 * boxWidth && (set.length >= 2 || (cr - cl) >= 0.85 * boxWidth)) return 'justify';
        }
      }
      // Even short of that threshold, a genuinely multi-line paragraph
      // whose lines mostly start at the SAME left edge is body text, not
      // a centered heading - the naturalLeft/naturalRight MIN/MAX
      // comparison below only looks at the two most extreme lines across
      // the whole group and would misread this as centered just because
      // some line happens to reach close to each margin (near-guaranteed
      // in any long paragraph, even a left-aligned one).
      if (nonLast.length >= 2) {
        const touchesLeftMargin = function (b) {
          const nl = (b.naturalLeft != null) ? b.naturalLeft : b.left;
          return (nl - areaLeft) <= tol;
        };
        const leftMatches = nonLast.filter(touchesLeftMargin).length;
        if ((leftMatches / nonLast.length) >= 0.7) {
          return direction === 'rtl' ? 'right' : 'left';
        }
      }
    }
    // Multi-line group that is not justified: the MIN-left / MAX-right
    // comparison below would call it "center" whenever one long line
    // spans the area and a short line hugs one edge (e.g. an RTL
    // sentence whose 2nd line sits at the right margin). Decide per line
    // instead: 'center' only if EVERY line is individually centered;
    // otherwise the edge the lines hug.
    if (groupBlueBoxes.length >= 2) {
      let allCentered = true, rightHug = 0, leftHug = 0;
      groupBlueBoxes.forEach(function (b) {
        const nl = (b.naturalLeft != null) ? b.naturalLeft : b.left;
        const nr = (b.naturalRight != null) ? b.naturalRight : b.right;
        const lm = nl - areaLeft, rm = areaRight - nr;
        const lineCentered = Math.abs(lm - rm) <= tol && lm > tol && rm > tol && (nr - nl) < 0.85 * boxWidth;   // a line filling the row is not a centered line
        if (!lineCentered) allCentered = false;
        if (rm <= tol) rightHug++;
        if (lm <= tol) leftHug++;
      });
      if (allCentered) return 'center';
      // left-to-right lines that all start at the same left edge (an indented / hanging-indent paragraph): left-aligned, not right-hugging
      if (direction !== 'rtl' && groupBlueBoxes.every(function (b) { return Math.abs(((b.naturalLeft != null) ? b.naturalLeft : b.left) - ((groupBlueBoxes[0].naturalLeft != null) ? groupBlueBoxes[0].naturalLeft : groupBlueBoxes[0].left)) <= 3; })) return 'left';
      // left-to-right paragraph whose full-width lines all end at the right margin (starts differ only by an indent / a sub-bullet): justified text, not right-aligned
      if (direction !== 'rtl' && rightHug >= 1) {
        const srt = groupBlueBoxes.slice().sort(function (a, b) { return a.yTop - b.yTop; }), inner = srt.slice(0, -1);
        if (inner.length && inner.every(function (b) {
          const nl = (b.naturalLeft != null) ? b.naturalLeft : b.left, nr = (b.naturalRight != null) ? b.naturalRight : b.right;
          return (nr - nl) >= 0.6 * boxWidth && (areaRight - nr) <= tol;
        })) return 'justify';
      }
      if (rightHug > leftHug) return 'right';
      if (leftHug > rightHug) return 'left';
      return direction === 'rtl' ? 'right' : 'left';
    }
    const naturalLeft = Math.min.apply(null, groupBlueBoxes.map(function (b) { return (b.naturalLeft != null) ? b.naturalLeft : b.left; }));
    const naturalRight = Math.max.apply(null, groupBlueBoxes.map(function (b) { return (b.naturalRight != null) ? b.naturalRight : b.right; }));
    if (regionType === 'green') {
      const leftMargin = naturalLeft - areaLeft, rightMargin = areaRight - naturalRight;
      // a line that fills (almost) the whole row cannot be told apart from a centered one: it follows the text direction
      if ((naturalRight - naturalLeft) >= 0.85 * boxWidth) return direction === 'rtl' ? 'right' : 'left';
      if (Math.abs(leftMargin - rightMargin) <= tol) return 'center';
      return direction === 'rtl' ? 'right' : 'left';
    }
    return detectAlignment(naturalLeft, naturalRight, areaLeft, areaRight, direction);
  }

  function boxesTouch(a, b, tol) {
    const hGap = Math.max(a.x - (b.x + b.w), b.x - (a.x + a.w));
    const vGap = Math.max(a.yTop - (b.yTop + b.h), b.yTop - (a.yTop + a.h));
    return hGap <= tol && vGap <= tol;
  }

  function findRoot(parent, a) {
    while (parent[a] !== a) { parent[a] = parent[parent[a]]; a = parent[a]; }
    return a;
  }

  function unionRoots(parent, a, b) {
    const ra = findRoot(parent, a), rb = findRoot(parent, b);
    if (ra !== rb) parent[ra] = rb;
  }

  function computeGroupBounds(rects, parent) {
    const bounds = {};
    rects.forEach(function(r, k) {
      const root = findRoot(parent, k);
      if (!bounds[root]) bounds[root] = { left: r.x, right: r.x + r.w, top: r.yTop, bottom: r.yTop + r.h };
      else {
        bounds[root].left = Math.min(bounds[root].left, r.x);
        bounds[root].right = Math.max(bounds[root].right, r.x + r.w);
        bounds[root].top = Math.min(bounds[root].top, r.yTop);
        bounds[root].bottom = Math.max(bounds[root].bottom, r.yTop + r.h);
      }
    });
    return Object.keys(bounds).map(function(k) { return bounds[k]; });
  }

  // patch_rowmerge.py: keep only the gap splits that sit on a vertical rectangle edge inside the row
  function keepBorderSeparatedSplits(splitIdx, items, rects, rowTop, rowBottom) {
    if (!splitIdx || splitIdx.length === 0) return splitIdx;
    const tol = 3;
    return splitIdx.filter(function (i) {
      if (!items[i] || !items[i + 1]) return true;
      const x = (items[i].x + items[i].width + items[i + 1].x) / 2;
      return rects.some(function (r) {
        if (r.h < 5 || r.w < 5) return false;
        const overlapsRow = r.yTop < rowBottom && r.yTop + r.h > rowTop;
        if (!overlapsRow) return false;
        return Math.abs(r.x - x) <= tol || Math.abs(r.x + r.w - x) <= tol;
      });
    });
  }
  function buildBlocks(lines, rects) {
    const STRUCTURAL_MIN_DIM = 15;
    const structural = rects.filter(function(r) { return Math.max(r.w, r.h) > STRUCTURAL_MIN_DIM; });
    const sn = structural.length;
    const sParent = new Array(sn);
    for (let k = 0; k < sn; k++) sParent[k] = k;
    const sTol = 3;
    for (let a = 0; a < sn; a++) {
      for (let b = a + 1; b < sn; b++) {
        if (boxesTouch(structural[a], structural[b], sTol)) unionRoots(sParent, a, b);
      }
    }
    const parentGroups = computeGroupBounds(structural, sParent);
    const areaLeft = lines.length ? Math.min.apply(null, lines.map(function (l) { return l.left; })) : 0;
    const areaRight = lines.length ? Math.max.apply(null, lines.map(function (l) { return l.right; })) : 0;
    const sorted = lines.slice().sort(function(a, b) { return a.yTop - b.yTop; });
    const blocks = [];
    let current = null;
    sorted.forEach(function(line) {
      const coveringGroups = parentGroups.filter(function(g) {
        // the middle of the line is inside the frame (a very big word that only starts inside a banner is not in the banner)
        const midY = line.yTop + (line.maxFontSize || 10) * 0.5;
        const yOverlap = line.yTop >= g.top - 2 && midY <= g.bottom + 2;
        if (!yOverlap) return false;
        return line.left <= g.right && line.right >= g.left;
      });
      if (coveringGroups.length) {
        // only the words that sit inside a frame belong to it; words of the same line that sit outside every frame
        // (e.g. text next to a highlighted word or a box) stay free text
        const outside = line.items.filter(function(it) {
          const cx = it.x + it.width / 2;
          return !coveringGroups.some(function(g) { return cx >= g.left - 2 && cx <= g.right + 2; });
        });
        if (outside.length === 0) {
          // a frame much narrower than the text area (a side box) does not cut the text beside it into separate blocks;
          // a wide frame (a table across the page) does
          const wide = coveringGroups.some(function (g) { return (g.right - g.left) >= 0.7 * (areaRight - areaLeft); });
          if (wide && current) { blocks.push(current); current = null; }
          return;
        }
        if (outside.length < line.items.length) {
          line = {
            yTop: Math.min.apply(null, outside.map(function(it) { return it.yTop; })), items: outside,
            minFs: Math.min.apply(null, outside.map(function(it) { return it.fontSize; })),
            maxFs: Math.max.apply(null, outside.map(function(it) { return it.fontSize; })),
            left: Math.min.apply(null, outside.map(function(it) { return it.x; })),
            right: Math.max.apply(null, outside.map(function(it) { return it.x + it.width; })),
            maxFontSize: Math.max.apply(null, outside.map(function(it) { return it.fontSize; }))
          };
        }
        // a line whose words are all outside the frames goes on as it is
      }
      if (current) {
        const prevLine = current[current.length - 1];
        const prevBottom = prevLine.yTop + prevLine.maxFontSize * 1.2;
        const gap = line.yTop - prevBottom;
        if (gap > 80) { blocks.push(current); current = [line]; }
        else current.push(line);
      } else current = [line];
    });
    if (current) blocks.push(current);
    return blocks;
  }

  function findContainingBounds(lineYTop, rowH, groupBoundsList, tol) {
    let above = null, below = null;
    groupBoundsList.forEach(function(g) {
      const gapAbove = lineYTop - g.bottom;
      if (gapAbove >= -2 && gapAbove <= tol) { if (!above || g.bottom > above.bottom) above = g; }
      const gapBelow = g.top - (lineYTop + rowH);
      if (gapBelow >= -2 && gapBelow <= tol) { if (!below || g.top < below.top) below = g; }
    });
    if (!above && !below) return null;
    const cands = [above, below].filter(Boolean);
    return {
      left: Math.min.apply(null, cands.map(function(g) { return g.left; })),
      right: Math.max.apply(null, cands.map(function(g) { return g.right; }))
    };
  }

  function detectTableCells(rects, textItems, ruledOnly) {
    const thinH = rects.filter(function(r) { return r.h < 5 && r.w > 20; });
    const thinV = rects.filter(function(r) { return r.w < 5 && r.h > 20; });

    const yPositions = [];
    thinH.forEach(function(line) {
      if (!yPositions.some(function(y) { return Math.abs(y - line.yTop) < 3; })) {
        yPositions.push(line.yTop);
      }
    });
    // On a scan the rules come from the pixels, so a stray stroke (the edge of a stamp, a signature) can add a row position of its own. A row
    // border of a table is drawn along (nearly) the whole table, a stray piece is only a short stretch: on a picture page a row position
    // whose rules are much shorter than the typical one is not used.
    if (ruledOnly && yPositions.length >= 4) {
      const lenAt = yPositions.map(function (y) {
        const iv = thinH.filter(function (ln) { return Math.abs(ln.yTop - y) < 3; }).map(function (ln) { return [ln.x, ln.x + ln.w]; }).sort(function (p, q) { return p[0] - q[0]; });
        let tot = 0, cs = 0, ce = -Infinity;
        iv.forEach(function (v) { if (v[0] > ce) { if (ce > cs) tot += ce - cs; cs = v[0]; ce = v[1]; } else if (v[1] > ce) ce = v[1]; });
        if (ce > cs) tot += ce - cs;
        return tot;
      });
      const sortedLen = lenAt.slice().sort(function (p, q) { return p - q; });
      const typical = sortedLen[Math.floor(sortedLen.length / 2)];
      const typicalRows = lenAt.filter(function (v) { return v >= 0.25 * typical; }).length;   // a real table has several row borders; a few lines are no table to compare with
      // ... and only when no vertical rule runs along the band between it and the row position above (the band is not part of the table)
      const order = yPositions.map(function (y, k) { return { y: y, len: lenAt[k] }; }).sort(function (p, q) { return p.y - q.y; });
      const kept = [];
      order.forEach(function (o) {
        if (typicalRows >= 5 && o.len < 0.25 * typical && kept.length) {
          const above = kept[kept.length - 1];
          const ruled = thinV.some(function (ln) { return Math.min(ln.yTop + ln.h, o.y) - Math.max(ln.yTop, above) >= 0.3 * (o.y - above); });
          if (!ruled) return;
        }
        kept.push(o.y);
      });
      yPositions.length = 0; kept.forEach(function (y) { yPositions.push(y); });
    }
    yPositions.sort(function(a, b) { return a - b; });

    const xPositions = [];
    thinV.forEach(function(line) {
      if (!xPositions.some(function(x) { return Math.abs(x - line.x) < 3; })) {
        xPositions.push(line.x);
      }
    });
    xPositions.sort(function(a, b) { return a - b; });

    const cells = [];
    for (let yi = 0; yi < yPositions.length - 1; yi++) {
      for (let xi = 0; xi < xPositions.length - 1; xi++) {
        const cell = {
          left: xPositions[xi],
          top: yPositions[yi],
          w: xPositions[xi + 1] - xPositions[xi],
          h: yPositions[yi + 1] - yPositions[yi]
        };
        const cellText = textItems.filter(function(it) {
          const itCenterX = it.x + it.width / 2;
          const itCenterY = it.yTop + (it.fontSize * 1.2) / 2;
          return itCenterX >= cell.left && itCenterX <= cell.left + cell.w
              && itCenterY >= cell.top && itCenterY <= cell.top + cell.h;
        });
        if (cellText.length > 0) {
          cell.textItems = cellText;
          cells.push(cell);
        }
      }
    }
    return cells;
  }

  function tokenizeForWrap(text) {
    const tokens = [];
    let i = 0;
    while (i < text.length) {
      if (text[i] === '\n') { tokens.push({ type: 'break', text: '\n' }); i++; continue; }
      const isSpace = /\s/.test(text[i]);
      let j = i + 1;
      while (j < text.length && text[j] !== '\n' && /\s/.test(text[j]) === isSpace) j++;
      tokens.push({ type: isSpace ? 'space' : 'word', text: text.slice(i, j) });
      i = j;
    }
    return tokens;
  }

  function wrapLogicalString(text, measureFn, maxWidth) {
    const tokens = tokenizeForWrap(text);
    const lines = [];
    let current = '';
    let currentWidth = 0;
    function widthOf(str) { let w = 0; for (const ch of str) w += measureFn(ch); return w; }
    function pushLine() { lines.push(current.replace(/\s+$/, '')); current = ''; currentWidth = 0; }
    for (const tok of tokens) {
      if (tok.type === 'break') { pushLine(); continue; }
      const tokWidth = widthOf(tok.text);
      if (tok.type === 'space') {
        if (currentWidth + tokWidth <= maxWidth) { current += tok.text; currentWidth += tokWidth; }
        continue;
      }
      if (currentWidth + tokWidth <= maxWidth) { current += tok.text; currentWidth += tokWidth; continue; }
      if (current.length > 0) pushLine();
      current = tok.text;
      currentWidth = tokWidth;
    }
    if (current.length > 0) pushLine();
    return lines.length ? lines : [''];
  }

  function richCharsFromTranslatedParagraphs(paragraphs) {
    const out = [];
    paragraphs.forEach(function(spans, idx) {
      if (idx > 0) out.push({ ch: '\n', color: (spans[0] && spans[0].color) || '000000', bold: !!(spans[0] && spans[0].bold), italic: !!(spans[0] && spans[0].italic), underline: !!(spans[0] && spans[0].underline) });
      spans.forEach(function(s) {
        for (const ch of s.text) out.push({ ch: ch, color: s.color, bold: s.bold, italic: s.italic, underline: s.underline });
      });
    });
    return out;
  }

  // Chinese, Japanese, Korean, Thai, Lao, Khmer and Burmese text has no spaces between words: such a "word" is cut
  // at the places the browser's own word segmenter (Intl.Segmenter) gives, so a line can break inside it. A closing
  // mark never starts a line and an opening mark never ends one.
  const NO_SPACE_SCRIPT_RE = /[\u0E00-\u0EFF\u1000-\u109F\u1780-\u17FF\u2E80-\u312F\u3130-\u318F\u31F0-\u9FFF\uA960-\uA97F\uAC00-\uD7FF\uF900-\uFAFF\uFF00-\uFFEF]|[\u{20000}-\u{2FA1F}]/u;
  const NO_LINE_START_RE = /^[\u3001\u3002\uFF0C\uFF0E\uFF1A\uFF1B\uFF01\uFF1F\uFF09\u3009\u300B\u300D\u300F\u3011,.;:!?)\]}%\u2019\u201D]/;
  const NO_LINE_END_RE = /[\u3008\u300A\u300C\u300E\u3010\uFF08(\[{\u2018\u201C]$/;
  let _wordSegmenter = null;
  function splitBreakable(chars) {
    const text = chars.map(function (c) { return c.ch; }).join('');
    if (chars.length < 2 || !NO_SPACE_SCRIPT_RE.test(text)) return [chars];
    const cuts = [];   // positions (in rich chars) before which a new part may start
    let unitStart = [];   // UTF-16 offset of every rich char
    let off = 0; chars.forEach(function (c) { unitStart.push(off); off += c.ch.length; });
    const offsetsAtCut = new Set();
    if (typeof Intl !== 'undefined' && Intl.Segmenter) {
      if (!_wordSegmenter) _wordSegmenter = new Intl.Segmenter(undefined, { granularity: 'word' });
      let pos = 0;
      for (const s of _wordSegmenter.segment(text)) { pos += s.segment.length; if (pos < text.length) offsetsAtCut.add(pos); }
    } else {
      chars.forEach(function (c, i) { if (i > 0 && NO_SPACE_SCRIPT_RE.test(c.ch)) offsetsAtCut.add(unitStart[i]); });
    }
    chars.forEach(function (c, i) { if (i > 0 && offsetsAtCut.has(unitStart[i])) cuts.push(i); });
    const parts = [];
    let from = 0;
    cuts.forEach(function (ci) {
      if (NO_LINE_START_RE.test(chars[ci].ch) || NO_LINE_END_RE.test(chars[ci - 1].ch)) return;
      parts.push(chars.slice(from, ci)); from = ci;
    });
    parts.push(chars.slice(from));
    return parts;
  }

  function tokenizeForWrapRich(richChars) {
    const tokens = [];
    let i = 0;
    while (i < richChars.length) {
      if (richChars[i].ch === '\n') { tokens.push({ type: 'break', chars: [richChars[i]] }); i++; continue; }
      const isSpace = /\s/.test(richChars[i].ch);
      let j = i + 1;
      while (j < richChars.length && richChars[j].ch !== '\n' && /\s/.test(richChars[j].ch) === isSpace) j++;
      if (isSpace) tokens.push({ type: 'space', chars: richChars.slice(i, j) });
      else splitBreakable(richChars.slice(i, j)).forEach(function (part) { tokens.push({ type: 'word', chars: part }); });
      i = j;
    }
    return tokens;
  }

  function wrapLogicalStringRich(richChars, measureFn, maxWidth) {
    const tokens = tokenizeForWrapRich(richChars);
    const lines = [];
    let current = [];
    let currentWidth = 0;
    function widthOf(chars) { let w = 0; for (const rc of chars) w += measureFn(rc); return w; }
    function trimTrailingSpace(chars) {
      let end = chars.length;
      while (end > 0 && /\s/.test(chars[end - 1].ch)) end--;
      return chars.slice(0, end);
    }
    function pushLine(hard) { const ln = trimTrailingSpace(current); if (hard) ln.hardEnd = true; lines.push(ln); current = []; currentWidth = 0; }
    for (const tok of tokens) {
      if (tok.type === 'break') { pushLine(true); continue; }
      const tokWidth = widthOf(tok.chars);
      if (tok.type === 'space') {
        if (currentWidth + tokWidth <= maxWidth) { current = current.concat(tok.chars); currentWidth += tokWidth; }
        continue;
      }
      if (currentWidth + tokWidth <= maxWidth) { current = current.concat(tok.chars); currentWidth += tokWidth; continue; }
      if (current.length > 0) pushLine();
      current = tok.chars.slice();
      currentWidth = tokWidth;
    }
    if (current.length > 0) pushLine();
    return lines.length ? lines : [[]];
  }

  function wrapLogicalStringRichMultiWidth(richChars, measureFn, widthForLineFn) {
    const tokens = tokenizeForWrapRich(richChars);
    const lines = [];
    let current = [];
    let currentWidth = 0;
    function widthOf(chars) { let w = 0; for (const rc of chars) w += measureFn(rc); return w; }
    function trimTrailingSpace(chars) {
      let end = chars.length;
      while (end > 0 && /\s/.test(chars[end - 1].ch)) end--;
      return chars.slice(0, end);
    }
    function pushLine(hard) { const ln = trimTrailingSpace(current); if (hard) ln.hardEnd = true; lines.push(ln); current = []; currentWidth = 0; }
    for (const tok of tokens) {
      const maxWidth = widthForLineFn(lines.length);
      if (tok.type === 'break') { pushLine(true); continue; }
      const tokWidth = widthOf(tok.chars);
      if (tok.type === 'space') {
        if (currentWidth + tokWidth <= maxWidth) { current = current.concat(tok.chars); currentWidth += tokWidth; }
        continue;
      }
      if (currentWidth + tokWidth <= maxWidth) { current = current.concat(tok.chars); currentWidth += tokWidth; continue; }
      if (current.length > 0) pushLine();
      current = tok.chars.slice();
      currentWidth = tokWidth;
    }
    if (current.length > 0) pushLine();
    return lines.length ? lines : [[]];
  }

  function richCharsLineToSpans(lineChars) {
    const spans = [];
    lineChars.forEach(function (rc) {
      const last = spans[spans.length - 1];
      if (last && last.color === rc.color && last.bold === !!rc.bold && last.italic === !!rc.italic && last.underline === !!rc.underline) {
        last.text += rc.ch;
      } else {
        spans.push({ text: rc.ch, color: rc.color, bold: !!rc.bold, italic: !!rc.italic, underline: !!rc.underline });
      }
    });
    return spans;
  }

  function fitTextToBoxRich(richChars, measureFactory, boxWidth, boxHeight, originalFontSize, opts) {
    opts = opts || {};
    const minFontSize = opts.minFontSize || Math.max(4, originalFontSize * 0.4);
    const shrinkFactor = opts.shrinkFactor || 0.9;
    const lineHeightMultiplier = opts.lineHeightMultiplier || 1.2;
    let fontSize = originalFontSize;
    let lines, lineHeight, neededHeight, measure;
    while (true) {
      measure = measureFactory(fontSize);
      lines = wrapLogicalStringRich(richChars, measure, boxWidth);
      lineHeight = fontSize * lineHeightMultiplier;
      neededHeight = lines.length * lineHeight;
      // A single unbreakable token (an e-mail address, a long number) wider than the box would be cut in the middle of the
      // word; shrinking the font until it fits on one line reads much better than breaking it.
      let widestToken = 0, tokenWidth = 0;
      for (const rc of richChars) {
        if (/\s/.test(rc.ch)) { tokenWidth = 0; continue; }
        tokenWidth += measure(rc);
        if (tokenWidth > widestToken) widestToken = tokenWidth;
      }
      const tokenFits = widestToken <= boxWidth;
      if ((neededHeight <= boxHeight && tokenFits) || fontSize <= minFontSize) break;
      fontSize = Math.max(minFontSize, fontSize * shrinkFactor);
    }
    let maxLineWidth = 0;
    lines.forEach(function(line) {
      let w = 0;
      for (const rc of line) w += measure(rc);
      if (w > maxLineWidth) maxLineWidth = w;
    });
    return { fontSize: fontSize, lines: lines, lineHeight: lineHeight, neededHeight: neededHeight, maxLineWidth: maxLineWidth };
  }

  function hexToRgbTriple(hex) {
    const m = /^([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
    if (!m) return [0, 0, 0];
    return [parseInt(m[1], 16) / 255, parseInt(m[2], 16) / 255, parseInt(m[3], 16) / 255];
  }

  // A stamp, a seal or a handwritten signature on a scanned page is not text to translate. Its ink is coloured (blue, violet, red) while the printed
  // text is grey-black, and the OCR still reads letters from it. Words whose picture colour is clearly chromatic, gathered into a group of three or more,
  // mark the area of such a mark; every word inside that area is left as it is (no box).
  function dropStampItems(items) {
    const chroma = function (hex) { const r = parseInt(hex.slice(0, 2), 16), g = parseInt(hex.slice(2, 4), 16), b = parseInt(hex.slice(4, 6), 16); return Math.max(r, g, b) - Math.min(r, g, b); };
    const col = items.filter(function (it) { return it.pic && /^[0-9A-Fa-f]{6}$/.test(it.color || '') && chroma(it.color) >= 48; });
    if (col.length < 3) return 0;
    const groups = [];
    col.forEach(function (it) {
      const near = groups.filter(function (g) {
        return g.items.some(function (o) {
          const fs = Math.max(it.fontSize, o.fontSize);
          return it.x < o.x + o.width + 3 * fs && o.x < it.x + it.width + 3 * fs && it.yTop < o.yTop + o.fontSize + 2 * fs && o.yTop < it.yTop + it.fontSize + 2 * fs;
        });
      });
      const g = { items: [it] };
      near.forEach(function (n) { g.items = g.items.concat(n.items); groups.splice(groups.indexOf(n), 1); });
      groups.push(g);
    });
    let removed = 0;
    groups.forEach(function (g) {
      if (g.items.length < 3) return;
      const x0 = Math.min.apply(null, g.items.map(function (o) { return o.x; })), x1 = Math.max.apply(null, g.items.map(function (o) { return o.x + o.width; }));
      const y0 = Math.min.apply(null, g.items.map(function (o) { return o.yTop; })), y1 = Math.max.apply(null, g.items.map(function (o) { return o.yTop + o.fontSize; }));
      for (let i = items.length - 1; i >= 0; i--) {
        const it = items[i], cx = it.x + it.width / 2, cy = it.yTop + it.fontSize / 2;
        if (cx >= x0 && cx <= x1 && cy >= y0 && cy <= y1) { items.splice(i, 1); removed++; }
      }
    });
    return removed;
  }

  // A sticky note (a bright, strongly coloured paper) stuck on a scanned page carries handwriting; the OCR reads numbers and fragments from it and they
  // join the printed line next to it. A word that stands on such paper - bright and strongly coloured all around it, a band several lines high (a
  // highlighter stripe is one line high) - is part of the note, not of the text: it is left as it is (no box).
  const noteRectsByPage = new Map();
  function dropNoteItems(items, img, w, h, ratio, pageNum) {
    const px = function (x, y) { const o = (y * w + x) * 4; return [img[o], img[o + 1], img[o + 2]]; };
    const onNote = function (x, y) { const c = px(x, y), mx = Math.max(c[0], c[1], c[2]), mn = Math.min(c[0], c[1], c[2]); return mx - mn >= 70 && (0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2]) >= 150; };
    const share = function (x0, x1, y0, y1) {
      let hit = 0, tot = 0;
      const sx = Math.max(1, Math.floor((x1 - x0) / 12)), sy = Math.max(1, Math.floor((y1 - y0) / 12));
      for (let y = Math.max(0, y0); y <= Math.min(h - 1, y1); y += sy) for (let x = Math.max(0, x0); x <= Math.min(w - 1, x1); x += sx) { tot++; if (onNote(x, y)) hit++; }
      return tot ? hit / tot : 0;
    };
    let removed = 0;
    const marked = [];
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (!it.pic || !(it.fontSize > 0) || it.rotated) continue;
      const x0 = Math.floor(it.x * ratio), x1 = Math.ceil((it.x + it.width) * ratio);
      const y0 = Math.floor(it.yTop * ratio), y1 = Math.ceil((it.yTop + it.fontSize) * ratio);
      if (x1 <= x0 || y1 <= y0 || share(x0, x1, y0, y1) < 0.5) continue;
      const band = Math.ceil(Math.max(2 * it.fontSize, 30) * ratio);
      if (share(x0, x1, y0 - band, y0 - 1) < 0.4 && share(x0, x1, y1 + 1, y1 + band) < 0.4) continue;   // one line high only: a highlighter stripe
      it.note = true; removed++; marked.push([x0, y0, x1, y1]);
    }
    // the paper itself: the marked words' area grows outward as long as the strip next to it is still note paper
    const rects = [];
    marked.forEach(function (m) {
      let r = m.slice();
      for (let k = 0; k < rects.length; k++) { const q = rects[k]; if (r[0] < q[2] + 6 && r[2] > q[0] - 6 && r[1] < q[3] + 6 && r[3] > q[1] - 6) { r = [Math.min(r[0], q[0]), Math.min(r[1], q[1]), Math.max(r[2], q[2]), Math.max(r[3], q[3])]; rects.splice(k, 1); k = -1; } }
      rects.push(r);
    });
    rects.forEach(function (r) {
      for (let n = 0; n < 400; n++) {
        let grew = false;
        if (r[0] > 3 && share(r[0] - 3, r[0] - 1, r[1], r[3]) >= 0.6) { r[0] -= 3; grew = true; }
        if (r[2] < w - 4 && share(r[2] + 1, r[2] + 3, r[1], r[3]) >= 0.6) { r[2] += 3; grew = true; }
        if (r[1] > 3 && share(r[0], r[2], r[1] - 3, r[1] - 1) >= 0.6) { r[1] -= 3; grew = true; }
        if (r[3] < h - 4 && share(r[0], r[2], r[3] + 1, r[3] + 3) >= 0.6) { r[3] += 3; grew = true; }
        if (!grew) break;
      }
    });
    if (rects.length) noteRectsByPage.set(pageNum, rects.map(function (r) { return { x: r[0] / ratio, yTop: r[1] / ratio, w: (r[2] - r[0]) / ratio, h: (r[3] - r[1]) / ratio }; }));
    return removed;
  }

  // On a scanned page a wide gap between two words of one line can be filled with a leader (a run of dashes, dots or an underline) that the OCR
  // does not read as text. Where the picture shows ink over most of that gap, in the band the text stands on, the two words are one line:
  // the left word is marked with the x of the word its leader runs to.
  // A drawn object (a tick box, a bullet square) in front of the first text of a line, with a clear gap between it and the text, is not part
  // of the text. Returns where each such object ends: { right, left (of the text), yTop, fs }.
  function findLeadingObjects(items, img, w, h, ratio) {
    const out = [];
    const lum = function (px, py) { const o = (py * w + px) * 4; return 0.299 * img[o] + 0.587 * img[o + 1] + 0.114 * img[o + 2]; };
    items.forEach(function (it) {
      if (!it.pic || !(it.fontSize > 0) || it.rotated) return;
      const base = it.yTop + it.fontSize;
      if (items.some(function (o) { return o !== it && o.x < it.x && Math.abs((o.yTop + o.fontSize) - base) <= 0.5 * it.fontSize; })) return;   // not the first text of its line
      const y0 = Math.max(0, Math.floor((it.yTop + 0.1 * it.fontSize) * ratio)), y1 = Math.min(h - 1, Math.ceil((it.yTop + 1.1 * it.fontSize) * ratio));
      const darkCol = function (px) { for (let y = y0; y <= y1; y++) if (lum(px, y) < 140) return true; return false; };
      const gapPx = Math.max(2, Math.floor(0.25 * it.fontSize * ratio)), maxPx = Math.ceil(2.5 * it.fontSize * ratio);
      const x0 = Math.floor(it.x * ratio);
      let px = Math.min(w - 1, x0 - gapPx);
      for (let k = 0; px >= 0 && k < maxPx && !darkCol(px); k++) px--;
      if (px < 0 || darkCol(px) === false) return;
      // the object is a compact mark: dark columns for at most about a letter's width, then clear space on its far side (a big dark picture - a stamp, a logo - is not one)
      let wpx = 0, lightRun = 0, q = px;
      while (q >= 0 && wpx <= Math.ceil(1.6 * it.fontSize * ratio) && lightRun < gapPx) { if (darkCol(q)) { lightRun = 0; wpx++; } else lightRun++; q--; }
      if (wpx > Math.ceil(1.0 * it.fontSize * ratio) || (q < 0 && lightRun < gapPx)) return;
      // ... and it is one compact mark: its connected dark run, upward and downward from the middle of the line, is about a letter high
      // (a stroke of a bigger picture - a stamp, a logo - runs on)
      const rowDark = function (yy) { for (let c = px; c > px - wpx - 1 && c >= 0; c--) if (lum(c, yy) < 140) return true; return false; };
      const mid = Math.floor((y0 + y1) / 2);
      let ya = mid, yb = mid;
      while (ya > 0 && rowDark(ya - 1) && mid - ya < 3 * it.fontSize * ratio) ya--;
      while (yb < h - 1 && rowDark(yb + 1) && yb - mid < 3 * it.fontSize * ratio) yb++;
      if (yb - ya + 1 > 1.3 * it.fontSize * ratio) return;
      // a tick box is a hollow square: dark on all four sides, clear inside (a letter or a part of a drawing is not)
      const bx0 = px - wpx + 1, bx1 = px, bh = yb - ya + 1, bw = bx1 - bx0 + 1;
      if (bw < 5 || bh < 5 || bw / bh < 0.6 || bw / bh > 1.6) return;
      const frac = function (cnt, tot) { return cnt >= 0.7 * tot; };
      let lc = 0, rc = 0, tc = 0, bc = 0;
      for (let y = ya; y <= yb; y++) { if (lum(bx0 + 1 < bx1 ? bx0 + 1 : bx0, y) < 140 || lum(bx0, y) < 140) lc++; if (lum(bx1, y) < 140 || lum(bx1 - 1, y) < 140) rc++; }
      for (let x = bx0; x <= bx1; x++) { if (lum(x, ya) < 140 || lum(x, ya + 1) < 140) tc++; if (lum(x, yb) < 140 || lum(x, yb - 1) < 140) bc++; }
      if (!(frac(lc, bh) && frac(rc, bh) && frac(tc, bw) && frac(bc, bw))) return;
      if (lum(Math.floor((bx0 + bx1) / 2), Math.floor((ya + yb) / 2)) < 140) return;
      it._leadObj = true;
      out.push({ right: (px + 1) / ratio, left: it.x, yTop: it.yTop, fs: it.fontSize });
    });
    return out;
  }

  function markLeaderGaps(items, img, w, h, ratio) {
    const lum = function (px, py) { const o = (py * w + px) * 4; return 0.299 * img[o] + 0.587 * img[o + 1] + 0.114 * img[o + 2]; };
    items.forEach(function (it) {
      if (!it.pic || !(it.fontSize > 0)) return;
      let nb = null;
      items.forEach(function (o) {
        if (o === it || o.x < it.x + it.width || Math.abs((o.yTop + o.fontSize) - (it.yTop + it.fontSize)) > 0.5 * it.fontSize) return;
        if (!nb || o.x < nb.x) nb = o;
      });
      if (!nb) return;
      const gx0 = it.x + it.width, gx1 = nb.x;
      if (gx1 - gx0 < 2 * it.fontSize) return;
      const y0 = Math.max(0, Math.floor((it.yTop + 0.55 * it.fontSize) * ratio)), y1 = Math.min(h - 1, Math.ceil((it.yTop + 0.95 * it.fontSize) * ratio));
      const x0 = Math.max(0, Math.floor((gx0 + 2) * ratio)), x1 = Math.min(w - 1, Math.floor((gx1 - 2) * ratio));
      if (x1 - x0 < 8 || y1 < y0) return;
      let inked = 0;
      for (let x = x0; x <= x1; x++) {
        let dark = false;
        for (let y = y0; y <= y1 && !dark; y++) if (lum(x, y) < 140) dark = true;
        if (dark) inked++;
      }
      if (inked >= 0.7 * (x1 - x0 + 1)) it._leaderToX = nb.x;
    });
  }

  function findGapSplits(items) {
    const gaps = [];
    // ===== PATCH (standalone, not in project): gap measured from the furthest right edge so far =====
    // (items of different lines overlap in x; the project measured only against the previous item, so a
    // free vertical corridor could be "found" where an earlier, wider item still covers it)
    let runRight = -Infinity;
    for (let i = 1; i < items.length; i++) {
      runRight = Math.max(runRight, items[i-1].x + items[i-1].width);
      gaps.push(items[i].x - runRight);
    }
    if (gaps.length === 0) return [];
    const sorted = gaps.slice().sort(function(a, b) { return a - b; });
    const normalCount = Math.max(1, Math.ceil(sorted.length * 0.6));
    let normalMax = 0;
    for (let i = 0; i < normalCount; i++) normalMax = Math.max(normalMax, sorted[i]);
    const threshold = Math.max(20, normalMax * 4);
    const splitSet = {};
    gaps.forEach(function(g, i) { if (g > threshold) splitSet[i] = true; });
    if (Object.keys(splitSet).length > 0) {
      const boundaries = [-1].concat(Object.keys(splitSet).map(Number).sort(function(a,b){return a-b;})).concat([items.length - 1]);
      for (let b = 0; b < boundaries.length - 1; b++) {
        const segStart = boundaries[b] + 1;
        const segEnd = boundaries[b + 1];
        let lastScript = null;
        for (let i = segStart; i <= segEnd; i++) {
          const s = scriptOf(items[i].str || '');
          if (s !== 'neutral') {
            if (lastScript && lastScript !== s && i > segStart) splitSet[i - 1] = true;
            lastScript = s;
          }
        }
      }
    }
    return Object.keys(splitSet).map(Number).sort(function(a,b){return a-b;});
  }

  function buildRowSegments(line, splitIdx) {
    const segments = [];
    let start = 0;
    splitIdx.forEach(function(i) {
      segments.push(line.items.slice(start, i + 1));
      start = i + 1;
    });
    segments.push(line.items.slice(start));
    return segments.map(function(segItems) {
      return {
        left: Math.min.apply(null, segItems.map(function(it) { return it.x; })),
        right: Math.max.apply(null, segItems.map(function(it) { return it.x + it.width; }))
      };
    });
  }

  function computeOwnedTextItems(textItems, regionBox, fixMode) {
    if (fixMode === 'D' || fixMode === 'DC') {
      return textItems.filter(function(it) {
        const itCenterX = it.x + it.width / 2;
        const itCenterY = it.yTop + (it.fontSize * 1.2) / 2;
        return itCenterX >= regionBox.left && itCenterX <= regionBox.left + regionBox.w
            && itCenterY >= regionBox.top && itCenterY <= regionBox.top + regionBox.h;
      });
    } else if (fixMode.indexOf('B') >= 0) {
      return textItems.filter(function(it) {
        const itCenterX = it.x + it.width / 2;
        return itCenterX >= regionBox.left - 5 && itCenterX <= regionBox.left + regionBox.w + 5;
      });
    } else if (fixMode.indexOf('A') >= 0) {
      return textItems.filter(function(it) {
        const itCenterX = it.x + it.width / 2;
        const yOverlap = it.yTop < regionBox.top + regionBox.h + 15 && (it.yTop + it.fontSize * 1.2) > regionBox.top - 15;
        const xOverlap = itCenterX >= regionBox.left - 10 && itCenterX <= regionBox.left + regionBox.w + 10;
        return yOverlap && xOverlap;
      });
    } else {
      return textItems.filter(function(it) {
        const itCenter = it.x + it.width / 2;
        const yOverlap = it.yTop < regionBox.top + regionBox.h + 2 && (it.yTop + it.fontSize * 1.2) > regionBox.top - 2;
        // a short mark (the last letter of a line) just outside the region's left / right edge belongs to the line next to it
        const tolX = (!it.pic) ? Math.max(1, Math.min(6, 0.6 * (it.fontSize || 10))) : 1;
        return yOverlap && itCenter >= regionBox.left - tolX && itCenter <= regionBox.left + regionBox.w + tolX;
      });
    }
  }

  // ===== PATCH (standalone, not in project): per-line gap split =====
  // A line whose words have a big horizontal gap inside it (e.g. "... reference number is"
  // on the left and "NCBK..." on the far right) is split into separate blue boxes. A gap is
  // "big" when it is wider than 3x the line's font size (generic, not tuned to any file).
  // Box boundaries: the first box's right edge and the second box's left edge are the point
  // midway between the end of the first box's last word and the start of the second box's
  // first word (same midpoint rule the project already uses for green-region splits).
  // The first box keeps the region's left edge, the last keeps the region's right edge.
  const _gutterCache = new WeakMap();
  function pageColumnGutters(textItems) {
    if (_gutterCache.has(textItems)) return _gutterCache.get(textItems);
    const out = [];
    const asc = groupItemsIntoLines(textItems).sort(function (p, q) { return p.yTop - q.yTop; });
    let run = [];
    const flush = function () {
      if (run.length >= 3) {
        const fs = run.reduce(function (m, l) { return Math.max(m, l.maxFontSize || 0); }, 0) || 10;
        const iv = [];
        run.forEach(function (l) { l.items.forEach(function (it) { iv.push([it.x, it.x + it.width]); }); });
        iv.sort(function (p, q) { return p[0] - q[0]; });
        const merged = [];
        iv.forEach(function (x) {
          const last = merged[merged.length - 1];
          if (last && x[0] <= last[1] + 0.2) last[1] = Math.max(last[1], x[1]); else merged.push([x[0], x[1]]);
        });
        // Justified text: by chance the stretched spaces of 3+ lines can line up into a free channel (a "river"). A line the channel
        // crosses that has 4+ words with gaps all about the same size (the channel is just one of them) is such a line of stretched
        // text: it is NOT cut there (the lines are remembered per channel, as the 3rd entry). A line of the same run with a clearly
        // wider gap (a heading with a reference, a cell next to text) is still cut. A channel only ONE (uniform) line crosses is
        // just a space inside that line, no column at all.
        const labelRe = /^(?:[\u2022\u25CF\u25AA\u00B7*\-\u2013]|\(?\d{1,3}[.)]|\(?[a-zA-Z]{1,2}[.)])$/;
        const riverInfo = function (a, b) {
          let n = 0; const rv = [];
          for (let k = 0; k < run.length; k++) {
            const its = run[k].items;
            let at = -1;
            for (let i = 1; i < its.length; i++) { if (its[i - 1].x + its[i - 1].width <= a + 1 && its[i].x >= b - 1) at = i; }
            if (at < 0) continue;
            n++;
            // the space after a bullet / list number / "A." label is a column of its own, never a river
            if (its.slice(0, at).every(function (t) { return labelRe.test(String(t.str || '').trim()); })) continue;
            if (its.length < 4) continue;
            const gs = [];
            // the space after a leading bullet / list number is wider than the word spaces and is not one of them
            const lead = leadingMarkerLen(its, fs);
            for (let i = lead >= 1 ? lead + 1 : 1; i < its.length; i++) { const g = its[i].x - (its[i - 1].x + its[i - 1].width); if (g > 0.1 * fs) gs.push(g); }
            if (gs.length < 3 || Math.max.apply(null, gs) / Math.min.apply(null, gs) > 3) continue;
            rv.push(run[k].yTop);
          }
          return { n: n, rv: rv };
        };
        const list = [];
        for (let i = 1; i < merged.length; i++) {
          if (merged[i][0] - merged[i - 1][1] < 0.45 * fs) continue;
          const ri = riverInfo(merged[i - 1][1], merged[i][0]);
          if (ri.n === 1 && (ri.rv.length === 1 || merged[i][0] - merged[i - 1][1] < 0.8 * fs)) continue;   // (E) a narrow channel that only ONE line spans is a wide space inside that line, not a column
          list.push([merged[i - 1][1], merged[i][0], ri.rv.length >= 2 ? ri.rv : []]);
        }
        if (list.length) out.push({ top: run[0].yTop, bottom: run[run.length - 1].yTop + (run[run.length - 1].maxFontSize || 10) * 1.2, list: list });
      }
      run = [];
    };
    asc.forEach(function (l) {
      const prev = run[run.length - 1];
      if (prev && l.yTop - (prev.yTop + (prev.maxFontSize || 10) * 1.2) > 0.6 * Math.max(prev.maxFontSize || 10, l.maxFontSize || 10)) flush();
      run.push(l);
    });
    flush();
    _gutterCache.set(textItems, out);
    return out;
  }

  function joinWrappedLinesOf(region) {
      const list = region.blue_boxes;
      if (list.length < 2) return;
      // List labels ("4.", "a)", "(iii)", "-" ...) sitting at the start of a line, left (or right for RTL) of the line's
      // own text box. A label is not part of the wrapped text: the line it labels starts a NEW paragraph (never a
      // continuation of the line above), and the label is put in front of that paragraph's text afterwards.
      const labelRe = /^(?:<[^>]+>)*\s*(?:\(?[0-9ivxlcdmIVXLCDM]{1,4}[.)]|\(?[A-Za-z][.)]|\([A-Za-z0-9]{1,4}\)|[\u2022\u2013\u2014\-\u25AA\u25CF])\s*(?:<[^>]+>)*$/;
      const labelOf = new Map();   // text box -> its label box
      list.forEach(function (s) {
        const plain = String(s.text || '').trim();
        // a bullet drawn as the letter "o" (a sub-bullet in a symbol font) is a list label too when it opens its row: nothing lies to its left on that row
        const _loneO = plain === 'o'
          && !list.some(function (o2) { return o2 !== s && Math.min(o2.yTop + o2.height, s.yTop + s.height) - Math.max(o2.yTop, s.yTop) >= 0.5 * Math.min(o2.height, s.height) && o2.naturalRight <= s.naturalLeft + 1; });
        if (!plain || plain.length > 6 || !(_loneO || labelRe.test(String(s.markupText || s.text || '').trim()))) return;
        let best = null;
        list.forEach(function (p) {
          if (p === s || labelOf.has(p)) return;
          if ((p.direction || 'ltr') !== (s.direction || 'ltr')) return;
          const ov = Math.min(s.yTop + s.height, p.yTop + p.height) - Math.max(s.yTop, p.yTop);
          if (ov < 0.5 * Math.min(s.height, p.height)) return;
          const rtl = (s.direction === 'rtl');
          const gapX = rtl ? (s.naturalLeft - p.naturalRight) : (p.naturalLeft - s.naturalRight);
          if (gapX < 0 || gapX > 80) return;
          if (!best || gapX < (rtl ? (s.naturalLeft - best.naturalRight) : (best.naturalLeft - s.naturalRight))) best = p;
        });
        if (best) labelOf.set(best, s);
      });
      const labelBoxes = new Set(Array.from(labelOf.values()));
      const order = list.filter(function (b) { return !labelBoxes.has(b); }).sort(function (a, b) { return a.yTop - b.yTop; });
      // Picture pages: lines of one paragraph sit at the page's usual line pitch; a clearly bigger gap above a line is a paragraph / heading break
      let usualGap = null, usualPitch = null;
      let wideColumn = false;
      if (order.length >= 8) {   // a text column has many lines as wide as the column itself (a table band of narrow cells does not)
        const x0 = Math.min.apply(null, order.map(function (b) { return b.naturalLeft; })), x1 = Math.max.apply(null, order.map(function (b) { return b.naturalRight; }));
        wideColumn = order.filter(function (b) { return (b.naturalRight - b.naturalLeft) >= 0.85 * (x1 - x0); }).length >= 8;   // many lines span the whole column
      }
      if (wideColumn && order.every(function (b) { return b.pic; })) {
        const gp = [];
        for (let i = 1; i < order.length; i++) gp.push(order[i].yTop - (order[i - 1].yTop + order[i - 1].height));
        gp.sort(function (x, y) { return x - y; });
        usualGap = gp[Math.floor((gp.length - 1) / 2)];
        // OCR boxes of a scan can overlap each other (the box is taller than the line spacing): the usual gap is then negative and says
        // nothing about where a paragraph ends. The distance from top to top of two lines does not depend on the box heights.
        if (usualGap < 0) {
          const pt = [];
          for (let i = 1; i < order.length; i++) { const d = order[i].yTop - order[i - 1].yTop; if (d > 0) pt.push(d); }
          pt.sort(function (x, y) { return x - y; });
          if (pt.length) usualPitch = pt[Math.floor((pt.length - 1) / 2)];
        }
      }
      // Justified text on a picture page: when most lines of a column run flush to the right margin, a line that stops clearly short of it
      // is the last line of a paragraph - the next line starts a new one (there is no blank line between such paragraphs on a scan).
      const paraEnd = new Set();
      (function () {
        const oneLine = function (b) { return b.pic && (b.direction || 'ltr') === 'ltr' && !(b._lines && b._lines.length > 1) && b.height <= 1.7 * Math.max(1, b.fontSize || 1) && !labelOf.has(b)
          // a piece of a line that was cut at a gap (another box sits on the same text line) is not a whole line
          // (a one or two letter speck of the OCR - a stamp stroke read as a letter - that is not next to the line does not make it a piece of a line)
          && !order.some(function (o) {
            if (o === b || !(Math.min(o.yTop + o.height, b.yTop + b.height) - Math.max(o.yTop, b.yTop) >= 0.5 * Math.min(o.height, b.height))) return false;
            const t = String(o.text || '').trim();
            if (o.pic && t.length <= 3 && (t.match(/\p{L}/gu) || []).length <= 2 && !/\p{N}/u.test(t)) {
              const side = Math.max(o.naturalLeft - b.naturalRight, b.naturalLeft - o.naturalRight);
              if (!(side >= -2 && side <= 3 * Math.max(o.fontSize || 10, b.fontSize || 10))) return false;
            }
            return true;
          }); };
        const lines = order.filter(oneLine);
        lines.forEach(function (p) {
          const tolL = Math.max(2, 0.5 * (p.fontSize || 10));
          // the column run: the lines stacked above / below p with the same left edge and size (a block of text, not the whole band)
          const col = [p], seen = new Set([p]);
          for (let qi = 0; qi < col.length; qi++) {
            const c = col[qi];
            lines.forEach(function (b) {
              if (seen.has(b)) return;
              const vgap = Math.max(b.yTop - (c.yTop + c.height), c.yTop - (b.yTop + b.height));
              const sr = Math.max(b.fontSize, c.fontSize) / Math.max(1, Math.min(b.fontSize, c.fontSize));
              if (Math.abs(b.naturalLeft - p.naturalLeft) <= tolL && vgap <= 1.0 * Math.max(b.fontSize, c.fontSize) && sr <= 1.25) { seen.add(b); col.push(b); }
            });
          }
          if (col.length < 5) return;
          const maxR = Math.max.apply(null, col.map(function (b) { return b.naturalRight; }));
          const width = maxR - Math.min.apply(null, col.map(function (b) { return b.naturalLeft; }));
          if (!(width > 0)) return;
          const flush = col.filter(function (b) { return b.naturalRight >= maxR - 0.03 * width; }).length;
          if (flush >= 0.4 * col.length && p.naturalRight < maxR - 0.1 * width) paraEnd.add(p);
        });
      })();
      const _dirOf = function (b) {
        { const t = String(b.text || '').replace(/<[^>]*>/g, ''); if (/\p{L}/u.test(t)) return classifyDirection(t) === 'rtl' ? 'rtl' : 'ltr'; }
        return b.direction || 'ltr';
      };
      const nextOf = new Map(), hasPrev = new Set();
      order.forEach(function (q) {
        if (labelOf.has(q)) return;
        let best = null, bestGap = Infinity, bestSmall = false;
        order.forEach(function (p) {
          if (p === q || nextOf.has(p) || p.yTop >= q.yTop) return;
          if (paraEnd.has(p)) return;
          // a line filled up to the margin with a leader (a run of dashes / dots / underscores) ends its sentence there: the next line is a new one
          if (p.pic && /(?:[-_=.\u2013\u2014\u2015]\s*){6,}$/.test(String(p.text || '').trim())) return;
          if (_dirOf(p) !== _dirOf(q)) return;
          // a line that opens with its own list number ("2.", "3)", "1-") begins a new item: it never continues the line above
          if (/^(?:\(?\d{1,3}[.)\-\u2013]|\(?[A-Za-z][.)])$/.test(String(q.text || '').trim().split(/\s+/)[0] || '') && String(q.text || '').trim().split(/\s+/).length > 1) return;
          // a line that opens with a drawn tick box / bullet square (found on the page picture) begins a new item as well
          if (q._leadObj) return;
          const fs = Math.max(p.fontSize || 0, q.fontSize || 0);
          if (!(fs > 0)) return;
          const gap = q.yTop - (p.yTop + p.height);
          // text sizes of a scanned / OCR page vary from line to line: lines that touch and start at the same left edge may differ more
          // (on a picture the size a line is read at is judged by the size most of its words have: one word read too tall does not count)
          const pSz = (p.pic && q.pic && p.typFs > 0 && q.typFs > 0) ? p.typFs : p.fontSize, qSz = (p.pic && q.pic && p.typFs > 0 && q.typFs > 0) ? q.typFs : q.fontSize;
          const sizeRatio = Math.max(pSz, qSz) / Math.min(pSz, qSz);
          const tightlyStacked = Math.abs(gap) <= 0.15 * fs && Math.abs(p.naturalLeft - q.naturalLeft) <= 0.3 * fs;
          const shortLast = String(q.text || '').trim().split(/\s+/).length <= 2;   // the last short line of a paragraph is a few words: its height is noisier
          // the last line of a picture paragraph that is one short word without tall letters ("procuration.") has an OCR box that is
          // only as high as its x-height + descender: it reads much smaller than the real text, and its top is lower than the line's top
          const smallTail = shortLast && p.pic && q.pic && q.fontSize < p.fontSize && String(q.text || '').trim().split(/\s+/).length === 1;
          // two picture lines that start AND end on the same edges (justified text) are one block of text even when their OCR sizes differ:
          // the OCR reads the size line by line (up to ~1.4x apart in one paragraph), but a justified paragraph keeps both margins
          const flushBoth = p.pic && q.pic && Math.abs(p.naturalLeft - q.naturalLeft) <= 0.3 * fs && Math.abs(p.naturalRight - q.naturalRight) <= 0.3 * fs && gap <= 0.5 * fs;
          if (sizeRatio > ((tightlyStacked || flushBoth) ? 1.5 : (smallTail ? 2.3 : (shortLast && p.pic && q.pic ? 1.4 : 1.15)))) return;
          const gapAdj = smallTail ? gap - 0.5 * Math.min(p.fontSize - q.fontSize, 0.6 * p.fontSize) : gap;
          // OCR text boxes of a picture are drawn tighter than the real letters, so the same line spacing leaves a larger gap
          const maxGap = (p.pic && q.pic) ? 0.85 : 0.5;
          if (gapAdj > maxGap * fs || gap < -0.5 * p.height) return;
          // two picture lines that start AND end on the same two edges are lines of one justified block, also when the OCR put one of them a bit
          // lower: the usual line pitch of the block does not cut them apart (the largest gap above still applies)
          const flushEdges = p.pic && q.pic && Math.abs(p.naturalLeft - q.naturalLeft) <= 0.3 * fs && Math.abs(p.naturalRight - q.naturalRight) <= 0.3 * fs;
          if (!flushEdges) {
            if (usualGap !== null && usualGap >= 0 && gapAdj > usualGap + 0.3 * fs) return;
            if (usualPitch !== null && (q.yTop - p.yTop) > usualPitch + 0.5 * fs) return;
          }
          const tol = Math.max(2, 0.5 * fs);
          const pLab = labelOf.get(p);
          // lines of one paragraph start at the same edge of the reading direction (right for RTL, left for LTR); the edge of a typeset
          // paragraph is a little ragged (a different last letter, a diacritic), so a bit more than the other checks is allowed there
          const startEdgeTol = Math.max(tol, 0.8 * fs);
          const sameStartEdge = (p.direction === 'rtl') ? Math.abs(p.naturalRight - q.naturalRight) <= startEdgeTol : Math.abs(p.naturalLeft - q.naturalLeft) <= startEdgeTol;
          const aligned = sameStartEdge || Math.abs(p.naturalLeft - q.naturalLeft) <= tol
            || (pLab && Math.abs(pLab.naturalLeft - q.naturalLeft) <= tol)
            || Math.abs(p.naturalRight - q.naturalRight) <= tol
            || Math.abs((p.naturalLeft + p.naturalRight) / 2 - (q.naturalLeft + q.naturalRight) / 2) <= tol;
          // a list item whose number sits inside its own first line ("2. text ..."): the lines below start where the TEXT starts,
          // a hanging indent further in from the number - on the left edge for left-to-right text, on the right edge for right-to-left text
          const firstTok = String(p.text || '').trim().split(/\s+/)[0] || '';
          const hanging = labelRe.test(firstTok) && !labelOf.has(p) && p.text.trim().length > firstTok.length
            && (p.direction === 'rtl'
              ? (q.naturalRight <= p.naturalRight + tol && p.naturalRight - q.naturalRight <= 4 * fs)
              : (q.naturalLeft >= p.naturalLeft - tol && q.naturalLeft - p.naturalLeft <= 4 * fs));
          // first-line indent: the first line starts a little inside the margin the next line starts at, and runs on past it
          const indentedFirst = !hasPrev.has(p) && !labelOf.has(p)
            && (p.direction === 'rtl'
              ? (p.naturalRight < q.naturalRight && q.naturalRight - p.naturalRight <= 2 * fs && p.naturalLeft <= q.naturalLeft + tol)
              : (p.naturalLeft > q.naturalLeft && p.naturalLeft - q.naturalLeft <= 2 * fs && p.naturalRight >= q.naturalRight - tol));
          if (!aligned && !hanging && !indentedFirst) return;
          if (gap < bestGap) { best = p; bestGap = gap; bestSmall = smallTail; }
        });
        if (best && !hasPrev.has(q)) {
          // a pair whose upper line stops well short of the margin may be two separate items: ask the line wrap check (see decideLineWraps)
          {
            const _pq2 = String(q.text || '').replace(/<[^>]*>/g, '').trim(), _pb2 = String(best.text || '').replace(/<[^>]*>/g, '').trim();
            // a line that opens with a field label ("Dirección: ...") after a line that ends a sentence starts a new item
            if (/[.!?]$/.test(_pb2) && /^[\p{Lu}\p{N}][^:;.]{0,28}:\s+\S/u.test(_pq2) && _pq2.split(':')[0].trim().split(/\s+/).length <= 4) return;
          }
          const _rb = region.region_box;
          if (_rb && _rb.w > 0) {
            const _rtl = (best.direction || 'ltr') === 'rtl';
            const _free = _rtl ? (best.naturalLeft - _rb.left) : ((_rb.left + _rb.w) - best.naturalRight);
            if (_free > 0.12 * _rb.w) {
              {
                const _plainQ = String(q.text || '').replace(/<[^>]*>/g, '').trim();
                if (/^o\s+\S/.test(_plainQ)) return;                                  // a sub-bullet "o" opens a new item
                if (!best.pic && !q.pic && best.bold && !q.bold && !(best._lines && best._lines.length > 1) && q.naturalRight - best.naturalRight > 2 * (best.fontSize || 10)) return;   // (a bold line that is clearly shorter than the text under it)   // a short bold line (a heading) is followed by new text
              }
              {
                // two lines that each open with a field label ("EL ARRENDADOR: ..." / "NIT: ...") are two fields, not one wrapped line
                const _pq = String(q.text || '').replace(/<[^>]*>/g, '').trim(), _pb = String(best.text || '').replace(/<[^>]*>/g, '').trim();
                const _lab = /^[\p{Lu}\p{N}][^:;]{0,28}:\s+\S/u; if (_lab.test(_pq) && _lab.test(_pb) && _pq.split(':')[0].trim().split(/\s+/).length <= 4 && !/[,\-]$/.test(_pb)) return;
              }
              {
                // a line that stops well short of the margin with a full stop, and a line under it that opens with a capital: two items
                const _pq3 = String(q.text || '').replace(/<[^>]*>/g, '').trim(), _pb3 = String(best.text || '').replace(/<[^>]*>/g, '').trim();
                if (/[.!?]$/.test(_pb3) && /^[^\p{Ll}\s]/u.test(_pq3)) return;
              }
              const _key = String(region.region_id || '') + '|' + _wrapClean(best.text) + '|' + _wrapClean(q.text);
              if (_wrapDecisions && _wrapDecisions.get(_key) === 'separate') return;
              if (!_wrapDecisions) _wrapCandidates.push({ key: _key, a: _wrapClean(best.text), b: _wrapClean(q.text), roomPct: Math.round(100 * _free / _rb.w) });
            }
          }
          nextOf.set(best, q); hasPrev.add(q);
          // its stroke was measured against a wrongly small font size, so a 'bold' read from it is not trustworthy
          if (bestSmall && !best.bold) { q.markupText = q.text; q.bold = false; }
        }
      });
      const merged = new Set();
      // a label joins the text box it labels (put in front of its text), also when that text is a single line
      labelOf.forEach(function (lab, p) {
        p.text = String(lab.text || '').trim() + ' ' + p.text;
        p.markupText = String(lab.markupText || lab.text || '').trim() + ' ' + (p.markupText || p.text);
        p.naturalLeft = Math.min(p.naturalLeft, lab.naturalLeft); p.naturalRight = Math.max(p.naturalRight, lab.naturalRight);
        p.left = Math.min(p.left, lab.left); p.right = Math.max(p.right, lab.right);
        merged.add(lab);
      });
      order.forEach(function (first) {
        if (hasPrev.has(first)) return;
        const chain = [first];
        let cur = first;
        while (nextOf.has(cur)) { cur = nextOf.get(cur); chain.push(cur); }
        if (chain.length < 2) return;
        const last = chain[chain.length - 1];
        // keep each line's own geometry: the alignment analysis (centered / justified / shaped) must
        // still see the separate lines of a wrapped paragraph
        first._lines = [].concat.apply([], chain.map(function (c) { return c._lines ? c._lines : [{ yTop: c.yTop, height: c.height, left: c.left, right: c.right, naturalLeft: c.naturalLeft, naturalRight: c.naturalRight, text: c.text, markupText: c.markupText, fontSize: c.fontSize, bold: c.bold, italic: c.italic, underline: c.underline }]; }));
        first.text = chain.map(function (c) { return c.text; }).join(' ');
        first.markupText = chain.map(function (c) { return c.markupText; }).join(' ');
        first.height = (last.yTop + last.height) - first.yTop;
        first.left = Math.min.apply(null, chain.map(function (c) { return c.left; }));
        first.right = Math.max.apply(null, chain.map(function (c) { return c.right; }));
        first.naturalLeft = Math.min.apply(null, chain.map(function (c) { return c.naturalLeft; }));
        first.naturalRight = Math.max.apply(null, chain.map(function (c) { return c.naturalRight; }));
        first.fontSize = Math.max.apply(null, chain.map(function (c) { return c.fontSize; }));
        // the merged paragraph's own format is the one most of its text has (a bold first line is not a bold paragraph)
        (function () {
          const wt = function (c) { return Math.max(1, String(c.text || '').length); };
          const tot = chain.reduce(function (sum, c) { return sum + wt(c); }, 0);
          ['bold', 'italic', 'underline'].forEach(function (k) {
            first[k] = chain.reduce(function (sum, c) { return sum + (c[k] ? wt(c) : 0); }, 0) * 2 > tot;
          });
        })();
        chain.slice(1).forEach(function (c) { merged.add(c); });
      });
      if (merged.size) region.blue_boxes = list.filter(function (b) { return !merged.has(b); });
      // An OCR speck lying INSIDE a paragraph of a picture (a few characters of a stamp / watermark read as text, between or across the
      // lines of the paragraph) is not a line of it and not text of its own: real words inside a paragraph always join their line.
      // Such a piece is taken out here, so the paragraph stays ONE box and the speck is not translated or written over the text.
      (function () {
        const paras = region.blue_boxes.filter(function (b) { return b.pic && b._lines && b._lines.length >= 3 && (b.direction || 'ltr') === 'ltr'; });
        if (!paras.length) return;
        const specks = new Set();
        region.blue_boxes.forEach(function (b) {
          if (!b.pic || (b._lines && b._lines.length > 1)) return;
          const t = String(b.text || '').replace(/<[^>]*>/g, '').trim();
          if (!t || t.length > 24 || t.split(/\s+/).length > 3 || /\p{L}{4,}/u.test(t)) return; // a real word (4+ letters in a row) is never a speck
          if (/\d{3,}/.test(t)) return;   // an amount / number ("$1.632.00") is real text, not a stray stroke of a stamp
          const cx = (b.naturalLeft + b.naturalRight) / 2, cy = b.yTop + b.height / 2;
          const inside = paras.some(function (p) { return p !== b && cx > p.naturalLeft && cx < p.naturalRight && cy > p.yTop && cy < p.yTop + p.height; });
          if (inside) specks.add(b);
        });
        if (specks.size) region.blue_boxes = region.blue_boxes.filter(function (b) { return !specks.has(b); });
      })();
  }

  function addBlueBoxesToRegion(targetPage, region, textItems, sx, sy, ph, rgb, fixMode, consumedItems, boxMode) {
    const regionBox = region.region_box;
    let owned = computeOwnedTextItems(textItems, regionBox, fixMode);
    owned = owned.filter(function(it) { return !consumedItems.has(it); });
    owned.forEach(function(it) { consumedItems.add(it); });
    if (owned.length === 0) return;

    const bls = groupItemsIntoLines(owned).sort(function (a, b) { return a.yTop - b.yTop; });
    const direction = classifyDirection(owned.map(function(it) { return it.str; }).join(''));

    function splitLineAtBigGaps(bl) {
      const items = bl.items; // already sorted by x
      // OCR word boxes (picture pages) have noisier gaps than real text, so the cut is less eager there
      const picLine = !!(items.length && items.every(function (it) { return it.pic; }));
      const gapLimit = 0.8 * (bl.maxFontSize || 10);
      const RTL_CH = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;
      // Justified text: a line of single words whose gaps are all wide and nearly the same (at least 2 gaps) is one run of text
      // with stretched spaces, not several columns - it is not cut at the gaps.
      let isJustified = false;
      if (items.length >= 3) {
        const gs = [];
        for (let i = 1; i < items.length; i++) gs.push(items[i].x - (items[i - 1].x + items[i - 1].width));
        // the space after a bullet or a list number is wider than the word spaces: it is not part of the test
        const lineHasRtl = items.some(function (it) { return /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/.test(String(it.str || '')); });
        const mkLen = lineHasRtl ? 0 : leadingMarkerLen(items, bl.maxFontSize);
        if (mkLen > 0 && mkLen <= gs.length) gs.splice(mkLen - 1, 1);
        if (gs.length < 2) gs.push(0, 0);
        // gaps inside a word (a hyphen split off, touching pieces) are not word gaps
        const wg = gs.filter(function (g) { return g > 0.25 * (bl.maxFontSize || 10); });
        // (picture OCR may hand over a few words as one item - that item's inner spaces are normal ones, the gaps BETWEEN items are still word gaps)
        const allWords = picLine || items.every(function (it) { return !/\s/.test(String(it.str || '').trim()); });
        // only when pieces of a word were really found (and the line has at least 4 words) are they left out of the test
        const useGaps = (!lineHasRtl && wg.length < gs.length && wg.length >= 2) ? wg : gs;
        const gmin = Math.min.apply(null, useGaps), gmax = Math.max.apply(null, useGaps);
        isJustified = allWords && gmin > 0 && gmax / gmin <= 1.6 && gmin <= 2.5 * (bl.maxFontSize || 10);   // gaps of several font sizes are columns, not stretched word spaces
        // A few word gaps can be much narrower than the rest (a comma, a thin word, noisy OCR boxes) without the line being columns:
        // what makes columns is one gap much WIDER than the others. A line of at least 5 gaps whose widest gap is within 35 % of the
        // middle one is a stretched line too.
        if (!isJustified && allWords && useGaps.length >= 5 && gmin > 0) {
          const sg = useGaps.slice().sort(function (x, y) { return x - y; });
          const med = sg[Math.floor((sg.length - 1) / 2)];
          if (med > 0 && gmax <= 1.35 * med && med <= 2.5 * (bl.maxFontSize || 10)) isJustified = true;
        }
      }
      const segs = [];
      let cur = [items[0]];
      let runRight = items[0].x + items[0].width;
      for (let i = 1; i < items.length; i++) {
        // the gap is measured from the furthest right edge so far: a small item lying INSIDE a wider word (an OCR speck) must not make the
        // space between that word and the next one look like a column gap
        const gap = items[i].x - Math.max(runRight, items[i - 1].x + items[i - 1].width);
        runRight = Math.max(runRight, items[i].x + items[i].width);
        // also a split where the text size changes a lot (>=1.5x) across a real gap
        // (e.g. a small side note sitting on the same line as a big heading)
        const fa = items[i - 1].fontSize || 0, fb = items[i].fontSize || 0;
        // (picture OCR gives capitals and short words ("EL", "LA") a much smaller size than the lowercase words beside them, up to ~1.7x on the
        // same line, so on a picture a jump has to be bigger than that to count as a different text)
        // (on a picture a speck of the OCR - an item hardly wider than a stroke - is read at a tiny size; it says nothing about the text size
        // beside it and must not cut the word that follows it away from its line)
        const speckNear = picLine && ((items[i - 1].width || 0) < 0.4 * fa || (items[i].width || 0) < 0.4 * fb);
        const sizeJump = !speckNear && fa > 0 && fb > 0 && Math.max(fa, fb) / Math.min(fa, fb) >= (picLine ? 2.2 : 1.5) && gap > 0.3 * Math.min(fa, fb);
        // a bullet or list number stays its own piece (it labels the paragraph that follows) also in a justified line
        const markerCut = i === 1 && gap > 0.25 * (bl.maxFontSize || 10) && /^(?:[\u2022\u25CF\u25AA\u00B7*\-\u2013]|\(?\d{1,3}[.)]|\(?[a-zA-Z][.)])$/.test(String(items[0].str || '').trim()) && !/[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/.test(String(items[0].str || ''));
        const gutterCut = !!bl._gutters && !items.some(function (it) { return /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/.test(String(it.str || '')); }) && bl._gutters.some(function (g) { return items[i - 1].x + items[i - 1].width <= g[0] + 1 && items[i].x >= g[1] - 1 && !(g[2] && g[2].some(function (y) { return Math.abs(y - bl.yTop) < 2; })); });
        const looseGap = picLine && RTL_CH.test(String(items[i].str || '')) === RTL_CH.test(String(items[i - 1].str || ''));   // picture OCR: word gaps are noisy, but never join Arabic with Latin
        // two columns of different scripts (English beside Arabic) share a baseline: a wide gap between an Arabic and a Latin word is a column edge even in a paragraph block
        const scriptCut = picLine && RTL_CH.test(String(items[i].str || '')) !== RTL_CH.test(String(items[i - 1].str || '')) && gap > 1.6 * gapLimit;
        const leaderJoin = items[i - 1]._leaderToX != null && Math.abs(items[i].x - items[i - 1]._leaderToX) < 0.5;   // (K) a leader of dashes / dots fills the gap
        if (((gap > (looseGap ? 1.6 : 1) * gapLimit && !isJustified && !bl._para) || markerCut || gutterCut || sizeJump || scriptCut) && !leaderJoin) { segs.push(cur); cur = []; }
        cur.push(items[i]);
      }
      segs.push(cur);
      return segs.map(function (segItems) {
        return {
          items: segItems,
          fs: Math.max.apply(null, segItems.map(function (it) { return it.fontSize || 0; })) || (bl.maxFontSize || 10),
          // the size most words of the piece have (median): one word read too tall by the OCR does not change it
          typ: (function () {
            const sz = segItems.map(function (it) { return it.fontSize || 0; }).filter(function (v) { return v > 0; }).sort(function (a, b) { return a - b; });
            return sz.length ? sz[Math.floor(sz.length / 2)] : 0;
          })(),
          left: Math.min.apply(null, segItems.map(function (it) { return it.x; })),
          right: Math.max.apply(null, segItems.map(function (it) { return it.x + it.width; }))
        };
      });
    }

    // A line that is cut at a wide gap but sits in a paragraph is one line of that paragraph with stretched spaces (a narrow column
    // with two or three words per line), not two columns: its neighbour line has the same left edge and is one piece of text itself.
    // Columns of text side by side with only a narrow gap between them (an address block, a footer in columns): where a vertical
    // channel stays free of text over at least three lines in a row (looked at over the whole page), the lines are cut there, so
    // every column is its own text.
    pageColumnGutters(textItems).forEach(function (g) {
      bls.forEach(function (l) {
        if (l.yTop >= g.top - 1 && l.yTop <= g.bottom) l._gutters = (l._gutters || []).concat(g.list);
      });
    });

    (function markParagraphLines() {
      const hasRtlItems = function (bl) { return bl.items.some(function (it) { return /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/.test(String(it.str || '')); }); };
      // the text of a line starts after its bullet / list number
      const isMarker = function (it) { return /^(?:[\u2022\u25CF\u25AA\u00B7*\-\u2013]|\(?\d{1,3}[.)]|\(?[a-zA-Z][.)])$/.test(String(it.str || '').trim()); };
      const textItems = function (bl) { return (bl.items.length > 1 && isMarker(bl.items[0])) ? bl.items.slice(1) : bl.items; };
      const lineL = function (bl) { return Math.min.apply(null, textItems(bl).map(function (it) { return it.x; })); };
      const lineR = function (bl) { return Math.max.apply(null, bl.items.map(function (it) { return it.x + it.width; })); };
      const cut = bls.map(function (bl) { return bl.items.length >= 2 && splitLineAtBigGaps(bl).length > 1; });
      // RTL paragraph lines (variant V1): an Arabic line cut only at a stretched word space (largest gap at most 2 font sizes) that sits
      // next to a line with the same right edge which is not cut is one line of a justified paragraph, not two columns.
      const rtlMaxGap = function (bl) { let g = 0; for (let k = 1; k < bl.items.length; k++) g = Math.max(g, bl.items[k].x - (bl.items[k - 1].x + bl.items[k - 1].width)); return g; };
      const lineLm = function (bl) { return Math.min.apply(null, bl.items.map(function (it) { return it.x; })); };
      const nearRtl = function (bl, i, j) {
        const nb = bls[j], fs = bl.maxFontSize || 10;
        if (!hasRtlItems(nb) || Math.abs(nb.yTop - bl.yTop) > 1.8 * fs) return false;
        if (Math.abs(lineR(nb) - lineR(bl)) > 0.6 * fs) return false;
        if (j < i && lineLm(nb) > lineLm(bl) + 0.6 * fs) return false;
        if (j > i && lineLm(nb) < lineLm(bl) - 0.6 * fs) return false;
        return true;
      };
      const verdict = bls.map(function () { return false; });
      const near = function (bl, i, j) {
        const nb = bls[j], fs = bl.maxFontSize || 10;
        if (hasRtlItems(nb) || Math.abs(nb.yTop - bl.yTop) > 1.8 * fs) return false;
        if (Math.abs(lineL(nb) - lineL(bl)) > 0.6 * fs) return false;
        const R = lineR(bl), nR = lineR(nb);
        if (nR > R + 0.6 * fs) return false;
        if (j < i && nR < R - 0.6 * fs) return false;     // the line above must reach as far right as this one
        return true;
      };
      // a cut line next to a line that is not cut is a paragraph line; a cut line next to a paragraph line is one too
      let changed = true, guard = 0;
      while (changed && guard++ < 50) {
        changed = false;
        bls.forEach(function (bl, i) {
          if (verdict[i] || !cut[i]) return;
          const rtlLine = hasRtlItems(bl);
          if (rtlLine && rtlMaxGap(bl) > 2 * (bl.maxFontSize || 10)) return;
          if (!rtlLine && (function () { const fsz = bl.maxFontSize || 10; let big = 0; for (let k = 1; k < bl.items.length; k++) { const gp = bl.items[k].x - (bl.items[k - 1].x + bl.items[k - 1].width); if (gp > 5 * fsz && gp > Math.min(bl.items[k - 1].width, bl.items[k].width)) big++; } return big >= 2; })()) return;   // a gap of several font sizes that is wider than the words beside it is a column gap, not a stretched space   // gaps of several font sizes are columns, not stretched spaces
          [i - 1, i + 1].forEach(function (j) {
            if (verdict[i] || j < 0 || j >= bls.length) return;
            if ((!cut[j] || verdict[j]) && (rtlLine ? nearRtl(bl, i, j) : near(bl, i, j))) { verdict[i] = true; changed = true; }
          });
        });
      }
      bls.forEach(function (bl, i) { bl._para = verdict[i]; });
    })();

    let blueIdx = 0;
    bls.forEach(function (bl) {
      let segs = splitLineAtBigGaps(bl);
      const bounds = segs.map(function (sg, i) {
        return {
          left: i === 0 ? regionBox.left : (segs[i - 1].right + sg.left) / 2,
          right: i === segs.length - 1 ? regionBox.left + regionBox.w : (sg.right + segs[i + 1].left) / 2
        };
      });
      segs.forEach(function (sg, i) { sg.bLeft = bounds[i].left; sg.bRight = bounds[i].right; });
      // reading order: right-to-left text reads its rightmost box first
      const segDirOf = function (sg) { return classifyDirection(sg.items.map(function (it) { return it.str; }).join('')) === 'rtl' ? 'rtl' : 'ltr'; };
      const rowIsMixed = segs.length > 1 && segs.some(function (sg) { return segDirOf(sg) !== direction; });
      if (direction === 'rtl') segs = segs.slice().reverse();
      segs.forEach(function (sg) {
        // words written on a sticky note stay out of the printed text's boxes (they took part in the layout of the line, not in its text)
        if (sg.items.some(function (it) { return it.note; })) {
          sg.items = sg.items.filter(function (it) { return !it.note; });
          // the box covers only the printed words that are left: its edges are re-measured (the note's words must not be wiped by the box)
          if (sg.items.length) {
            const nl = Math.min.apply(null, sg.items.map(function (it) { return it.x; }));
            const nr = Math.max.apply(null, sg.items.map(function (it) { return it.x + it.width; }));
            const dl = nl - sg.left, dr = nr - sg.right;
            sg.left = nl; sg.right = nr;
            if (Number.isFinite(sg.bLeft)) sg.bLeft += dl;
            if (Number.isFinite(sg.bRight)) sg.bRight += dr;
          }
        }
        if (!hasVisibleText(sg.items, fixMode)) return;
        blueIdx++;
        const sgDir = rowIsMixed ? segDirOf(sg) : direction;
        // the top of THIS box is the top of its own words: a line cut into boxes at a big gap can hold a much taller word on the other side of the
        // gap (a big faint watermark word that shares the baseline), and that word's top is not where this box's text starts
        const ownTop = (sg.items && sg.items.length) ? Math.min.apply(null, sg.items.map(function (it) { return it.yTop; })) : bl.yTop;
        const lineTop = (ownTop - bl.yTop > 0.5 * sg.fs) ? ownTop : bl.yTop;
        const lineHeight = Math.max(4, sg.fs * 1.2);
        const lineFormat = dominantFormat(sg.items, function (it) { return it.str; });
        region.blue_boxes.push({
          id: makePositionId(region.region_id + '_BLUE', sg.left, lineTop, sg.right - sg.left, lineHeight),
          yTop: lineTop,
          height: lineHeight,
          left: sg.bLeft,
          right: sg.bRight,
          naturalLeft: sg.left,
          naturalRight: sg.right,
          _leadObj: sg.items.some(function (it) { return it._leadObj; }),
          text: reconstructLogicalText(sg.items, sgDir, sg.fs),
          markupText: reconstructLogicalTextWithMarkup(sg.items, sgDir, sg.fs),
          fontSize: sg.fs,
          typFs: sg.typ,
          pic: sg.items.every(function (it) { return it.pic; }),
          direction: sgDir,
          color: lineFormat.color,
          bold: lineFormat.bold,
          italic: lineFormat.italic,
          underline: lineFormat.underline
        });
      });
    });
    // ===== Wrapped lines of one paragraph become ONE blue box =====
    // Two boxes in the same region are joined when the lower one looks like the wrapped
    // continuation of the upper one: same direction, similar font size, a normal line gap
    // (no more than half a font size), and the same alignment (left edges, right edges or
    // centers match). Each box has at most one box joined above it and one below it, so
    // boxes standing side by side in different columns are never mixed.
    joinWrappedLinesOf(region);
    // ===== PATCH (standalone, not in project): blue boxes of one region must not overlap =====
    // Lines of different columns that share a few pixels of height (a logo block, a label next to a value)
    // each stretched to the region edge. Where two boxes overlap in x AND y and their real text does not
    // overlap, the shared edge is moved to the middle of the gap between the two texts.
    const bb = region.blue_boxes;
    for (let a = 0; a < bb.length; a++) {
      for (let b = a + 1; b < bb.length; b++) {
        const p = bb[a], q = bb[b];
        const yOv = Math.min(p.yTop + p.height, q.yTop + q.height) - Math.max(p.yTop, q.yTop);
        if (yOv <= 0.3 * Math.min(p.height, q.height)) continue;
        if (Math.min(p.right, q.right) - Math.max(p.left, q.left) <= 0) continue;
        const l = p.naturalLeft <= q.naturalLeft ? p : q, r = l === p ? q : p;
        if (l.naturalRight >= r.naturalLeft) continue;           // the texts themselves overlap: leave as is
        const mid = (l.naturalRight + r.naturalLeft) / 2;
        l.right = Math.min(l.right, mid); r.left = Math.max(r.left, mid);
      }
    }
    // (the text boxes are drawn at the very end of detection, from their final geometry)
  }

  function tokenizePdfContentStream(bytes) {
    const tokens = [];
    let i = 0;
    const n = bytes.length;
    function isWS(c) { return c===0||c===9||c===10||c===12||c===13||c===32; }
    function isDelim(c) { return c===40||c===41||c===60||c===62||c===91||c===93||c===123||c===125||c===47||c===37; }
    function bytesToAscii(arr) { let s = ''; for (let k = 0; k < arr.length; k++) s += String.fromCharCode(arr[k]); return s; }
    while (i < n) {
      const c = bytes[i];
      if (isWS(c)) { i++; continue; }
      if (c === 37) { while (i < n && bytes[i] !== 10 && bytes[i] !== 13) i++; continue; }
      if (c === 40) {
        let depth = 1; i++; const buf = [];
        while (i < n && depth > 0) {
          const ch = bytes[i];
          if (ch === 92) {
            i++; const esc = bytes[i];
            const map = { 110: 10, 114: 13, 116: 9, 98: 8, 102: 12, 40: 40, 41: 41, 92: 92 };
            if (esc >= 48 && esc <= 55) {
              let oct = '';
              for (let k = 0; k < 3 && i < n && bytes[i] >= 48 && bytes[i] <= 55; k++) { oct += String.fromCharCode(bytes[i]); i++; }
              buf.push(parseInt(oct, 8) & 0xFF); continue;
            } else if (map[esc] !== undefined) { buf.push(map[esc]); i++; }
            else if (esc === 10 || esc === 13) { i++; if (esc === 13 && bytes[i] === 10) i++; }
            else { buf.push(esc); i++; }
            continue;
          }
          if (ch === 40) { depth++; buf.push(ch); i++; continue; }
          if (ch === 41) { depth--; i++; if (depth > 0) buf.push(ch); continue; }
          buf.push(ch); i++;
        }
        tokens.push({ type: 'string', bytes: buf });
        continue;
      }
      if (c === 60) {
        if (bytes[i + 1] === 60) { tokens.push({ type: 'dictStart' }); i += 2; continue; }
        i++; let hex = '';
        while (i < n && bytes[i] !== 62) { const ch = bytes[i]; if (!isWS(ch)) hex += String.fromCharCode(ch); i++; }
        i++;
        if (hex.length % 2 === 1) hex += '0';
        const buf = [];
        for (let k = 0; k < hex.length; k += 2) buf.push(parseInt(hex.substr(k, 2), 16));
        tokens.push({ type: 'string', bytes: buf });
        continue;
      }
      if (c === 62) { if (bytes[i + 1] === 62) { tokens.push({ type: 'dictEnd' }); i += 2; continue; } i++; continue; }
      if (c === 91) { tokens.push({ type: 'arrayStart' }); i++; continue; }
      if (c === 93) { tokens.push({ type: 'arrayEnd' }); i++; continue; }
      if (c === 47) {
        i++; let name = '';
        while (i < n && !isWS(bytes[i]) && !isDelim(bytes[i])) { name += String.fromCharCode(bytes[i]); i++; }
        tokens.push({ type: 'name', value: name });
        continue;
      }
      if ((c >= 48 && c <= 57) || c === 43 || c === 45 || c === 46) {
        let start = i; i++;
        while (i < n && ((bytes[i] >= 48 && bytes[i] <= 57) || bytes[i] === 46 || bytes[i] === 43 || bytes[i] === 45)) i++;
        tokens.push({ type: 'number', value: parseFloat(bytesToAscii(bytes.slice(start, i))) });
        continue;
      }
      if (c === 123 || c === 125) { i++; continue; }
      let start = i;
      while (i < n && !isWS(bytes[i]) && !isDelim(bytes[i])) i++;
      if (i === start) { i++; continue; }
      tokens.push({ type: 'op', value: bytesToAscii(bytes.slice(start, i)) });
    }
    return tokens;
  }

  function groupOperands(tokens) {
    const stream = [];
    let i = 0;
    function readValue() {
      const tok = tokens[i];
      if (tok.type === 'arrayStart') {
        i++;
        const items = [];
        while (i < tokens.length && tokens[i].type !== 'arrayEnd') items.push(readValue());
        i++;
        return { type: 'array', items: items };
      }
      i++;
      return tok;
    }
    while (i < tokens.length) {
      if (tokens[i].type === 'op') { stream.push(tokens[i]); i++; }
      else stream.push(readValue());
    }
    return stream;
  }

  function parseToUnicodeCMap(text) {
    const map = new Map();
    const bfCharRe = /beginbfchar([\s\S]*?)endbfchar/g;
    let m;
    while ((m = bfCharRe.exec(text))) {
      const pairRe = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g;
      let p;
      while ((p = pairRe.exec(m[1]))) {
        const src = parseInt(p[1], 16);
        const dstHex = p[2];
        let dst = '';
        for (let k = 0; k < dstHex.length; k += 4) dst += String.fromCharCode(parseInt(dstHex.slice(k, k + 4), 16));
        map.set(src, dst);
      }
    }
    const bfRangeRe = /beginbfrange([\s\S]*?)endbfrange/g;
    while ((m = bfRangeRe.exec(text))) {
      const tripleRe = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g;
      let t;
      while ((t = tripleRe.exec(m[1]))) {
        const lo = parseInt(t[1], 16), hi = parseInt(t[2], 16), dstStart = parseInt(t[3], 16);
        for (let code = lo; code <= hi && code - lo < 10000; code++) map.set(code, String.fromCharCode(dstStart + (code - lo)));
      }
    }
    return map;
  }

  function decodePdfStringBytes(strTok, toUnicodeMap) {
    const bytes = strTok.bytes;
    if (toUnicodeMap) {
      let out = '';
      for (let i = 0; i + 1 < bytes.length; i += 2) {
        const code = (bytes[i] << 8) | bytes[i + 1];
        out += toUnicodeMap.has(code) ? toUnicodeMap.get(code) : '';
      }
      return out;
    }
    let out = '';
    for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
    return out;
  }

  function computeApToPageTransform(bbox, matrix, rect) {
    const m = matrix || [1, 0, 0, 1, 0, 0];
    function apply(x, y) { return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]; }
    const corners = [apply(bbox[0], bbox[1]), apply(bbox[2], bbox[1]), apply(bbox[2], bbox[3]), apply(bbox[0], bbox[3])];
    const txMinX = Math.min.apply(null, corners.map(function (c) { return c[0]; }));
    const txMaxX = Math.max.apply(null, corners.map(function (c) { return c[0]; }));
    const txMinY = Math.min.apply(null, corners.map(function (c) { return c[1]; }));
    const txMaxY = Math.max.apply(null, corners.map(function (c) { return c[1]; }));
    const rectMinX = Math.min(rect[0], rect[2]), rectMaxX = Math.max(rect[0], rect[2]);
    const rectMinY = Math.min(rect[1], rect[3]), rectMaxY = Math.max(rect[1], rect[3]);
    const sx = (txMaxX - txMinX) > 1e-6 ? (rectMaxX - rectMinX) / (txMaxX - txMinX) : 1;
    const sy = (txMaxY - txMinY) > 1e-6 ? (rectMaxY - rectMinY) / (txMaxY - txMinY) : 1;
    const A = [sx, 0, 0, sy, rectMinX - txMinX * sx, rectMinY - txMinY * sy];
    return docxMultiplyCtm(m, A);
  }

  function walkAppearanceStreamText(pdfLibCtx, streamObj, textOut, depth) {
    const PDFName = PDFLib.PDFName, PDFRef = PDFLib.PDFRef, decodePDFRawStream = PDFLib.decodePDFRawStream;
    if (depth > 8 || !streamObj || !streamObj.dict) return;
    function lookup(ref) { return ref instanceof PDFRef ? pdfLibCtx.lookup(ref) : ref; }
    const dict = streamObj.dict;
    const resources = lookup(dict.get(PDFName.of('Resources')));
    let contentBytes;
    try { contentBytes = decodePDFRawStream(streamObj).decode(); } catch (e) { return; }
    const tokens = tokenizePdfContentStream(contentBytes);
    const ops = groupOperands(tokens);

    let fontDict = null, toUnicodeMap = null, fontSize = 0;
    let tm = [1, 0, 0, 1, 0, 0];
    let stack = [];
    function getFont(name) {
      if (!resources) return null;
      const fonts = lookup(resources.get(PDFName.of('Font')));
      if (!fonts) return null;
      return lookup(fonts.get(PDFName.of(name)));
    }
    function getToUnicode(fdict) {
      if (!fdict) return null;
      const tuRef = fdict.get(PDFName.of('ToUnicode'));
      if (!tuRef) return null;
      const tuStream = lookup(tuRef);
      let tuBytes;
      try { tuBytes = decodePDFRawStream(tuStream).decode(); } catch (e) { return null; }
      let text = '';
      for (let i = 0; i < tuBytes.length; i++) text += String.fromCharCode(tuBytes[i]);
      return parseToUnicodeCMap(text);
    }
    function getXObject(name) {
      if (!resources) return null;
      const xo = lookup(resources.get(PDFName.of('XObject')));
      if (!xo) return null;
      return lookup(xo.get(PDFName.of(name)));
    }

    for (const item of ops) {
      if (item.type === 'op') {
        if (item.value === 'Tf') {
          const nameOperand = stack[stack.length - 2];
          fontSize = stack[stack.length - 1] ? stack[stack.length - 1].value : 0;
          if (nameOperand && nameOperand.type === 'name') {
            fontDict = getFont(nameOperand.value);
            toUnicodeMap = getToUnicode(fontDict);
          }
        } else if (item.value === 'Tm') {
          const vals = stack.slice(-6).map(function (t) { return t.value; });
          if (vals.length === 6) tm = vals;
        } else if (item.value === 'Td' || item.value === 'TD') {
          const tx = stack[stack.length - 2] ? stack[stack.length - 2].value : 0;
          const ty = stack[stack.length - 1] ? stack[stack.length - 1].value : 0;
          tm = [tm[0], tm[1], tm[2], tm[3], tm[0] * tx + tm[2] * ty + tm[4], tm[1] * tx + tm[3] * ty + tm[5]];
        } else if (item.value === 'Tj') {
          const s = stack[stack.length - 1];
          if (s && s.type === 'string') textOut.push({ str: decodePdfStringBytes(s, toUnicodeMap), tm: tm.slice(), size: fontSize });
        } else if (item.value === 'TJ') {
          const arr = stack[stack.length - 1];
          if (arr && arr.type === 'array') {
            for (const el of arr.items) {
              if (el.type === 'string') textOut.push({ str: decodePdfStringBytes(el, toUnicodeMap), tm: tm.slice(), size: fontSize });
            }
          }
        } else if (item.value === 'Do') {
          const nameOperand = stack[stack.length - 1];
          if (nameOperand && nameOperand.type === 'name') {
            const xobj = getXObject(nameOperand.value);
            if (xobj && xobj.dict && xobj.dict.get(PDFName.of('Subtype')) === PDFName.of('Form')) {
              walkAppearanceStreamText(pdfLibCtx, xobj, textOut, depth + 1);
            }
          }
        }
        stack = [];
      } else {
        stack.push(item);
      }
    }
  }

  function extractAnnotationTextItems(pdfLibDoc, pageIndex) {
    const PDFName = PDFLib.PDFName, PDFRef = PDFLib.PDFRef;
    const ctx = pdfLibDoc.context;
    function lookup(ref) { return ref instanceof PDFRef ? ctx.lookup(ref) : ref; }
    const page = pdfLibDoc.getPage(pageIndex);
    const annotsRef = page.node.get(PDFName.of('Annots'));
    if (!annotsRef) return [];
    const annotsArray = lookup(annotsRef);
    if (!annotsArray || typeof annotsArray.size !== 'function') return [];
    const results = [];
    for (let i = 0; i < annotsArray.size(); i++) {
      try {
        const annotDict = lookup(annotsArray.get(i));
        const rectArr = lookup(annotDict.get(PDFName.of('Rect')));
        if (!rectArr) continue;
        const rect = rectArr.asArray().map(function (n) { return n.asNumber(); });
        const apRef = annotDict.get(PDFName.of('AP'));
        if (!apRef) continue;
        const ap = lookup(apRef);
        const nRef = ap.get(PDFName.of('N'));
        if (!nRef) continue;
        const nStream = lookup(nRef);
        if (!nStream || !nStream.dict) continue;
        const bboxArr = lookup(nStream.dict.get(PDFName.of('BBox')));
        const bbox = bboxArr ? bboxArr.asArray().map(function (n) { return n.asNumber(); }) : [0, 0, rect[2] - rect[0], rect[3] - rect[1]];
        const matrixArr = lookup(nStream.dict.get(PDFName.of('Matrix')));
        const matrix = matrixArr ? matrixArr.asArray().map(function (n) { return n.asNumber(); }) : null;
        const transform = computeApToPageTransform(bbox, matrix, rect);

        const fragments = [];
        walkAppearanceStreamText(ctx, nStream, fragments, 0);
        if (fragments.length === 0) continue;

        // Group fragments sharing a text-matrix Y (same line, split across a
        // TJ array or multiple Tj calls at the same Tm) and join with spaces.
        const lineTol = 0.5;
        const lines = [];
        fragments.forEach(function (f) {
          let line = lines.find(function (l) { return Math.abs(l.y - f.tm[5]) <= lineTol; });
          if (!line) { line = { y: f.tm[5], parts: [] }; lines.push(line); }
          line.parts.push({ x: f.tm[4], str: f.str, size: f.size });
        });
        lines.sort(function (a, b) { return b.y - a.y; });
        lines.forEach(function (line) {
          line.parts.sort(function (a, b) { return a.x - b.x; });
          const text = line.parts.map(function (p) { return p.str; }).join(' ').replace(/\s+/g, ' ').trim();
          if (!text) return;
          const maxSize = Math.max.apply(null, line.parts.map(function (p) { return p.size || 8; }));
          const leftX = line.parts[0].x;
          // Transform this line's local (x, y) and (x, y+size) into page space
          // to get both its position and an approximate page-space font size.
          const p0 = [transform[0] * leftX + transform[2] * line.y + transform[4], transform[1] * leftX + transform[3] * line.y + transform[5]];
          const p1 = [transform[0] * leftX + transform[2] * (line.y + maxSize) + transform[4], transform[1] * leftX + transform[3] * (line.y + maxSize) + transform[5]];
          const pageFontSize = Math.max(4, Math.abs(p1[1] - p0[1]));
          results.push({ text: text, xPt: p0[0], yPt: p0[1], fontSizePt: pageFontSize, rect: rect });
        });
      } catch (e) { /* skip a malformed annotation rather than fail the whole page */ }
    }
    return results;
  }

  // Arabic font URLs - same constants as Final_Working_v18.html. These were
  // missing from this engine, so fetch(AMIRI_FONT_URL) threw a
  // ReferenceError (caught silently) and every Arabic character fell back
  // to Helvetica, which pdf-lib cannot encode ("WinAnsi cannot encode").
  const AMIRI_FONT_URL = '/fonts/amiri/Amiri-Regular.ttf';
  const AMIRI_BOLD_FONT_URL = '/fonts/amiri/Amiri-Bold.ttf';
  const AMIRI_ITALIC_FONT_URL = '/fonts/amiri/Amiri-Italic.ttf';
  const AMIRI_BOLDITALIC_FONT_URL = '/fonts/amiri/Amiri-BoldItalic.ttf';

  async function buildBasePdf(arrayBuffer, opts) {
    opts = opts || {};
    const downloadBase = opts.downloadBase !== false;
    const baseFileName = opts.baseFileName || 'base.pdf';
    const fixMode = opts.fixMode || 'D';
    const boxMode = opts.boxMode || boxModeSelect.value || 'with';

    log.textContent += `Blue border fix mode: ${fixMode}\n`;
    log.textContent += `Output mode: ${boxMode === 'with' ? 'With Box' : 'Without Box'}\n`;

    const loadingTask = pdfjsLib.getDocument({ data: arrayBuffer.slice(0) });
    const pdf = await loadingTask.promise;
    const { PDFDocument, rgb, StandardFonts } = PDFLib;
    const pdfDoc = await PDFDocument.load(arrayBuffer);
    const pages = pdfDoc.getPages();

    pdfDoc.registerFontkit(fontkit);
    const helvFont = await pdfDoc.embedFont(StandardFonts.Helvetica);
    let amiriFont = helvFont;
    let helvBoldFont = helvFont;
    let amiriBoldFont = helvFont;
    let helvObliqueFont = helvFont;
    let helvBoldObliqueFont = helvFont;
    let amiriItalicFont = helvFont;
    let amiriBoldItalicFont = helvFont;
    try {
      const amiriBytes = await fetch(AMIRI_FONT_URL).then(function(r) { return r.arrayBuffer(); });
      amiriFont = await pdfDoc.embedFont(amiriBytes, { subset: false });
    } catch (fontErr) { console.warn('Amiri font fetch/embed failed:', fontErr); }
    try {
      helvBoldFont = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
    } catch (fontErr) { console.warn('Helvetica-Bold embed failed:', fontErr); }
    try {
      helvObliqueFont = await pdfDoc.embedFont(StandardFonts.HelveticaOblique);
    } catch (fontErr) { console.warn('Helvetica-Oblique embed failed:', fontErr); helvObliqueFont = helvFont; }
    try {
      helvBoldObliqueFont = await pdfDoc.embedFont(StandardFonts.HelveticaBoldOblique);
    } catch (fontErr) { console.warn('Helvetica-BoldOblique embed failed:', fontErr); helvBoldObliqueFont = helvBoldFont; }
    try {
      const amiriBoldBytes = await fetch(AMIRI_BOLD_FONT_URL).then(function(r) { return r.arrayBuffer(); });
      amiriBoldFont = await pdfDoc.embedFont(amiriBoldBytes, { subset: false });
    } catch (fontErr) { console.warn('Amiri-Bold fetch/embed failed:', fontErr); amiriBoldFont = amiriFont; }
    try {
      const amiriItalicBytes = await fetch(AMIRI_ITALIC_FONT_URL).then(function(r) { return r.arrayBuffer(); });
      amiriItalicFont = await pdfDoc.embedFont(amiriItalicBytes, { subset: false });
    } catch (fontErr) { console.warn('Amiri-Italic fetch/embed failed:', fontErr); amiriItalicFont = amiriFont; }
    try {
      const amiriBoldItalicBytes = await fetch(AMIRI_BOLDITALIC_FONT_URL).then(function(r) { return r.arrayBuffer(); });
      amiriBoldItalicFont = await pdfDoc.embedFont(amiriBoldItalicBytes, { subset: false });
    } catch (fontErr) { console.warn('Amiri-BoldItalic fetch/embed failed:', fontErr); amiriBoldItalicFont = amiriBoldFont; }
    function fontForChar(ch, bold, italic) {
      const isArabic = scriptOfChar(ch) === 'arabic';
      if (isArabic) {
        if (bold && italic) return amiriBoldItalicFont;
        if (bold) return amiriBoldFont;
        if (italic) return amiriItalicFont;
        return amiriFont;
      }
      if (bold && italic) return helvBoldObliqueFont;
      if (bold) return helvBoldFont;
      if (italic) return helvObliqueFont;
      return helvFont;
    }

    const scale = 1.5;
    const pageData = new Map();
    let totalBoxes = 0;

    // PASS 1: Red + table cell borders
    for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
      const page = await pdf.getPage(pageNum);
      const viewport = page.getViewport({ scale: scale });
      const targetPage = pages[pageNum - 1];
      const { width: pw, height: ph } = targetPage.getSize();
      const sx = pw / viewport.width, sy = ph / viewport.height;
      const ops = await page.getOperatorList();
      const pageH = viewport.height;
      const pc = _pageCache ? (_pageCache.get(pageNum) || _pageCache.set(pageNum, {}).get(pageNum)) : null;

      // Render the page once (at a higher, independent resolution) to sample
      // real pixel colors for text — see sampleTextColorFromPixels. The
      // operator-list approach guessed the wrong color whenever a font resource
      // was reused for different colors in a draw order that didn't match
      // reading order (seen on some tables). A higher render scale than the
      // 1.5x geometry scale matters here too: at 1.5x, thin table-number
      // strokes are mostly anti-aliased edge pixels with very few solid-color
      // pixels, so "most common color" voting could pick a blended shade
      // instead of the true color; rendering at 3x gives enough solid pixels
      // per glyph for that voting to be reliable.
      const colorSampleScale = 3;
      let pageImgData = null, pageImgWidth = 0, pageImgHeight = 0, colorSampleRatio = 1;
      if (pc && pc.img) {
        pageImgData = pc.img.data; pageImgWidth = pc.img.w; pageImgHeight = pc.img.h; colorSampleRatio = pc.img.ratio;
      } else try {
        const sampleViewport = page.getViewport({ scale: colorSampleScale });
        const renderCanvas = document.createElement('canvas');
        renderCanvas.width = Math.ceil(sampleViewport.width);
        renderCanvas.height = Math.ceil(sampleViewport.height);
        const renderCtx = renderCanvas.getContext('2d');
        await page.render({ canvasContext: renderCtx, viewport: sampleViewport }).promise;
        pageImgWidth = renderCanvas.width;
        pageImgHeight = renderCanvas.height;
        pageImgData = renderCtx.getImageData(0, 0, pageImgWidth, pageImgHeight).data;
        colorSampleRatio = colorSampleScale / scale;
        if (pc && pdf.numPages <= PAGE_CACHE_IMAGE_MAX_PAGES) pc.img = { data: pageImgData, w: pageImgWidth, h: pageImgHeight, ratio: colorSampleRatio };
      } catch (renderErr) {
        console.warn('Page render for color sampling failed, falling back to black text:', renderErr);
        pageImgData = null;
      }

      let pagePicture = false;   // the page is only a picture with a text layer from OCR
      let rectsRaw = extractFillRectsSimple(ops, pageH / scale, scale).filter(function(r) { return !isNearWhite(r.color); });
      const thinRules = lastThinRules.filter(function (r) { return !isNearWhite(r.color); });
      // ===== PATCH (standalone, not in project): rectangles from the picture of an image-only page =====
      if (rectsRaw.length === 0 && pageImgData && pageIsImageOnly(ops, viewport.width / scale, pageH / scale)) {
        pagePicture = true;
        let earlyText = pc && pc.early ? cacheClone(pc.early) : null;
        if (!earlyText) { earlyText = await extractTextItemsSimple(page, scale, pageH, ops, pageImgData, pageImgWidth, pageImgHeight, colorSampleRatio); if (pc) pc.early = cacheClone(earlyText); }
        rectsRaw = rasterRectsForPage(pageImgData, pageImgWidth, pageImgHeight, colorSampleRatio, earlyText).filter(function(r) { return !isNearWhite(r.color); });
        // a rectangle with no text inside is not made at all
        const rasterLines = rasterLinesForPage(pageImgData, pageImgWidth, pageImgHeight, colorSampleRatio, earlyText);
        // A vertical rule found in the picture that stands inside a filled cell (a separator between two cells of one band)
        // cuts that fill into two cells there, when no word crosses the rule.
        (function () {
          const verticals = rasterLines.filter(function (ln) { return ln.h > ln.w; });
          if (!verticals.length) return;
          const result = [];
          rectsRaw.forEach(function (r) {
            if (Math.min(r.w, r.h) <= 5) { result.push(r); return; }
            const xs = [];
            verticals.forEach(function (v) {
              if (v.x <= r.x + 8 || v.x >= r.x + r.w - 8) return;
              if (v.yTop < r.yTop - 6 || v.yTop + v.h > r.yTop + r.h + 6 || v.h < 0.25 * r.h) return;
              if (earlyText.some(function (it) { return it.width > 0 && v.x > it.x + 2 && v.x < it.x + it.width - 2 && v.yTop < it.yTop + it.fontSize && v.yTop + v.h > it.yTop; })) return;
              if (!xs.some(function (q) { return Math.abs(q - v.x) <= 3; })) xs.push(v.x);
            });
            xs.sort(function (p, q) { return p - q; });
            if (!xs.length) { result.push(r); return; }
            let from = r.x;
            xs.concat([r.x + r.w]).forEach(function (to) {
              if (to - from >= 12) result.push({ x: from, yTop: r.yTop, w: to - from, h: r.h, color: r.color });
              from = to;
            });
          });
          rectsRaw = result;
        })();
        // Cells of one table share their column edges. A filled cell found in the picture that spans an edge which other cells
        // of the page start or end at (when a faint gap between two cells was lost) is split there, but only where no word
        // crosses that edge and text stands on both sides of it.
        (function () {
          const solid = rectsRaw.filter(function (r) { return Math.min(r.w, r.h) > 5; });
          const edges = [];
          solid.forEach(function (r) { edges.push({ x: r.x, r: r }); edges.push({ x: r.x + r.w, r: r }); });
          const result = [];
          rectsRaw.forEach(function (r) {
            if (Math.min(r.w, r.h) <= 5) { result.push(r); return; }
            const cand = [];
            edges.forEach(function (e) {
              if (e.r === r || e.x <= r.x + 12 || e.x >= r.x + r.w - 12) return;
              const c1 = [0, 2, 4].map(function (k) { return parseInt(r.color.substr(k, 2), 16); }), c2 = [0, 2, 4].map(function (k) { return parseInt(e.r.color.substr(k, 2), 16); });
              const vGap = Math.max(r.yTop, e.r.yTop) - Math.min(r.yTop + r.h, e.r.yTop + e.r.h);
              if (vGap > 90) return;   // a cell of the same table is not far away
              if (Math.abs(c1[0] - c2[0]) > 8 || Math.abs(c1[1] - c2[1]) > 8 || Math.abs(c1[2] - c2[2]) > 8) return;   // cells of the same table share one fill
              const sup = cand.find(function (c) { return Math.abs(c.x - e.x) <= 2.5; });
              if (sup) { if (sup.rs.indexOf(e.r) < 0) sup.rs.push(e.r); } else cand.push({ x: e.x, rs: [e.r] });
            });
            const cuts = cand.filter(function (c) {
              if (c.rs.length < 2) return false;
              const inside = earlyText.filter(function (it) { const cy = it.yTop + it.fontSize / 2; return cy >= r.yTop && cy <= r.yTop + r.h; });
              if (inside.some(function (it) { return c.x > it.x + 2 && c.x < it.x + it.width - 2; })) return false;
              const leftSide = inside.filter(function (it) { return it.x + it.width / 2 < c.x; }), rightSide = inside.filter(function (it) { return it.x + it.width / 2 > c.x; });
              if (!leftSide.length || !rightSide.length) return false;
              // the space between the two cells' text must be a column gutter, wider than the space between two words
              const gutter = Math.min.apply(null, rightSide.map(function (it) { return it.x; })) - Math.max.apply(null, leftSide.map(function (it) { return it.x + it.width; }));
              const fsMax = Math.max.apply(null, inside.map(function (it) { return it.fontSize; }));
              return gutter >= 1.2 * fsMax;
            }).map(function (c) { return c.x; }).sort(function (a, b) { return a - b; });
            if (!cuts.length) { result.push(r); return; }
            let from = r.x;
            cuts.concat([r.x + r.w]).forEach(function (to) {
              if (to - from >= 12) result.push({ x: from, yTop: r.yTop, w: to - from, h: r.h, color: r.color });
              from = to;
            });
          });
          rectsRaw = result;
        })();
        const beforeN = rectsRaw.length;
        rectsRaw = rectsRaw.filter(function(r) {
          return earlyText.some(function(it) {
            const cx = it.x + it.width / 2, cy = it.yTop + it.fontSize / 2;
            return cx >= r.x - 1 && cx <= r.x + r.w + 1 && cy >= r.yTop - 1 && cy <= r.yTop + r.h + 1;
          });
        });
        // a shape found in a picture whose side runs through the middle of a word is not a frame: a frame edge never cuts a word
        const beforeCut = rectsRaw.length;
        rectsRaw = rectsRaw.filter(function (r) {
          return !earlyText.some(function (it) {
            if (!(it.width > 0)) return false;
            const vOv = Math.min(r.yTop + r.h, it.yTop + it.fontSize) - Math.max(r.yTop, it.yTop);
            if (vOv < 0.5 * it.fontSize) return false;
            // an OCR box is a little wider than its word: only an edge well inside the word is a cut
            const m = Math.max(0.2 * it.width, 2.5), lo = it.x + m, hi = it.x + it.width - m;
            return (r.x > lo && r.x < hi) || (r.x + r.w > lo && r.x + r.w < hi);
          });
        });
        // table rules found in the picture (they hold no text by nature): only a rule whose end runs through a word is dropped
        rasterLines.forEach(function (ln) {
          // a "rule" that mostly runs through written words is part of the letters, not a border
          let inText = 0;
          earlyText.forEach(function (it) {
            if (!(it.width > 0)) return;
            const t0 = it.yTop + 0.1 * it.fontSize, t1 = it.yTop + 0.9 * it.fontSize;
            if (ln.w >= ln.h) {
              if (ln.yTop >= t0 && ln.yTop <= t1) inText += Math.max(0, Math.min(ln.x + ln.w, it.x + it.width) - Math.max(ln.x, it.x));
            } else if (ln.x >= it.x && ln.x <= it.x + it.width) {
              inText += Math.max(0, Math.min(ln.yTop + ln.h, t1) - Math.max(ln.yTop, t0));
            }
          });
          if (inText > 0.25 * Math.max(ln.w, ln.h)) return;
          const cutsWord = earlyText.some(function (it) {
            if (!(it.width > 0)) return false;
            const vOv = Math.min(ln.yTop + ln.h, it.yTop + it.fontSize) - Math.max(ln.yTop, it.yTop);
            if (vOv < 0.5 * it.fontSize) return false;
            const lo = it.x + 0.08 * it.width, hi = it.x + 0.92 * it.width;
            return (ln.x > lo && ln.x < hi) || (ln.x + ln.w > lo && ln.x + ln.w < hi);
          });
          if (!cutsWord) rectsRaw.push(ln);
        });
        // The edge of a filled band is the border of the row next to it when a vertical rule of that row starts or ends there
        // (a digital page draws this border as a line of its own, in a picture it is only the colour change).
        (function () {
          const vs = rasterLines.filter(function (ln) { return ln.h > ln.w; });
          rectsRaw.filter(function (r) { return Math.min(r.w, r.h) > 5; }).forEach(function (r) {
            [r.yTop, r.yTop + r.h].forEach(function (y, k) {
              const touching = vs.some(function (v) {
                const end = k === 0 ? v.yTop + v.h : v.yTop;
                return Math.abs(end - y) <= 5 && v.x >= r.x - 3 && v.x <= r.x + r.w + 3;
              });
              if (touching) rectsRaw.push({ x: r.x, yTop: y, w: r.w, h: 1, color: r.color });
            });
          });
        })();
        log('Page ' + pageNum + ': ' + (beforeCut - rectsRaw.length) + ' shape(s) cutting through a word dropped.');
        log('Page ' + pageNum + ': ' + (beforeN - rectsRaw.length) + ' empty rectangle(s) (no text inside) dropped.');
        log('Page ' + pageNum + ': image-only page - ' + rectsRaw.length + ' rectangle/line shape(s) found from the picture.');
      }
      const seenRectKeys = new Set();
      const rectsPre = rectsRaw.filter(function(r) {
        if (!Number.isFinite(r.x) || !Number.isFinite(r.yTop) || !Number.isFinite(r.w) || !Number.isFinite(r.h)) return false;
        if (r.w <= 0 || r.h <= 0) return false;
        const key = r.x.toFixed(2) + '_' + r.yTop.toFixed(2) + '_' + r.w.toFixed(2) + '_' + r.h.toFixed(2) + '_' + r.color;
        if (seenRectKeys.has(key)) return false;
        seenRectKeys.add(key);
        return true;
      });

      let textItems = pc && pc.items ? cacheClone(pc.items) : null;
      if (!textItems) { textItems = await extractTextItemsSimple(page, scale, pageH, ops, pageImgData, pageImgWidth, pageImgHeight, colorSampleRatio); if (pc) pc.items = cacheClone(textItems); }
      if (pagePicture) textItems.forEach(function (it) { it.pic = true; });
      if (pagePicture && pageImgData) markPictureStyles(textItems, pageImgData, pageImgWidth, pageImgHeight, colorSampleRatio);
      if (pagePicture && pageImgData) dropStampItems(textItems);
      if (pagePicture && pageImgData) dropNoteItems(textItems, pageImgData, pageImgWidth, pageImgHeight, colorSampleRatio, pageNum);
      if (pagePicture && pageImgData) markLeaderGaps(textItems, pageImgData, pageImgWidth, pageImgHeight, colorSampleRatio);
      const leadObjs = (pagePicture && pageImgData) ? findLeadingObjects(textItems, pageImgData, pageImgWidth, pageImgHeight, colorSampleRatio) : [];
      // A small shape that sits inside one wide piece of text (a few letters' worth of a larger word, found in a picture) is not a frame around
      // text: it would cut the word's line apart.
      const rects = rectsPre.filter(function (r) {
        if (r.w < 5 || r.h < 5) return true;
        // a shape LOWER than the text line it lies in (and not much wider than a few letters) cannot be a frame around text: it is a blot of the
        // picture between / under the words of the line, and it would cut that line into separate boxes
        if (textItems.some(function (it) {
          if (!(it.width > 0) || !(it.fontSize > 0)) return false;
          return r.h < 0.8 * it.fontSize && r.w <= 3 * it.fontSize && r.yTop >= it.yTop - 0.3 * it.fontSize && r.yTop + r.h <= it.yTop + 1.3 * it.fontSize
            && r.x < it.x + it.width + 1 && r.x + r.w > it.x - 1;
        })) return false;
        return !textItems.some(function (it) {
          if (!(it.width > 0) || !(r.w < 0.35 * it.width)) return false;
          return r.x >= it.x - 1 && r.x + r.w <= it.x + it.width + 1 && r.yTop >= it.yTop - 0.3 * it.fontSize && r.yTop + r.h <= it.yTop + 1.6 * it.fontSize;
        });
      });
      (function detectUnderlines(items, allRects) {
        const thinRects = allRects.filter(function (r) { return r.h <= 3 && r.w >= 2; });
        if (thinRects.length === 0) return;
        items.forEach(function (it) {
          const itemBottom = it.yTop + it.fontSize;
          const tolY = Math.max(2, it.fontSize * 0.3);
          const found = thinRects.some(function (r) {
            const withinY = Math.abs(r.yTop - itemBottom) <= tolY;
            const overlapsX = !(r.x + r.w < it.x + it.width * 0.2 || r.x > it.x + it.width * 0.8);
            return withinY && overlapsX;
          });
          if (found) it.underline = true;
        });
      })(textItems, rectsRaw);
      const lines = groupItemsIntoLines(textItems);

      // Page margins are measured from where MOST text lines of this page
      // start and end (the most common left edge and the most common right
      // edge, among the wider lines), not from the outermost line/box.
      // One page-edge rectangle, a page number or a stray line used to push
      // the margin to 0 / full page width.
      const marginOf = function (values) {
        const bin = 6, counts = {};
        let best = null, bestN = 0;
        values.forEach(function (v) {
          const k = Math.round(v / bin);
          counts[k] = (counts[k] || 0) + 1;
        });
        Object.keys(counts).forEach(function (k) {
          if (counts[k] > bestN) { bestN = counts[k]; best = Number(k); }
        });
        if (best === null) return null;
        const near = values.filter(function (v) { return Math.round(v / bin) === best; });
        return near.reduce(function (a, b) { return a + b; }, 0) / near.length;
      };
      let contentLeft = 0, contentRight = viewport.width;
      if (lines.length > 0) {
        const wide = lines.filter(function (l) { return (l.right - l.left) >= viewport.width * 0.3; });
        const basis = wide.length >= 3 ? wide : lines;
        const mLeft = marginOf(basis.map(function (l) { return l.left; }));
        const mRight = marginOf(basis.map(function (l) { return l.right; }));
        if (mLeft !== null && mRight !== null && mRight > mLeft) { contentLeft = mLeft; contentRight = mRight; }
      }

      const n = rects.length;
      const parent = new Array(n);
      for (let k = 0; k < n; k++) parent[k] = k;
      for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) if (boxesTouch(rects[a], rects[b], 3)) unionRoots(parent, a, b);
      const groupBoundsList = computeGroupBounds(rects, parent);

      const pageRegions = [];

      // ===== PASS 1a: RED boxes + thin lines =====
      rects.forEach(function(r) {
        const isThinLine = (r.h < 5 || r.w < 5);
      
        if (isThinLine) {
          if (boxMode === 'with') {
            targetPage.drawRectangle({
              x: r.x * sx, y: ph - (r.yTop + r.h) * sy, width: r.w * sx, height: r.h * sy,
              borderColor: rgb(0.8, 0, 0), borderWidth: 0.6
            });
          }
          totalBoxes++;
          return;
        }
      
        totalBoxes++;
        pageRegions.push({
          region_id: makePositionId('P' + pageNum + '_RED', r.x, r.yTop, r.w, r.h),
          region_type: 'red',
          region_box: { left: r.x, top: r.yTop, w: r.w, h: r.h },
          blue_boxes: []
        });
      });

      // ===== PASS 1b: TABLE CELLS =====
      const tableCells = detectTableCells(rects, textItems, pagePicture);
      tableCells.forEach(function(cell) {
        totalBoxes++;
        pageRegions.push({
          region_id: makePositionId('P' + pageNum + '_CELL', cell.left, cell.top, cell.w, cell.h),
          region_type: 'red',
          region_box: { left: cell.left, top: cell.top, w: cell.w, h: cell.h },
          blue_boxes: [],
          _isTableCell: true
        });
      });

      // ===== PASS 2: GREEN boxes =====
      const blocksForBase = buildBlocks(lines, rects);
      if (typeof window !== 'undefined') window.__rowFrames = null;
      {
        (function () {
          const Ls = [], Rs = [];
          blocksForBase.forEach(function (block) {
            const its = []; block.forEach(function (l) { its.push.apply(its, l.items); });
            if (its.length < 2) return;
            const rt = Math.min.apply(null, block.map(function (l) { return l.yTop; }));
            const rb = Math.max.apply(null, block.map(function (l) { return l.yTop + l.maxFontSize * 1.2; }));
            const mf = Math.max.apply(null, block.map(function (l) { return l.maxFontSize; }));
            const fg = groupBoundsList.filter(function (g) { const th = (g.bottom - g.top) < 5 || (g.right - g.left) < 5; return !(g.left <= 2 && g.right >= viewport.width - 2) && !th; });
            const c = findContainingBounds(rt, rb - rt, fg, Math.max(15, mf * 2));
            if (c) { Ls.push(c.left); Rs.push(c.right); }
          });
          const mode = function (v) { const cnt = {}; v.forEach(function (x) { const k = Math.round(x / 6); (cnt[k] = cnt[k] || []).push(x); }); let best = null; Object.keys(cnt).forEach(function (k) { if (!best || cnt[k].length > best.length) best = cnt[k]; }); return (best && best.length >= 2) ? best.reduce(function (a, b) { return a + b; }, 0) / best.length : null; };
          window.__rowFrames = { L: mode(Ls), R: mode(Rs) };
        })();
      }
      blocksForBase.forEach(function(block) {
        const allItems = [];
        block.forEach(function(l) { allItems.push.apply(allItems, l.items); });
        // a block of one single item is kept when it holds a letter (an isolated footer / header line); a lone number or symbol is not text
        if (allItems.length < 2 && !(allItems.length === 1 && /\p{L}/u.test(allItems[0].str || ''))) return;
        allItems.sort(function(a, b) { return a.x - b.x; });

        let splitIdx = (block.length > 10) ? [] : findGapSplits(allItems);
        const rowTop = Math.min.apply(null, block.map(function(l) { return l.yTop; }));
        const rowBottom = Math.max.apply(null, block.map(function(l) { return l.yTop + l.maxFontSize * 1.2; }));
        const rowH = rowBottom - rowTop;
        splitIdx = keepBorderSeparatedSplits(splitIdx, allItems, rects, rowTop, rowBottom);
        const blockMaxFont = Math.max.apply(null, block.map(function(l) { return l.maxFontSize; }));
        const containerTol = Math.max(15, blockMaxFont * 2);
        // a thin line (an underline, a rule) narrower than the text itself is not a frame around it: it must not set the row's width
        const _extL = (contentLeft > 0) ? (function () { const keep = allItems.filter(function (it) { return !(it.x + it.width < contentLeft && String(it.str || '').trim().length <= 3); }); return keep.length ? keep : allItems; })() : allItems;
        const textL = Math.min.apply(null, _extL.map(function (it) { return it.x; }));
        const _extItems = (allItems.every(function (it) { return it.pic; }) && contentRight > contentLeft)
          ? (function () { const keep = allItems.filter(function (it) { return it.x < contentRight; }); return keep.length ? keep : allItems; })() : allItems;
        const textR = Math.max.apply(null, _extItems.map(function (it) { return it.x + it.width; }));
        const frameGroups = groupBoundsList.filter(function (g) {
          const isThin = (g.bottom - g.top) < 5 || (g.right - g.left) < 5;
          // a shape that spans the whole page edge to edge (background, page border) is the page itself, not a frame around this row
          const isPageSized = g.left <= 2 && g.right >= viewport.width - 2;
          return !isPageSized && (!isThin || (g.right - g.left) >= (textR - textL));
        });
        let container = findContainingBounds(rowTop, rowH, frameGroups, containerTol);
        if (container && window.__rowFrames) {
          const m = window.__rowFrames;
          if (m.L != null && container.left < m.L - 6) container = { left: m.L, right: container.right };
          if (m.R != null && container.right > m.R + 6) container = { left: container.left, right: m.R };
        }
        // no frame around the row: use the page's measured margins, widened
        // only if this row's own text sticks out of them
        // a frame beside/above/below the row gives the row its width, but the row's OWN text is never cut off by it (text that sticks out
        // of the frame - a paragraph that is wider than the table under it - widens the row)
        let rowLeft = container ? Math.min(container.left, textL) : Math.min(contentLeft, textL);
        let rowRight = container ? Math.max(container.right, textR) : Math.max(contentRight, textR);
        // a row that sticks out of its frame / the page margin by less than a letter or so (a diacritic, the last letter of a
        // justified line) takes the frame's / margin's edge, so the rows of one page keep one left and one right edge
        if (!allItems.some(function (it) { return it.pic; })) {
          const snap = 0.9 * blockMaxFont, eL = container ? container.left : contentLeft, eR = container ? container.right : contentRight;
          if (textR > eR && textR - eR <= snap && !(container === null && !(contentRight < viewport.width)) && !(allItems.some(function (it) { return it.x + it.width > eR + 0.5 && it.width > 1.6 * blockMaxFont; }))) rowRight = eR;
          if (container && textL < eL && eL - textL <= snap && !(allItems.some(function (it) { return it.x < eL - 0.5 && it.width > 1.6 * blockMaxFont; }))) rowLeft = eL;
        }

        if (splitIdx.length === 0) {
          totalBoxes++;
          pageRegions.push({
            region_id: makePositionId('P' + pageNum + '_REG', rowLeft, rowTop, rowRight - rowLeft, rowH),
            region_type: 'green',
            region_box: { left: rowLeft, top: rowTop, w: rowRight - rowLeft, h: rowH },
            blue_boxes: []
          });
          return;
        }

        const segments = buildRowSegments({ items: allItems }, splitIdx);
        for (let s = 0; s < segments.length; s++) {
          const left = (s === 0) ? rowLeft : (segments[s-1].right + segments[s].left) / 2;
          const right = (s === segments.length - 1) ? rowRight : (segments[s].right + segments[s+1].left) / 2;
          const segItems = allItems.filter(function(it) { return it.x + it.width/2 >= left && it.x + it.width/2 <= right; });
          if (segItems.length === 0) continue;
          totalBoxes++;
          pageRegions.push({
            region_id: makePositionId('P' + pageNum + '_REG', left, rowTop, right - left, rowH),
            region_type: 'green',
            region_box: { left: left, top: rowTop, w: right - left, h: rowH },
            blue_boxes: []
          });
        }
      });

      // Text-bearing annotations (digital-signature blocks, FreeText notes,
      // filled form fields, etc.) live outside the page's own content stream,
      // so the normal text-extraction passes above never see them. Capture
      // each one as its own small region using its own rect, so its text
      // flows into translation like anything else on the page.
      try {
        const annotationLines = extractAnnotationTextItems(pdfDoc, pageNum - 1);
        annotationLines.forEach(function (item) {
          const annText = (item.text || '').trim();
          if (!annText) return;
          const rx0 = Math.min(item.rect[0], item.rect[2]) * scale;
          const rx1 = Math.max(item.rect[0], item.rect[2]) * scale;
          // The line starts where its text actually starts inside the
          // annotation (e.g. to the right of a signature pen image), not at
          // the annotation's left edge.
          const textX = Number.isFinite(item.xPt) ? item.xPt * scale : rx0;
          const annLeft = Math.min(Math.max(rx0, textX), rx1 - 1), annRight = rx1;
          if (!(annRight > annLeft)) return;
          const annFontSizeRaw = (item.fontSizePt || 8) * scale;
          const annHeight = Math.max(1, annFontSizeRaw * 1.3);
          const annYPagePt = item.yPt * scale;
          const annYTop = pageH - annYPagePt - annFontSizeRaw;
          if (!Number.isFinite(annYTop)) return;
          const annDirection = classifyDirection(annText);
          const regionId = makePositionId('P' + pageNum + '_ANNOT', annLeft, annYTop, annRight - annLeft, annHeight);
          pageRegions.push({
            region_id: regionId,
            region_type: 'annotation',
            region_box: { left: annLeft, top: annYTop, w: annRight - annLeft, h: annHeight },
            blue_boxes: [{
              id: regionId + '_BLUE_0',
              yTop: annYTop, height: annHeight, left: annLeft, right: annRight,
              naturalLeft: annLeft, naturalRight: annRight,
              text: annText, markupText: annText, fontSize: Math.max(6, annFontSizeRaw), direction: annDirection,
              color: '000000', bold: false, italic: false, underline: false
            }]
          });
        });
      } catch (annotErr) { console.warn('Annotation capture failed for page', pageNum, annotErr); }

      // Text at any other angle (vertical, upside-down, diagonal): one region per line, see extractRotatedLineRegions
      try {
        let rotRegions = pc && pc.rot ? cacheClone(pc.rot) : null;
        if (!rotRegions) { rotRegions = await extractRotatedLineRegions(page, pageNum, scale, pageH, sx, sy, ph, pageImgData, pageImgWidth, pageImgHeight, colorSampleRatio); if (pc) pc.rot = cacheClone(rotRegions); }
        rotRegions.forEach(function (r) { totalBoxes++; pageRegions.push(r); });
      } catch (rotErr) { console.warn('Rotated text capture failed for page', pageNum, rotErr); }

      // Safety net: a text line that no region owns (e.g. the last row of a table whose bottom border is missing, so the
      // frame runs into the page footer) would stay untranslated. Such lines become ordinary free-text rows.
      try {
        const ownedItems = new Set();
        pageRegions.forEach(function (r) {
          if (!r.region_box || r.region_type === 'rotated' || r.region_type === 'annotation') return;
          computeOwnedTextItems(textItems, r.region_box, fixMode).forEach(function (it) { ownedItems.add(it); });
        });
        const orphanItems = textItems.filter(function (it) { return !ownedItems.has(it) && /\p{L}/u.test(String(it.str || '')) && !it.rotated; });
        if (orphanItems.length) {
          const orphanLines = groupItemsIntoLines(orphanItems);
          let orphanRows = 0;
          buildBlocks(orphanLines, []).forEach(function (block) {
            const its = [];
            block.forEach(function (l) { its.push.apply(its, l.items); });
            if (!its.length) return;
            const oTop = Math.min.apply(null, block.map(function (l) { return l.yTop; }));
            const oBottom = Math.max.apply(null, block.map(function (l) { return l.yTop + l.maxFontSize * 1.2; }));
            const oL = Math.min(contentLeft, Math.min.apply(null, its.map(function (it) { return it.x; })));
            const oR = Math.max(contentRight, Math.max.apply(null, its.map(function (it) { return it.x + it.width; })));
            totalBoxes++; orphanRows++;
            pageRegions.push({
              region_id: makePositionId('P' + pageNum + '_REG', oL, oTop, oR - oL, oBottom - oTop),
              region_type: 'green',
              region_box: { left: oL, top: oTop, w: oR - oL, h: oBottom - oTop },
              blue_boxes: []
            });
          });
          if (orphanRows) log.textContent += '\nPage ' + pageNum + ': ' + orphanRows + ' text row(s) outside every region were added.';
        }
      } catch (orphanErr) { console.warn('Uncovered-text pass failed for page', pageNum, orphanErr); }

      let strokedRules = [];
      try { strokedRules = extractStrokedVerticalLines(ops, pageH / scale, scale); } catch (ruleErr) { strokedRules = []; }
      pageData.set(pageNum, { targetPage, sx, sy, ph, rects, textItems, pageRegions, strokedRules, thinRules, leadObjs });
      emitProgress('scan', pageNum, pdf.numPages);
    }

    // PASS 3: Blue boxes
    log.textContent += `\nPass 3: Adding blue boxes to all regions...\n`;
    let totalBlueBoxes = 0;
    for (const [pageNum, pd] of pageData) {
      // ===== MERGE: one-line regions stacked on each other are the lines of one paragraph =====
      // Regions (red or green) that hold a single line of text each, have the same left edge and width, touch each other
      // from top to bottom and are not cut apart by a paragraph end (a short line, a bullet / number at the start of the next
      // line) become one region, so the paragraph is one text box.
      (function mergeStackedLineRegions() {
        const rtlRe = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;
        const markerRe = /^(?:[\u2022\u25CF\u25AA\u00B7*\-\u2013]|\(?\d{1,3}[.)]|\(?[a-zA-Z][.)])$/;
        const info = [];
        pd.pageRegions.forEach(function (r) {
          if ((r.region_type !== 'red' && r.region_type !== 'green') || !r.region_box || (r.blue_boxes && r.blue_boxes.length)) return;
          // the items whose own middle is inside the region (a neighbouring line that only overlaps a few units does not count)
          const items = computeOwnedTextItems(pd.textItems, r.region_box, fixMode).filter(function (it) {
            const mid = it.yTop + (it.fontSize || 10) * 0.5;
            return mid >= r.region_box.top && mid <= r.region_box.top + r.region_box.h;
          });
          if (!items.length) return;
          const ls = groupItemsIntoLines(items);
          if (ls.length !== 1) return;
          if (items.some(function (it) { return rtlRe.test(String(it.str || '')); })) return;
          const xs = items.slice().sort(function (p, q) { return p.x - q.x; });
          const fs = ls[0].maxFontSize || 10;
          info.push({
            r: r, box: r.region_box, fs: fs,
            textL: xs[0].x, textR: Math.max.apply(null, items.map(function (it) { return it.x + it.width; })),
            words: items.map(function (it) { return String(it.str || ''); }).join(' ').split(/\s+/).filter(Boolean).length,
            startsMarker: xs.length > 1 && markerRe.test(String(xs[0].str || '').trim())
          });
        });
        info.sort(function (p, q) { return p.box.top - q.box.top; });
        const used = new Set(), gone = new Set();
        info.forEach(function (first) {
          if (used.has(first)) return;
          const run = [first]; used.add(first);
          for (;;) {
            const cur = run[run.length - 1];
            const bottom = cur.box.top + cur.box.h;
            let next = null;
            info.forEach(function (c) {
              if (used.has(c) || c === cur) return;
              const gap = c.box.top - bottom;
              if (gap < -3 || gap > 3) return;
              // the last line of a paragraph may sit in a narrower shape (same left edge, not wider)
              if (Math.abs(c.box.left - cur.box.left) > 2 || c.box.w > cur.box.w + 2 || c.box.w < 0.5 * cur.box.w) return;
              if (Math.max(c.fs, cur.fs) / Math.min(c.fs, cur.fs) > 1.15) return;
              if (c.startsMarker) return;                                            // a new list item
              if (cur.textR < cur.box.left + cur.box.w - 1.5 * cur.fs) return;     // the line above stops short: the paragraph ended
              if (cur.words < 3) return;                                            // a cell with one or two words is not a wrapped line
              if (Math.abs(c.textL - cur.textL) > 1.5 * cur.fs && !(cur.startsMarker)) return;
              if (!next || c.box.top < next.box.top) next = c;
            });
            if (!next) break;
            run.push(next); used.add(next);
          }
          if (run.length < 2) return;
          const top = Math.min.apply(null, run.map(function (c) { return c.box.top; }));
          const bot = Math.max.apply(null, run.map(function (c) { return c.box.top + c.box.h; }));
          first.r.region_box = { left: first.box.left, top: top, w: first.box.w, h: bot - top };
          first.r.region_id = makePositionId('P' + pageNum + (first.r.region_type === 'red' ? '_RED' : '_REG'), first.box.left, top, first.box.w, bot - top);
          run.slice(1).forEach(function (c) { gone.add(c.r); });
          totalBoxes -= run.length - 1;
        });
        if (gone.size) pd.pageRegions = pd.pageRegions.filter(function (r) { return !gone.has(r); });
      })();

      const redRegions = pd.pageRegions
        .filter(function(r) { return r.region_type === 'red'; })
        // regions that start at (nearly) the same height: the bigger one first, so a cell is not split by a smaller shape inside it
        // whose top happens to be a hair higher
        .sort(function(a, b) {
          const ta = Math.round(a.region_box.top), tb = Math.round(b.region_box.top);
          if (ta !== tb) return a.region_box.top - b.region_box.top;
          const aa = a.region_box.w * a.region_box.h, ab = b.region_box.w * b.region_box.h;
          if (ab > 1.5 * aa) return 1;                  // b is clearly the bigger one: b first
          if (aa > 1.5 * ab) return -1;
          return a.region_box.top - b.region_box.top;   // about the same size: keep the order by top
        });
      const greenRegions = pd.pageRegions.filter(function(r) { return r.region_type === 'green'; });
      const consumedItems = new Set();

      redRegions.forEach(function(region) {
        addBlueBoxesToRegion(pd.targetPage, region, pd.textItems, pd.sx, pd.sy, pd.ph, rgb, fixMode, consumedItems, boxMode);
      });
      greenRegions.forEach(function(region) {
        addBlueBoxesToRegion(pd.targetPage, region, pd.textItems, pd.sx, pd.sy, pd.ph, rgb, fixMode, consumedItems, boxMode);
      });

      // ===== SPLIT: a green region holding several stacked paragraphs becomes one region per row =====
      // Boxes whose vertical extents overlap (the same row) stay together; a box that starts below the
      // previous row's bottom starts a new region (same left/right as the original region).
      (function splitGreenRegionsIntoRows() {
        const out = [];
        pd.pageRegions.forEach(function (region) {
          if (region.region_type !== 'green' || region.blue_boxes.length < 2) { out.push(region); return; }
          const sortedBoxes = region.blue_boxes.slice().sort(function (a, b) { return a.yTop - b.yTop; });
          const clusters = [];
          sortedBoxes.forEach(function (b) {
            const last = clusters[clusters.length - 1];
            if (last && b.yTop < last.bottom - 0.3 * b.height) {
              last.boxes.push(b);
              last.bottom = Math.max(last.bottom, b.yTop + b.height);
            } else {
              clusters.push({ boxes: [b], top: b.yTop, bottom: b.yTop + b.height });
            }
          });
          if (clusters.length < 2) { out.push(region); return; }
          const rb = region.region_box;
          // one block of the whole page can be wider than its rows (a header line that sticks out to the left makes the block start there):
          // every row takes the left edge the rows of the block share (the most common start), or its own start when that is further left
          const clusterLeft = function (c) { return Math.min.apply(null, c.boxes.map(function (b) { return b.naturalLeft != null ? b.naturalLeft : b.left; })); };
          const sharedLeft = clusters.length >= 3 ? (function () {
            const cnt = {}; clusters.forEach(function (c) { const k = Math.round(clusterLeft(c) / 6); (cnt[k] = cnt[k] || []).push(clusterLeft(c)); });
            let best = null, bn = 0; Object.keys(cnt).forEach(function (k) { if (cnt[k].length > bn) { bn = cnt[k].length; best = cnt[k].reduce(function (x, y) { return x + y; }, 0) / cnt[k].length; } });
            return (bn >= 3 && best - rb.left > Math.max(6, 0.02 * rb.w)) ? best : null;   // only when the block really starts further left than its rows do
          })() : null;
          clusters.forEach(function (c, ci) {
            let rbLeft = (sharedLeft != null && !c.boxes.some(function (b) { return b.direction === 'rtl'; })) ? Math.max(rb.left, Math.min(sharedLeft, clusterLeft(c))) : rb.left;
            // a drawn object (tick box) stands in front of the row's first line: the row's box starts after the object, not at it
            // (the lines below it may start under the object: their original text is covered line by line, the translation is set in the box)
            if (pd.leadObjs && pd.leadObjs.length && !c.boxes.some(function (b) { return b.direction === 'rtl'; })) {
              pd.leadObjs.forEach(function (o) {
                if (o.yTop >= c.top - 2 && o.yTop <= c.bottom && o.right > rbLeft && o.right < o.left) { rbLeft = Math.min(o.left, Math.max(rbLeft, o.right + 0.15 * o.fs)); c.boxes.forEach(function (b) { b._objTrim = true; }); }
              });
            }
            if (rbLeft > rb.left) c.boxes.forEach(function (b) { if (Math.abs(b.left - rb.left) < 0.01) b.left = rbLeft; });   // the row's boxes start at the row's own left edge
            // a little air above and below the row (at most half the gap to the next row), so the
            // blue boxes stay clear of the region border
            const padTop = ci === 0 ? 2 : Math.max(0, Math.min(2, (c.top - clusters[ci - 1].bottom) / 2));
            const padBottom = ci === clusters.length - 1 ? 2 : Math.max(0, Math.min(2, (clusters[ci + 1].top - c.bottom) / 2));
            const top = c.top - padTop, h = Math.max(1, c.bottom + padBottom - top);
            out.push({
              region_id: makePositionId('P' + pageNum + '_REG', rbLeft, top, rb.w - (rbLeft - rb.left), h),
              region_type: 'green',
              region_box: { left: rbLeft, top: top, w: rb.w - (rbLeft - rb.left), h: h },
              blue_boxes: c.boxes
            });
          });
          totalBoxes += clusters.length - 1;
        });
        pd.pageRegions = out;
      })();

      // ===== A one-line region directly above the line-regions of its own paragraph takes them in =====
      // (the first line of a paragraph sits in a text block with the heading above it; the other lines are in line shapes below it)
      (function absorbParagraphTail() {
        const rtlRe = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;
        const markerRe = /^(?:[\u2022\u25CF\u25AA\u00B7*\-\u2013]|\(?\d{1,3}[.)]|\(?[a-zA-Z][.)])$/;
        const gone = new Set();
        pd.pageRegions.forEach(function (A) {
          if (gone.has(A) || (A.region_type !== 'green' && A.region_type !== 'red') || !A.blue_boxes || A.blue_boxes.length !== 1) return;
          const ab = A.blue_boxes[0];
          if (ab._lines || rtlRe.test(String(ab.text || '')) || String(ab.text || '').split(/\s+/).filter(Boolean).length < 3) return;
          if (markerRe.test(String(ab.text || '').trim().split(/\s+/)[0] || '')) return;
          for (;;) {
            const ar = A.region_box, aBottom = ar.top + ar.h;
            const fs = ab.fontSize || 10;
            // the line must run to the right edge of its region: the paragraph goes on below it
            const lastBox = A.blue_boxes[A.blue_boxes.length - 1];
            const lastNR = lastBox.naturalRight != null ? lastBox.naturalRight : lastBox.right;
            let B = null;
            pd.pageRegions.forEach(function (c) {
              if (c === A || gone.has(c) || c.region_type !== 'red' || !c.blue_boxes || !c.blue_boxes.length || !c.region_box) return;
              const cb = c.region_box, gap = cb.top - aBottom;
              if (gap < -3 || gap > 3) return;
              if (Math.abs(cb.left - ar.left) > 2 || cb.w > ar.w + 2 || cb.w < 0.5 * ar.w) return;
              const first = c.blue_boxes.slice().sort(function (p, q) { return p.yTop - q.yTop; })[0];
              if (rtlRe.test(String(first.text || '')) || markerRe.test(String(first.text || '').trim().split(/\s+/)[0] || '')) return;
              if (Math.abs((first.fontSize || 10) / fs - 1) > 0.15) return;
              if (lastNR < Math.min(ar.left + ar.w, cb.left + cb.w) - 1.5 * fs) return;   // the line runs to the right edge of the narrower of the two regions
              if (!B || cb.top < B.region_box.top) B = c;
            });
            if (!B) break;
            const top = ar.top, bot = Math.max(aBottom, B.region_box.top + B.region_box.h);
            A.blue_boxes = A.blue_boxes.concat(B.blue_boxes);
            A.region_box = { left: ar.left, top: top, w: ar.w, h: bot - top };
            A.region_id = makePositionId('P' + pageNum + (A.region_type === 'red' ? '_RED' : '_REG'), ar.left, top, ar.w, bot - top);
            gone.add(B);
            totalBoxes--;
            joinWrappedLinesOf(A);
            break;
          }
        });
        if (gone.size) pd.pageRegions = pd.pageRegions.filter(function (r) { return !gone.has(r); });
      })();

      // ===== A short piece of a line that the OCR gave to another region joins its line =====
      // On a picture the OCR sometimes returns the end (or the start) of one printed line as a line of its own ("No. 42-24" after "... calle 67"),
      // and that piece lands in the region of the text below or above (as a box of its own, or as the first / last line of the paragraph there).
      // It sits on the same row as a line of another region, right next to it (about one space away): it is part of that line, so it is moved
      // there and the paragraph stays ONE box.
      (function joinRowFragments() {
        const rtlRe = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;
        const plain = function (t) { return String(t || '').replace(/<[^>]*>/g, '').trim(); };
        const nl = function (o) { return o.naturalLeft != null ? o.naturalLeft : o.left; };
        const nr = function (o) { return o.naturalRight != null ? o.naturalRight : o.right; };
        const multi = function (b) { return !!(b._lines && b._lines.length > 1); };
        const lineOf = function (b, first) { return multi(b) ? (first ? b._lines[0] : b._lines[b._lines.length - 1]) : b; };
        const reflow = function (P) {   // rebuild a paragraph box from its lines
          const ls = P._lines;
          P.text = ls.map(function (l) { return l.text; }).join(' ');
          P.markupText = ls.map(function (l) { return l.markupText || l.text; }).join(' ');
          P.yTop = Math.min.apply(null, ls.map(function (l) { return l.yTop; }));
          P.height = Math.max.apply(null, ls.map(function (l) { return l.yTop + l.height; })) - P.yTop;
          P.left = Math.min.apply(null, ls.map(function (l) { return l.left; })); P.right = Math.max.apply(null, ls.map(function (l) { return l.right; }));
          P.naturalLeft = Math.min.apply(null, ls.map(function (l) { return nl(l); })); P.naturalRight = Math.max.apply(null, ls.map(function (l) { return nr(l); }));
          if (ls.length === 1) delete P._lines;
        };
        const addTo = function (o, frag, side, textSide, glue) {   // add the piece to the line / box o (side > 0: on its right; textSide > 0: after its text, < 0: before it)
          const ts = textSide == null ? side : textSide, sp = glue ? '' : ' ';
          o.text = ts > 0 ? String(o.text || '') + sp + frag.text : frag.text + sp + String(o.text || '');
          o.markupText = ts > 0 ? String(o.markupText || o.text) + sp + frag.markupText : frag.markupText + sp + String(o.markupText || o.text);
          if (side > 0) { o.right = Math.max(o.right, frag.right); if (o.naturalRight != null) o.naturalRight = Math.max(o.naturalRight, frag.naturalRight); }
          else { o.left = Math.min(o.left, frag.left); if (o.naturalLeft != null) o.naturalLeft = Math.min(o.naturalLeft, frag.naturalLeft); }
        };
        let moved = 0;
        const regs = function () { return pd.pageRegions.filter(function (r) { return r.region_type === 'green' && r.blue_boxes && r.blue_boxes.length; }); };
        const all = regs();
        all.forEach(function (R2) {
          R2.blue_boxes.slice().forEach(function (X) {
            if (!X.pic && !((X.direction || 'ltr') === 'rtl')) return;   // also the pieces of Arabic lines of a digital page
            const cands = [];
            if (!multi(X)) cands.push({ kind: 'whole', L: X });
            else if (X._lines.length >= 3) { cands.push({ kind: 'first', L: X._lines[0] }); cands.push({ kind: 'last', L: X._lines[X._lines.length - 1] }); }
            cands.forEach(function (c) {
              const F = c.L, ft = plain(F.text);
              if (!ft || ft.split(/\s+/).length > 4) return;
              const fs = X.fontSize || 10;
              let best = null, bestGap = Infinity, bestSide = 0, bestLine = null;
              all.forEach(function (R1) {
                if (R1 === R2) return;
                R1.blue_boxes.forEach(function (A) {
                  if (A === X || (A.direction || 'ltr') !== (X.direction || 'ltr')) return;
                  const _alines = (multi(A) && (A.direction || 'ltr') === 'rtl') ? A._lines : [null];
                  _alines.forEach(function (_al) { [1, -1].forEach(function (side) {
                    const L = _al || lineOf(A, side < 0);   // (a piece joins the line of A it sits beside)
                    const ov = Math.min(L.yTop + L.height, F.yTop + F.height) - Math.max(L.yTop, F.yTop);
                    if (!(ov >= 0.6 * Math.min(L.height, F.height))) return;
                    const sa = L.fontSize || A.fontSize || fs, sb = F.fontSize || fs;
                    if (Math.max(sa, sb) / Math.max(1, Math.min(sa, sb)) > 1.3) return;
                    const gap = side > 0 ? nl(F) - nr(L) : nl(L) - nr(F);
                    if (gap < -2 || gap > 1.5 * fs) return;
                    if (gap < bestGap) { best = A; bestGap = gap; bestSide = side; bestLine = L; }
                  }); });
                });
              });
              if (!best) return;
              const frag = { text: F.text, markupText: F.markupText || F.text, left: F.left, right: F.right, naturalLeft: nl(F), naturalRight: nr(F) };
              const L = bestLine;
              const rtlA = (best.direction || 'ltr') === 'rtl';
              const tSide = rtlA ? -bestSide : bestSide;   // right-to-left text: a piece on the left is the END of the line
              const glue = bestGap < 0.3 * fs && ft.length <= 2;
              if (L !== best) { addTo(L, frag, bestSide, tSide, glue); }
              addTo(best, frag, bestSide, tSide, glue);
              if (L !== best && best._lines) {   // the paragraph's text is rebuilt from its lines: the piece belongs to THIS line, not to the end of the paragraph
                best.text = best._lines.map(function (l2) { return l2.text; }).join(' ');
                best.markupText = best._lines.map(function (l2) { return l2.markupText || l2.text; }).join(' ');
              }
              if (c.kind === 'whole') R2.blue_boxes = R2.blue_boxes.filter(function (x) { return x !== X; });
              else { if (c.kind === 'first') X._lines.shift(); else X._lines.pop(); reflow(X); }
              moved++;
            });
          });
        });
        if (moved) {
          pd.pageRegions = pd.pageRegions.filter(function (r) { return r.region_type === 'red' || (r.blue_boxes && r.blue_boxes.length > 0); });
        }
      })();

      // ===== Two text regions of a picture that overlap one another (same left edge and width) are one block of text =====
      // The OCR's blocks can overlap by a line or two (the end of one block is the start of the next): they are one run of text, so they
      // become ONE region and its lines are joined into paragraphs together, instead of a paragraph cut in two at the overlap.
      (function mergeOverlappingRegions() {
        const isPicGreen = function (r) { return r.region_type === 'green' && r.region_box && r.blue_boxes && r.blue_boxes.length; };
        for (let guard = 0; guard < 50; guard++) {
          const list = pd.pageRegions.filter(isPicGreen).sort(function (x, y) { return x.region_box.top - y.region_box.top; });
          let done = false;
          for (let i = 0; i < list.length && !done; i++) {
            for (let j = i + 1; j < list.length && !done; j++) {
              const A = list[i], B = list[j], ab = A.region_box, bb = B.region_box;
              if (Math.abs(ab.left - bb.left) > 3 || Math.abs(ab.w - bb.w) > 3) continue;
              const ov = (ab.top + ab.h) - bb.top;
              if (!(ov > 3 && ov < 0.9 * Math.min(ab.h, bb.h))) continue;   // a real overlap, but neither region lies inside the other
              const top = Math.min(ab.top, bb.top), bot = Math.max(ab.top + ab.h, bb.top + bb.h);
              A.blue_boxes = A.blue_boxes.concat(B.blue_boxes);
              A.region_box = { left: Math.min(ab.left, bb.left), top: top, w: Math.max(ab.w, bb.w), h: bot - top };
              A.region_id = makePositionId('P' + pageNum + '_REG', A.region_box.left, top, A.region_box.w, bot - top);
              pd.pageRegions = pd.pageRegions.filter(function (r) { return r !== B; });
              totalBoxes--;
              joinWrappedLinesOf(A);
              done = true;
            }
          }
          if (!done) break;
        }
      })();

      // ===== GROUP: side-by-side regions of the same type with the same top and height =====
      // Regions stay separate (own region_box, own region_id, own blue boxes). Regions of one type
      // (red or green) whose top and height both match within 3 units and which touch left-to-right
      // (horizontal gap within 3 units) get the same group_id. A region with no such neighbour gets
      // a group_id of its own.
      (function groupSameRowRegions() {
        const TOL = 3;
        let groupNo = 0;
        ['red', 'green'].forEach(function (type) {
          const list = pd.pageRegions.filter(function (r) { return r.region_type === type; });
          const par = list.map(function (_, i) { return i; });
          for (let a = 0; a < list.length; a++) {
            for (let b = a + 1; b < list.length; b++) {
              const A = list[a].region_box, B = list[b].region_box;
              if (Math.abs(A.top - B.top) > TOL || Math.abs(A.h - B.h) > TOL) continue;
              const hGap = Math.max(A.left - (B.left + B.w), B.left - (A.left + A.w));
              if (hGap > TOL) continue;
              unionRoots(par, a, b);
            }
          }
          const idByRoot = new Map();
          list.forEach(function (r, i) {
            const root = findRoot(par, i);
            if (!idByRoot.has(root)) idByRoot.set(root, 'P' + pageNum + '_GRP' + (++groupNo));
            r.group_id = idByRoot.get(root);
          });
        });
      })();

      // ===== A green region never runs into a region that sits beside it =====
      // When another region is at the same height to the left or right of a green region's text, the green region (and its
      // text boxes) end at that region's border instead of running under/over it. The region ids stay as they were.
      (function harmonizeLineEdges() {
        const modeOf = function (vals) { const c = {}; vals.forEach(function (v) { const k = Math.round(v / 3); (c[k] = c[k] || []).push(v); }); let best = null; Object.keys(c).forEach(function (k) { if (!best || c[k].length > best.length) best = c[k]; }); return best && best.length >= 2 ? best.reduce(function (a, b) { return a + b; }, 0) / best.length : null; };
        pd.pageRegions.forEach(function (R) {
          (R.blue_boxes || []).forEach(function (b) {
            if (!b._lines || b._lines.length < 3 || b.pic) return;
            const tol = 1.2 * (b.fontSize || 10);
            const mr = modeOf(b._lines.map(function (l) { return l.right; })), ml = modeOf(b._lines.map(function (l) { return l.left; }));
            const nrOf = function (l) { return l.naturalRight != null ? l.naturalRight : l.right; }, nlOf = function (l) { return l.naturalLeft != null ? l.naturalLeft : l.left; };
            const mnr = modeOf(b._lines.map(nrOf)), mnl = modeOf(b._lines.map(nlOf));
            // a line whose text ends where the paragraph's lines end shares their right edge (also when its own row was wider); same for the left edge
            b._lines.forEach(function (l) {
              if (mr != null && mnr != null && l.right !== mr && Math.abs(nrOf(l) - mnr) <= 0.6 * (b.fontSize || 10)) l.right = mr;
              if (ml != null && mnl != null && l.left !== ml && Math.abs(nlOf(l) - mnl) <= 0.6 * (b.fontSize || 10)) l.left = ml;
            });
            // (the box edges can only move IN: the lines of a box may be as wide as their row, wider than the box itself)
            if (mr != null) b.right = Math.min(b.right, Math.max.apply(null, b._lines.map(function (l) { return l.right; })));
            if (ml != null) b.left = Math.max(b.left, Math.min.apply(null, b._lines.map(function (l) { return l.left; })));
          });
        });
      })();
      (function absorbHangingLines() {
        const reds = pd.pageRegions.filter(function (r) { return r.region_type === 'red' && r.blue_boxes && r.blue_boxes.length && r.region_box; });
        reds.forEach(function (R) {
          const rb = R.region_box;
          let X = R.blue_boxes.slice().sort(function (a, b) { return (b.yTop + b.height) - (a.yTop + a.height); })[0];
          if (!X || X.pic) return;
          const fs = X.fontSize || 10;
          const lastLine = (X._lines && X._lines.length > 1) ? X._lines[X._lines.length - 1] : X;
          if (X.yTop + X.height < rb.top + rb.h - fs) return;
          for (let guard = 0; guard < 6; guard++) {
            let S = null, SG = null;
            pd.pageRegions.forEach(function (G) {
              if (G === R || G.region_type !== 'green' || !G.blue_boxes) return;
              G.blue_boxes.forEach(function (b) {
                if (b.pic || (b._lines && b._lines.length > 1) || (b.direction || 'ltr') !== (X.direction || 'ltr')) return;
                const ll = (X._lines && X._lines.length > 1) ? X._lines[X._lines.length - 1] : X;
                const dy = b.yTop - ll.yTop, pitch = ll.height || X.height;
                if (!(dy >= 0.4 * pitch && dy <= 1.8 * pitch)) return;
                const nlL = ll.naturalLeft != null ? ll.naturalLeft : ll.left;
                if (Math.abs(b.naturalLeft - nlL) > 0.6 * fs) return;
                if (Math.abs((b.fontSize || fs) / fs - 1) > 0.15) return;
                if (b.naturalRight > rb.left + rb.w + 2 || b.naturalLeft < rb.left) return;
                if (!S || b.yTop < S.yTop) { S = b; SG = G; }
              });
            });
            if (!S) break;
            const mk = function (b) { return { yTop: b.yTop, height: b.height, left: b.left, right: b.right, naturalLeft: b.naturalLeft, naturalRight: b.naturalRight, text: b.text, markupText: b.markupText, fontSize: b.fontSize, bold: b.bold, italic: b.italic, underline: b.underline }; };
            X._lines = (X._lines && X._lines.length > 1 ? X._lines : [mk(X)]).concat([mk(S)]);
            X.text = X.text + ' ' + S.text; X.markupText = (X.markupText || X.text) + ' ' + (S.markupText || S.text);
            X.height = Math.max(X.yTop + X.height, S.yTop + S.height) - X.yTop;
            X.naturalRight = Math.max(X.naturalRight, S.naturalRight); X.right = Math.max(X.right, Math.min(S.right, rb.left + rb.w));
            SG.blue_boxes = SG.blue_boxes.filter(function (b) { return b !== S; });
            const nb = Math.max(rb.top + rb.h, S.yTop + S.height);
            R.region_box = { left: rb.left, top: rb.top, w: rb.w, h: nb - rb.top };
            R.region_id = makePositionId('P' + pageNum + '_RED', rb.left, rb.top, rb.w, nb - rb.top);
            totalBoxes--;
          }
        });
        // frames (table cells, side boxes) that overlap one another: the lower one starts where the upper one ends when all its text lies below
        const fr = pd.pageRegions.filter(function (r) { return r.region_type === 'red' && r.blue_boxes && r.blue_boxes.length && r.region_box; });
        fr.forEach(function (A) {
          fr.forEach(function (B) {
            if (A === B) return;
            const a = A.region_box, b = B.region_box;
            const ox = Math.min(a.left + a.w, b.left + b.w) - Math.max(a.left, b.left), oy = Math.min(a.top + a.h, b.top + b.h) - Math.max(a.top, b.top);
            if (!(ox >= 0.5 * Math.min(a.w, b.w) && oy > 2 && oy < 0.6 * Math.min(a.h, b.h) && a.top < b.top)) return;
            const aBottom = a.top + a.h;
            if (!B.blue_boxes.every(function (x) { return x.yTop >= aBottom - 1; })) return;
            B.region_box = { left: b.left, top: aBottom, w: b.w, h: b.top + b.h - aBottom };
            B.region_id = makePositionId('P' + pageNum + '_RED', b.left, aBottom, b.w, b.top + b.h - aBottom);
          });
        });
      })();
      (function clampBesideRegions() {
        const regs = pd.pageRegions.filter(function (r) { return r.region_type !== 'rotated' && r.region_box; });
        // a thin vertical line (a rule, a column border) is a border too: text beside it does not run past it
        const rulesAsRegions = (pd.rects || []).filter(function (q) { return q.w < 5 && q.h > 20; }).concat(pd.strokedRules || []).map(function (q) {
          return { region_type: 'rule', region_box: { left: q.x, top: q.yTop, w: q.w, h: q.h }, blue_boxes: [] };
        });
        const borders = regs.concat(rulesAsRegions);
        regs.forEach(function (g) {
          if (g.region_type !== 'green' || !g.blue_boxes || !g.blue_boxes.length) return;
          const gb = g.region_box;
          const nat = function (b) { return [b.naturalLeft != null ? b.naturalLeft : b.left, b.naturalRight != null ? b.naturalRight : b.right]; };
          const contentL = Math.min.apply(null, g.blue_boxes.map(function (b) { return nat(b)[0]; }));
          const contentR = Math.max.apply(null, g.blue_boxes.map(function (b) { return nat(b)[1]; }));
          let newL = gb.left, newR = gb.left + gb.w;
          borders.forEach(function (n) {
            if (n === g) return;
            const nb = n.region_box;
            const ov = Math.min(gb.top + gb.h, nb.top + nb.h) - Math.max(gb.top, nb.top);
            if (ov < 0.5 * gb.h) return;                                   // not really on the same row
            const nL = nb.left, nR = nb.left + nb.w;
            if (nL >= contentR - 1 && nL < newR) newR = nL;                 // neighbour to the right of the text
            else if (nR <= contentL + 1 && nR > newL) newL = nR;            // neighbour to the left of the text
          });
          // a region of several lines: each line is checked on its own against the regions beside it (only some lines of a
          // paragraph may sit next to a box)
          g.blue_boxes.forEach(function (b) {
            const units = (b._lines && b._lines.length > 1) ? b._lines : [b];
            units.forEach(function (u) {
              const uh = u.height || b.height, ut = u.yTop != null ? u.yTop : b.yTop;
              const uNL = u.naturalLeft != null ? u.naturalLeft : (u.left != null ? u.left : b.left);
              const uNR = u.naturalRight != null ? u.naturalRight : (u.right != null ? u.right : b.right);
              borders.forEach(function (n) {
                if (n === g) return;
                const nb = n.region_box;
                const ov = Math.min(ut + uh, nb.top + nb.h) - Math.max(ut, nb.top);
                if (ov < Math.min(0.5 * uh, 2)) return;
                const nL = nb.left, nR = nb.left + nb.w;
                const cur = u.right != null ? u.right : b.right, curL = u.left != null ? u.left : b.left;
                if (nL >= uNR - 1 && nL < cur) { u.right = nL; u._cl = true; }
                else if (nR <= uNL + 1 && nR > curL) { u.left = nR; u._cl = true; }
              });
            });
            if (b._lines && b._lines.length > 1) {
              // the box keeps its own bounds; it only gets narrower when every one of its lines was pulled in
              b.left = Math.max(b.left, Math.min.apply(null, b._lines.map(function (l) { return l.left; })));
              b.right = Math.min(b.right, Math.max.apply(null, b._lines.map(function (l) { return l.right; })));
            }
          });
          if (newL === gb.left && newR === gb.left + gb.w) return;
          gb.left = newL; gb.w = newR - newL;
          g.blue_boxes.forEach(function (b) {
            b.left = Math.max(b.left, newL); b.right = Math.min(b.right, newR);
            if (b._lines) b._lines.forEach(function (l) { if (l.left != null) l.left = Math.max(l.left, newL); if (l.right != null) l.right = Math.min(l.right, newR); });
          });
        });
      })();

      (function snapToVerticalLines() {
        const rules = (pd.rects || []).filter(function (q) { return q.w < 5 && q.h > 20; }).concat(pd.strokedRules || []).map(function (q) { return { x: q.x + q.w / 2, top: q.yTop, bottom: q.yTop + q.h }; });
        if (!rules.length) return;
        const all = [];
        pd.pageRegions.forEach(function (R) { if (R.region_type === 'green') (R.blue_boxes || []).forEach(function (b) { if (!(b._lines && b._lines.length > 1)) all.push(b); }); });
        all.forEach(function (A) {
          all.forEach(function (B) {
            if (A === B || !(A.right <= B.left + 1)) return;
            const ov = Math.min(A.yTop + A.height, B.yTop + B.height) - Math.max(A.yTop, B.yTop);
            if (ov < 0.6 * Math.min(A.height, B.height)) return;
            const between = rules.filter(function (r) { return r.x >= A.right - 2 && r.x <= B.left + 2 && Math.min(r.bottom, A.yTop + A.height) - Math.max(r.top, A.yTop) >= 0.6 * A.height; });
            if (between.length !== 1) return;
            // no other box lies between the two
            if (all.some(function (C) { return C !== A && C !== B && C.left >= A.right - 1 && C.right <= B.left + 1 && Math.min(C.yTop + C.height, A.yTop + A.height) - Math.max(C.yTop, A.yTop) > 0.3 * A.height; })) return;
            A.right = Math.max(A.right, between[0].x); B.left = Math.min(B.left, between[0].x);
          });
        });
      })();

      // ===== Nothing without text is kept =====
      // A text box with no text is dropped; a region with no text box left (no text in any of its boxes) is dropped with it.
      pd.pageRegions.forEach(function (r) {
        r.blue_boxes = (r.blue_boxes || []).filter(function (b) {
          return String(b.text || b.markupText || '').replace(/<[^>]*>/g, '').replace(/[\s\u00A0\u200B-\u200F\u202A-\u202E\uFEFF]/g, '').length > 0;
        });
      });
      pd.pageRegions = pd.pageRegions.filter(function (r) { return r.blue_boxes.length > 0; });
      // (second build for the With_Box file only: the boxes the page-level checks decided to leave as they are are not drawn either)
      if (opts && opts.skipIds && opts.skipIds.size) {
        pd.pageRegions.forEach(function (r) { r.blue_boxes = r.blue_boxes.filter(function (b) { return !opts.skipIds.has(pageNum + '|' + b.id); }); });
        pd.pageRegions = pd.pageRegions.filter(function (r) { return r.region_type === 'red' || r.blue_boxes.length > 0; });
      }

      // Rotated text lines: region outline (green) and text box (lime) drawn in the private layout, turned back into place
      if (boxMode === 'with') {
        pd.pageRegions.forEach(function (r) {
          if (r.region_type !== 'rotated' || !r.rot) return;
          pd.targetPage.pushOperators(PDFLib.pushGraphicsState(), PDFLib.concatTransformationMatrix.apply(null, r.rot.matrix));
          const rb = r.region_box;
          pd.targetPage.drawRectangle({ x: rb.left * pd.sx, y: pd.ph - (rb.top + rb.h) * pd.sy, width: rb.w * pd.sx, height: rb.h * pd.sy, borderColor: rgb(0, 0.5, 0), borderWidth: 0.6 });
          r.blue_boxes.forEach(function (bx) {
            pd.targetPage.drawRectangle({ x: (bx.left + 1.5) * pd.sx, y: pd.ph - (bx.yTop + bx.height - 1.5) * pd.sy, width: (bx.right - bx.left - 3) * pd.sx, height: (bx.height - 3) * pd.sy, borderColor: rgb(0.5, 0.85, 0), borderWidth: 0.6 });
          });
          pd.targetPage.pushOperators(PDFLib.popGraphicsState());
        });
      }

      // Outline of a set of line rectangles [{t, h, l, r}] as ONE shape: rows of the same extent form a plain rectangle, a row
      // that is wider/narrower than the next one gives a step.
      function steppedOutline(rects, color) {
        rects = rects.slice().sort(function (p, q) { return p.t - q.t; });
        const bands = [];
        rects.forEach(function (q) {
          const last = bands[bands.length - 1];
          if (last && q.t < last.y1 - 0.3 * q.h) { last.l = Math.min(last.l, q.l); last.r = Math.max(last.r, q.r); last.y1 = Math.max(last.y1, q.t + q.h); }
          else bands.push({ y0: q.t, y1: q.t + q.h, l: q.l, r: q.r });
        });
        bands.forEach(function (bd, i) { if (i < bands.length - 1 && bands[i + 1].y0 - bd.y1 < 0.6 * (bd.y1 - bd.y0)) bd.y1 = bands[i + 1].y0; });
        const seg = function (x1, y1, x2, y2) {
          if (Math.abs(x1 - x2) < 0.01 && Math.abs(y1 - y2) < 0.01) return;
          pd.targetPage.drawLine({ start: { x: x1 * pd.sx, y: pd.ph - y1 * pd.sy }, end: { x: x2 * pd.sx, y: pd.ph - y2 * pd.sy }, thickness: 0.6, color: color });
        };
        bands.forEach(function (bd, i) {
          const prev = bands[i - 1], next = bands[i + 1];
          seg(bd.l, bd.y0, bd.l, bd.y1); seg(bd.r, bd.y0, bd.r, bd.y1);
          if (!prev || bd.y0 - prev.y1 > 0.5) seg(bd.l, bd.y0, bd.r, bd.y0);
          else { seg(Math.min(bd.l, prev.l), bd.y0, Math.max(bd.l, prev.l), bd.y0); seg(Math.min(bd.r, prev.r), bd.y0, Math.max(bd.r, prev.r), bd.y0); }
          if (!next || next.y0 - bd.y1 > 0.5) seg(bd.l, bd.y1, bd.r, bd.y1);
        });
      }

      const _pageBoxes = [];
      pd.pageRegions.forEach(function (rg) { (rg.blue_boxes || []).forEach(function (o) { _pageBoxes.push(o); }); });
      // outward padding of a drawn rectangle: at most 1.5, never past its own region's edge and never into a neighbouring box
      function padOf(q, rbx, self) {
        let pl = 1.5, pr = 1.5;
        if (rbx) { pl = Math.min(pl, Math.max(0, q.l - rbx.left)); pr = Math.min(pr, Math.max(0, rbx.left + rbx.w - q.r)); }
        _pageBoxes.forEach(function (o) {
          if (o === self) return;
          if (o.yTop >= q.t + q.h - 0.5 || o.yTop + o.height <= q.t + 0.5) return;
          if (o.right <= q.l + 0.5 && o.right > q.l - 4) pl = Math.min(pl, Math.max(0, (q.l - o.right) / 2));
          if (o.left >= q.r - 0.5 && o.left < q.r + 4) pr = Math.min(pr, Math.max(0, (o.left - q.r) / 2));
        });
        return [pl, pr];
      }
      function paraRects(bx, rbx) {
        // a box that starts after a tick box: its lines below the first one may start further left (under the tick box) - each line keeps its own start
        const topT = Math.min.apply(null, bx._lines.map(function (ln) { return ln.yTop; }));
        const lns = bx._lines.map(function (ln) {
          const ownL = (bx._objTrim && ln.yTop > topT + 0.5 && ln.naturalLeft != null) ? Math.min(ln.naturalLeft, bx.left) : Math.max(ln.left != null ? ln.left : bx.left, bx.left);
          return { t: ln.yTop, h: ln.height, l: ownL, r: Math.min(ln.right != null ? ln.right : bx.right, bx.right), _cl: !!ln._cl || (bx._objTrim && ownL < bx.left - 1) };
        });
        const tol = 1.2 * (bx.fontSize || 10);
        const body = lns.slice().sort(function (p, q) { return p.t - q.t; }).slice(0, -1);
        const stepped = body.some(function (q) { return Math.abs(q.l - bx.left) > tol || Math.abs(q.r - bx.right) > tol; }) || lns.some(function (q) { return q._cl; });
        const pq = function (q) { const pp = padOf(q, rbx, bx); return { t: q.t, h: q.h, l: q.l - pp[0], r: q.r + pp[1] }; };
        if (stepped) return lns.map(pq);
        return [pq({ t: bx.yTop, h: bx.height, l: bx.left, r: bx.right })];
      }
      // Text boxes, drawn from their final geometry. Boxes inside a red region are orange, inside a green region lime.
      // Each drawn box is kept a small margin inside its region's border (drawing only; the stored geometry is unchanged).
      if (boxMode === 'with') {
        pd.pageRegions.forEach(function (region) {
          if (region.region_type !== 'red' && region.region_type !== 'green') return;
          const regionBox = region.region_box;
          const boxColor = region.region_type === 'green' ? rgb(0.5, 0.85, 0) : rgb(1, 0.5, 0);
          const m = 1.5;
          // a box made of several wrapped lines is ONE box: drawn as one outline (a plain rectangle when all its lines have the same extent)
          const drawUnits = [];
          region.blue_boxes.forEach(function (bx) {
            if (bx._lines && bx._lines.length > 1) {
              steppedOutline(paraRects(bx, regionBox), boxColor);
            }
            else drawUnits.push(bx);
          });
          drawUnits.forEach(function (bx) {
            const _pp = padOf({ t: bx.yTop, h: bx.height, l: bx.left, r: bx.right }, regionBox, bx);
            let l = bx.left - _pp[0];
            let r = bx.right + _pp[1];
            let t = Math.max(bx.yTop, regionBox.top + m);
            let b = Math.min(bx.yTop + bx.height, regionBox.top + regionBox.h - m);
            if (r <= l || b <= t) { l = bx.left; r = bx.right; t = bx.yTop; b = bx.yTop + bx.height; }
            pd.targetPage.drawRectangle({ x: l * pd.sx, y: pd.ph - b * pd.sy, width: (r - l) * pd.sx, height: (b - t) * pd.sy, borderColor: boxColor, borderWidth: 0.6 });
          });
        });
      }

      // Draw the red / green region outlines.
      if (boxMode === 'with') {
        pd.pageRegions.forEach(function (r) {
          if (r.region_type !== 'red' && r.region_type !== 'green') return;
          const rb = r.region_box;
          // a green region is outlined by the extent of its own lines (stepped outline): a full-width first line and
          // narrower lines beside another region give a stepped shape, not one rectangle
          if (r.region_type === 'green' && r.blue_boxes.length) {
            const rects = [];
            r.blue_boxes.forEach(function (b) {
              if (b._lines && b._lines.length > 1) paraRects(b, rb).forEach(function (q) { rects.push(q); });
              else { const _pp = padOf({ t: b.yTop, h: b.height, l: b.left, r: b.right }, rb, b); rects.push({ t: b.yTop, h: b.height, l: b.left - _pp[0], r: b.right + _pp[1] }); }
            });
            {
              const srt = rects.slice().sort(function (p1, q1) { return p1.l - q1.l; }), clusters = [];
              srt.forEach(function (q1) { const last = clusters[clusters.length - 1]; if (last && q1.l <= last.maxR + 3) { last.list.push(q1); last.maxR = Math.max(last.maxR, q1.r); } else clusters.push({ list: [q1], maxR: q1.r }); });
              clusters.forEach(function (c1) { steppedOutline(c1.list, rgb(0, 0.5, 0)); });
            }
            return;
          }
          pd.targetPage.drawRectangle({
            x: rb.left * pd.sx, y: pd.ph - (rb.top + rb.h) * pd.sy, width: rb.w * pd.sx, height: rb.h * pd.sy,
            borderColor: r.region_type === 'red' ? rgb(0.8, 0, 0) : rgb(0, 0.5, 0), borderWidth: 0.6
          });
        });
      }

      const pageBlueCount = pd.pageRegions.reduce(function(a, r) { return a + r.blue_boxes.length; }, 0);
      totalBlueBoxes += pageBlueCount;
      log.textContent += `Page ${pageNum}: ${pageBlueCount} blue boxes\n`;
    }
    log.textContent += `Total blue boxes: ${totalBlueBoxes}\n`;

    if (downloadBase) {
      const baseBytes = await pdfDoc.save();
      const blob = new Blob([baseBytes], { type: 'application/pdf' });
      addDownloadLink(blob, baseFileName, baseFileName);
      log.textContent += `\n✅ Base PDF ready: ${baseFileName}\n`;
    }

    return { pdfDoc, pageData, totalBoxes, fontForChar };
  }

  function isLikelyAbbreviation(text) {
    const trimmed = text.trim();
    if (trimmed.length === 0 || trimmed.length > 20) return false;
    if (/^([A-Za-z]\.){2,}$/.test(trimmed)) return true;
    if (/^[A-Z]{2,5}$/.test(trimmed)) return true;
    if (/^[A-Za-z]+\/[a-z]+$/.test(trimmed)) return true;
    if (/^[A-Z][a-z]+\.$/.test(trimmed) && trimmed.length <= 6) return true;
    return false;
  }

  function detectRepeatedPhrase(text) {
    const words = text.split(/\s+/).filter(Boolean);
    const maxLen = Math.min(6, Math.floor(words.length / 2));
    for (let len = maxLen; len >= 2; len--) {
      const seen = new Map();
      for (let i = 0; i + len <= words.length; i++) {
        const phrase = words.slice(i, i + len).join(' ');
        seen.set(phrase, (seen.get(phrase) || 0) + 1);
      }
      let best = null;
      seen.forEach(function(count, phrase) {
        if (count >= 2 && (!best || count > best.count)) best = { phrase: phrase, count: count };
      });
      if (best) return best;
    }
    return null;
  }

  function parsePageRange(rangeStr, totalPages) {
    const all = [];
    for (let i = 1; i <= totalPages; i++) all.push(i);
    if (!rangeStr || !rangeStr.trim()) return all;
    const out = new Set();
    const parts = rangeStr.split(',');
    for (const rawPart of parts) {
      const part = rawPart.trim();
      if (!part) continue;
      const m = /^(\d+)\s*-\s*(\d+)$/.exec(part);
      if (m) {
        let start = parseInt(m[1], 10), end = parseInt(m[2], 10);
        if (start > end) { const t = start; start = end; end = t; }
        for (let p = start; p <= end; p++) { if (p >= 1 && p <= totalPages) out.add(p); }
      } else if (/^\d+$/.test(part)) {
        const p = parseInt(part, 10);
        if (p >= 1 && p <= totalPages) out.add(p);
      }
    }
    return Array.from(out).sort(function(a, b) { return a - b; });
  }

  // ---- NEW, per explicit direction: pdf.js text-layer translation pipeline ----
  // Replaces the old vision/OCR-based Hybrid pipeline (buildHybridDocxBlob)
  // for the Document Translation service entirely - per explicit direction,
  // Lexora's separate OCR service already covers scanned documents, so this
  // pipeline assumes (and requires) a real text layer and extracts text,
  // vectors (rects/lines/borders), and images DIRECTLY from the PDF's own
  // content stream - genuinely "hybrid" in the sense that it captures text
  // alongside real embedded images/graphics, not vision-model-guessed ones.
  //
  // Reuses every piece of the already-tested detection/rendering pipeline
  // above (buildBasePdf, extractPageVectorsForDocx, buildTranslatedDocxV2,
  // etc.) UNCHANGED. The only new integration point is translation itself:
  // instead of this pipeline's own OpenRouter-calling code, it calls the
  // EXISTING v14TranslateAllPages - which already carries the domain-expert
  // glossary (TRANSLATION_DOMAIN_EXPERTS + auto-expanding dynamic domains),
  // the learned-corrections rules table, and the reviewer-agent pass. This
  // is the same shared call every other engine in this file already uses,
  // so glossary/agent behavior (and any future improvement to either) stays
  // in ONE place rather than being duplicated a second time here.
  // ---- Final_Working_v18.html translation rules (per explicit direction) ----
  // The Document Translation service follows EVERY rule from
  // Final_Working_v18.html: the R1-R17 prompt rules (the AI itself groups
  // blue boxes into sentences - R2/R3/R4 - instead of a code heuristic),
  // plus v18's code-level rules: skip regions already in the target
  // language, per-region "note" (R14), min-calls batching with token
  // growth / split on truncation, missing-region retry (3x), untranslated
  // retry (2x), response_format json_object + reasoning none. The
  // translator prompt is EXACTLY v18's. Afterwards a final agent (the
  // reviewer) goes over every group with R1-R17 plus a selected,
  // non-conflicting subset of Lexora's rules, domain glossary persona,
  // target country and learned rules. PII masking is kept.
  const LANGUAGE_TO_BCP47 = {
    English: 'en', Arabic: 'ar', Hindi: 'hi', Urdu: 'ur', French: 'fr', Spanish: 'es', German: 'de', Chinese: 'zh',
    'Chinese (Simplified)': 'zh', 'Chinese (Traditional)': 'zh', Italian: 'it', Portuguese: 'pt', Russian: 'ru', Japanese: 'ja', Korean: 'ko',
    Turkish: 'tr', 'Persian (Farsi)': 'fa', Bengali: 'bn', Punjabi: 'pa', Gujarati: 'gu', Marathi: 'mr', Tamil: 'ta', Telugu: 'te',
    Kannada: 'kn', Malayalam: 'ml', Thai: 'th', Vietnamese: 'vi', Indonesian: 'id', Malay: 'ms', Dutch: 'nl', Polish: 'pl',
    Ukrainian: 'uk', Greek: 'el', Hebrew: 'he', Swahili: 'sw', Amharic: 'am', Pashto: 'ps', Nepali: 'ne', Sinhala: 'si',
    Burmese: 'my', Khmer: 'km', Lao: 'lo', Mongolian: 'mn', Kazakh: 'kk', Uzbek: 'uz'
  };

  function v18TranslationRuleLines(targetLanguage) {
    return [
      'R1. Every blue_box id must appear in EXACTLY ONE group.',
      'R2. Do NOT assume one blue_box = one sentence.',
      'R3. Do NOT split one sentence merely because it spans multiple blue_boxes.',
      'R4. Do NOT combine two independent sentences.',
      'R3a. A line that does not end the sentence (it has no final . ! ? ؟ : ; and its meaning, or grammar, goes on in the next line) is in the SAME group as the next line, also when the lines are centered, short, or of different widths, and also when the first line looks like a complete phrase by itself. Ask of every line: "does the sentence end here?" - if not, the next line belongs to it. Only a line that starts a new item (R4a) or follows a full stop starts a new group.',
      'R4b. A group holds only blue_boxes that sit next to each other and belong to ONE sentence or label. Never put two blue_boxes in one group when they are far apart on the page (for example a caption at the right end of one row and a different caption at the left of the row below), even if their meanings are related: each gets its own group.',
      'R5. Preserve reading order.',
      'R6. Reuse the same translation for the same defined term.',
      'R7. Never invent, infer, or complete text.',
      'R8. DUPLICATES: preserve exact repetition.',
      'R9. IDENTICAL TEXTS in different blue_boxes are legitimate.',
      'R10. If already in ' + targetLanguage + ', return UNCHANGED.',
      'R11. ABBREVIATIONS: Do NOT expand.',
      'R12. SHORT PHRASES: Translate as short.',
      'R13. MIXED-LANGUAGE GROUPS: translate source, keep target unchanged, preserve both.',
      'R14. Follow "note" field if present.',
      'R15. Verify: every blue_box id once; no split/merge; repetition preserved.',
      ...dateAndDuplicateRuleLines(targetLanguage),
      'R16. Do NOT repeat the source text in your output — we already have it. Return only source_box_ids and translated_text per group, nothing else.',
      'R17. FORMATTING MARKUP: source text may contain <b></b> (bold), <i></i> (italic), <u></u> (underline) tags around specific words/phrases. In translated_text, wrap the CORRESPONDING translated words with the SAME tags — same meaning, not necessarily the same word order or word count. Do not add tags where the source had none, and do not drop tags that were present.',
      'R18. NUMBER FORMAT RULE. Scope: convert a spelled-out number word (one, two, three, four, ...) to its digit form (1, 2, 3, 4, ...) ONLY when it is part of a reference label, i.e. when it follows a structural keyword: Article, Section, Clause, Chapter, Part, Schedule, Annexure, Appendix, Exhibit, Option, Step, Point, Rule, Item, Line, Column, Row, Figure, Table, Question, Answer. Pattern: keyword + spelled-out number. Arabic equivalents follow the same rule: the labels (المادة، البند، الفقرة، الجزء، الفصل، الباب، الملحق، الجدول، الشكل، الخيار، الخطوة، النقطة، القاعدة، العنصر، السطر، العمود، الصف، السؤال، الإجابة) followed by an Arabic cardinal number word (واحد، اثنان، ثلاثة، أربعة، خمسة، ستة، سبعة، ثمانية، تسعة، عشرة) become digits. Arabic ordinals used as the number of a reference label (المادة الثانية، المادة الثالثة، المادة الرابعة، البند الأول) ARE reference labels: convert to digits (Article 2, Article 3, Article 4, Clause 1), never Article Two / Article Three. Arabic ordinals in ordinary prose (الطرف الأول = the first party) stay unchanged. DO convert: Article one -> Article 1; Option two -> Option 2; Section three -> Section 3; Step four -> Step 4. DO NOT convert (keep the original word form) in all other cases: prose and narrative (There are three reasons); counts and quantities (two apples, five members); ordinals (first, second, third); dates, times, years and measurements; idioms and natural usage; any number word that is not part of a reference label. Examples that stay unchanged: There are three options available. / The first chapter was interesting. / Two people agreed. / We discussed five points in the meeting. Ambiguity rule: if it is unclear whether a number word is a reference label or ordinary text, keep the original word form. Golden rule: convert word-numbers to digits only when they function as a document-structure reference label; everywhere else keep the words exactly as written. Digits already present in the source stay as they are.'
    ];
  }

  // Final agent rules (per explicit direction, option 2): the translator
  // runs on v18's prompt only; afterwards the final agent (the reviewer,
  // v14ReviewTranslation) applies this SELECTED subset of Lexora's former
  // extra translation rules - only the ones that do not conflict with v18.
  // Dropped: the numbering-marker instruction (wrong for this pipeline -
  // markers are part of the text here), "do not translate non-text marks",
  // and "do not worry about line-fitting". Rewritten (they kept names /
  // addresses / entity names in the source script, which contradicts v18):
  // "NEVER ALTER FACTUAL DATA" and "DEFINED ENTITY PROTECTION".
  function finalAgentRulesBlock(targetLanguageLabel, targetCountry, domainInfo) {
    const countryInstruction = targetCountry
      ? `\n\nTARGET COUNTRY SPECIFIED: ${targetCountry}. Use the standard variant of ${targetLanguageLabel} as spoken/written in ${targetCountry} specifically - its spelling conventions, its official/legal terminology, its units and formatting conventions (dates, currency, addresses), and the terms ${targetCountry}'s own administrative/legal system actually uses for each concept. This takes priority over guessing a variant from the source document.`
      : '';
    const expert = domainInfo && TRANSLATION_DOMAIN_EXPERTS[domainInfo.domain];
    const domainPersonaInstruction = expert
      ? `\n\nDOMAIN EXPERT PERSONA:\nThis document was pre-classified as domain "${domainInfo.domain}" (document type: "${domainInfo.docType || 'Document'}"). Translate it as ${expert.role}. Write in ${targetLanguageLabel} as a native professional in this field would - natural, fluent, idiomatic, and using this field's precise terminology.\n\nDOMAIN TERMINOLOGY (use these exact ${targetLanguageLabel} equivalents consistently wherever the source term or its clear equivalent appears - these override your own judgment call on which synonym to pick):\n${expert.terms}`
      : '';
    return `IMPORTANT — PICK THE RIGHT REGIONAL VARIANT OF ${targetLanguageLabel}:
Most languages have several standard regional variants that differ in spelling, official terminology, and legal/administrative vocabulary (for example a language may have distinct European vs. North/South American vs. South Asian standards). Decide which variant of ${targetLanguageLabel} best fits this document's domain and likely audience, then apply it CONSISTENTLY throughout: its spelling conventions, its standard professional/official terminology, and the terms that variant's own legal or administrative system actually uses for each concept. If nothing indicates a specific region, use the most widely-understood neutral standard form of ${targetLanguageLabel}.${countryInstruction}${domainPersonaInstruction}

IMPORTANT — TERMINOLOGY MUST STAY CONSISTENT ACROSS THE WHOLE DOCUMENT:
Before translating, mentally note the key recurring terms and concepts in the document — legal, financial, technical, or otherwise (e.g. rent, tenant, landlord, terminate, deposit, premises, party, agreement, or whatever else actually recurs in THIS document). For each such term, pick ONE precise ${targetLanguageLabel} equivalent appropriate to the document_type's register, and use that EXACT SAME word every single time that term/concept appears, on every page. Do not vary it with a different synonym from one occurrence to the next - inconsistent terminology changes the meaning of a document like this (especially a legal or technical one), it isn't a stylistic choice.

IMPORTANT — TRANSLATE LIKE A NATIVE PROFESSIONAL WRITER OF ${targetLanguageLabel}, NOT WORD-FOR-WORD:
Do not produce a literal, word-by-word rendering that mirrors the source language's sentence structure, word order, or idioms. Instead, understand what each sentence/clause is actually saying and re-express that same meaning the way a native ${targetLanguageLabel}-speaking professional would naturally write it for a document of this document_type - using that field's own standard conventions, set phrases, and idiomatic terminology for the equivalent concept, not a dictionary-literal translation of the source wording. This matters most for formal documents (legal/contract, official government, academic, business) where the target language has its own established drafting conventions:
- For a legal/contractual document_type: use the standard terms and set phrases a professional in that legal tradition would use for each concept (e.g. how that legal system's professionals normally phrase ending an agreement, standard boilerplate expressions, standard clause openers) - a concept-for-concept translation of what the clause legally does, not a literal word-for-word one. If a long sentence's source-language structure would read as awkward or unnatural when translated word-for-word, restructure it into the sentence structure ${targetLanguageLabel} would normally use for that kind of clause, while preserving the exact legal meaning and effect - do not change what any party is agreeing to, obligated to, or entitled to.
- Names of authorities, courts and public bodies, and any term the source document treats as a defined/formal term (capitalized, quoted, or explicitly defined), should be translated to their standard recognized ${targetLanguageLabel} equivalent if one exists, and otherwise kept in a single consistent form - never translated one way in one place and a different way elsewhere. A company's registered name is NOT translated: write it exactly as the source writes it, legal form included (see R30).
- Preserve IN-SENTENCE cross-references to other parts of the document exactly as given (e.g. "see Article 15", "as defined in Clause 4", "pursuant to Section II") - translate only the text around them, never the reference itself.

IMPORTANT — ELIMINATE LITERAL TRANSLATION PATTERNS:
Rewrite awkward, stiff constructions that come from translating word-for-word into natural ${targetLanguageLabel} a native professional would actually write. For example (English source shown for illustration - apply the same principle regardless of source/target language pair): "The appearing parties mutually and reciprocally acknowledge" -> "The parties acknowledge"; "free disposal thereof" -> "full legal authority"; "interest and will" -> "intention"; "price of lease" -> "rent" (in a Real Estate document); "cannot be adapted to regulations" -> "cannot be brought into regulatory compliance". Apply this same kind of simplification and naturalization throughout, in whichever language pair you are actually translating.
This does NOT license shortening a set legal phrase that carries a specific combined meaning just because it sounds wordy - e.g. "in the name and on behalf of" (a distinct legal-agency concept in many jurisdictions - acting IN THE NAME OF a principal, not merely generally "on behalf of" them) must stay complete, not become just "on behalf of". The difference from the examples above: those trim genuinely redundant restatement (saying the same thing twice - "mutually AND reciprocally"), this would drop actual legal content the source phrase specifically conveys. If unsure whether a phrase is redundant filler or a set legal term-of-art, keep it complete rather than risk losing meaning.

IMPORTANT — TERMINOLOGY PREFERENCES FOR THIS DOCUMENT TYPE (real estate / lease):
- A party's right to unilaterally exit a contract without alleging breach ("recesso" in Italian, and equivalent concepts in other civil-law languages) should be translated as "withdraw"/"right of withdrawal" - NOT "terminate"/"termination". Keep this distinct from a party ending the contract FOR BREACH (which is legitimately "terminate"/"termination"). Conflating the two loses a real legal distinction between a no-fault contractual exit right and a breach-based remedy.
- For a clause about a document being registered with a tax/revenue authority within a legally mandated period, prefer the phrasing "registration within the mandatory statutory period" over "fixed-term registration" - it reads as more natural, standard legal English for this concept.

IMPORTANT — NEVER ALTER FACTUAL DATA:
Dates, all numbers, monetary amounts and currency symbols/codes, units of measurement, identifiers (tax/VAT/registration/file/account/ID/phone numbers), e-mail addresses and cross-references to laws, articles, or clauses must match the source EXACTLY - never re-worded, re-formatted, recalculated, converted, or "corrected". Do not convert a currency or a unit, and do not change a date's format or calendar. Do not add any information that is not in the source, and do not omit any information that is.
Personal names, organization names, place names and addresses must refer to exactly the same person/entity/place as the source, written in ${targetLanguageLabel} (its standard recognized equivalent if one exists, otherwise a faithful transliteration) - never left in a script that ${targetLanguageLabel} does not use - and written in the SAME form every time they appear. A name that is already written in the script of ${targetLanguageLabel} (for example a Latin-script company or person name) is copied unchanged, and a company's registered name is never translated word by word.

IMPORTANT — NEVER RECONSTRUCT OR COMPLETE BROKEN OCR:
Never infer missing text, never reconstruct an incomplete OCR block, never complete a sentence that was cut off mid-word or mid-thought, and never repair a paragraph that reads as damaged or garbled. Translate only what genuinely exists in the source text for that block. If the OCR text you were given is incomplete or truncated, the translated output for that block must remain equally incomplete/truncated in the same way - do not "fix" it by guessing what the rest of the sentence probably said.

IMPORTANT — CROSS-REFERENCE AND LABEL-WORD PRESERVATION:
Internal references to other parts of the document - "Article 15", "Clause 4", "Annex B", "Schedule 2", "Section III", and similar - must be preserved exactly, including the LABEL WORD itself (Article/Clause/Annex/Schedule/Section/etc.), not just the number. Never substitute one label word for another (e.g. never turn "Article 15" into "Section 15") even if the target language's normal convention would usually use a different word for that kind of division - these are cross-references INTO this specific document's own numbering scheme and must point to the exact same label+number the source used.

IMPORTANT — SELF-CONSISTENCY FOR REPEATED SENTENCES AND CLAUSES:
Beyond individual terminology (covered above), if the exact same sentence or clause appears more than once in the document (as is common with standard/boilerplate legal clauses), translate it identically every time it appears, word for word the same in the output - never produce two different-sounding translations of what was the same sentence in the source, unless the surrounding context makes the same source sentence mean something different in that specific spot.

IMPORTANT — DEFINED ENTITY NAMES:
Fund names, project names, building/property names, product names and trademark/brand names must be kept in ONE consistent form throughout the document; if the source writes them in a different script from ${targetLanguageLabel}, render them in ${targetLanguageLabel} (standard equivalent if one exists, otherwise a faithful transliteration), never left in the source script.

IMPORTANT — PUNCTUATION AND CAPITALIZATION FIDELITY:
Preserve the source's actual punctuation marks rather than substituting a look-alike: an em dash (—) or en dash (–) in the source must stay an em/en dash in the output, not become a plain hyphen (-), and vice versa; preserve curly/smart quotation marks as such rather than converting them to straight quotes. For any term the source treats as a defined term (capitalized consistently in the source, e.g. "the Premises", "the Agreement", "the Party"), keep that same capitalization EVERY time it appears in the translation - never capitalize it in one paragraph and lowercase the same word used the same way in another.

The translated document must preserve the legal/practical meaning, effect, structure, and evidential value of the source document - the translation must never alter what any party is agreeing to, obligated to, entitled to, or bound by.`;
  }

  // Translator prompt = EXACTLY Final_Working_v18.html's (per explicit
  // direction). Lexora's extra rules are NOT given to the translator; a
  // selected, non-conflicting subset is applied afterwards by the final
  // agent (finalAgentRulesBlock + v14ReviewTranslation).
  function buildTranslationSystemPrompt(targetLanguage) {
    return [
      'You are a professional document translator. Translate document regions into ' + targetLanguage + '.',
      '',
      'INPUT: a JSON array of regions, each with a region_id and a list of blue_boxes.',
      '',
      'RULES:'
    ].concat(v18TranslationRuleLines(targetLanguage)).concat([
      '',
      'OUTPUT: return ONLY a JSON object (no source text, only the translation):',
      '{"regions": [{"region_id": "...", "translation_groups": [{"group_order": 1, "source_box_ids": ["..."], "translated_text": "..."}]}]}'
    ]).join('\n');
  }

  function parseRegionResponse(content) {
    let text = (content || '').trim();
    text = text.replace(/^```json\s*/i, '').replace(/^```\s*/, '').replace(/```\s*$/, '');
    try {
      const obj = JSON.parse(text);
      if (obj && Array.isArray(obj.regions)) return { regions: obj.regions, complete: true };
    } catch (e) { /* fall through */ }
    return { regions: [], complete: false };
  }

  // v18's callOpenRouterRegions, routed through Lexora's server proxy
  // (the OpenRouter key stays server-side). The server's own 180s request
  // timeout acts as the per-call timeout (its error text contains
  // "timed out", which translateRegionsMinCalls treats as a timeout).
  async function callOpenRouterRegions(model, targetLanguage, maxTokens, regionBatch) {
    const systemPrompt = buildTranslationSystemPrompt(targetLanguage);
    // Short ids (r1, b1, ...) instead of the long position ids: the model
    // echoes every id back in its output, and output tokens are the
    // expensive part. Mapped back to the real ids below, so everything
    // after this call sees exactly the same ids as before.
    const regionIdByShort = {};
    const boxIdByShort = {};
    let boxCounter = 0;
    const modelBatch = regionBatch.map(function (region, ri) {
      const combinedText = region.blue_boxes.map(function (b) { return b.text; }).join(' ');
      const shortRegionId = 'r' + (ri + 1);
      regionIdByShort[shortRegionId] = region.region_id;
      const entry = {
        region_id: shortRegionId,
        blue_boxes: region.blue_boxes.map(function (b) {
          const shortBoxId = 'b' + (++boxCounter);
          boxIdByShort[shortBoxId] = b.id;
          return { id: shortBoxId, text: (b.markupText || b.text) };
        })
      };
      const rep = detectRepeatedPhrase(combinedText);
      if (rep) entry.note = 'This region contains the phrase "' + rep.phrase + '" repeated ' + rep.count + ' times. Preserve exact repetition.';
      else if (isLikelyAbbreviation(combinedText)) entry.note = 'This is an abbreviation/acronym. Do NOT expand it.';
      return entry;
    });

    const data = await v14ProxyJson({
      model: model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: 'REGIONS:\n' + JSON.stringify(modelBatch) }
      ],
      temperature: 0,
      max_tokens: maxTokens,
      reasoning: { effort: 'none' },
      response_format: { type: 'json_object' }
    });
    const choice = data.choices && data.choices[0];
    const finishReason = choice && choice.finish_reason;
    const content = (choice && choice.message && choice.message.content) || '';
    const parsed = parseRegionResponse(content);
    const truncated = finishReason === 'length' || !parsed.complete;
    // Map short ids back to the real ids. A region id the model invented
    // (not in this request) is dropped, so it is treated as missing and
    // retried; an unknown box id is dropped from its group.
    const regions = [];
    (parsed.regions || []).forEach(function (r) {
      if (!r || !Object.prototype.hasOwnProperty.call(regionIdByShort, String(r.region_id))) return;
      const groups = Array.isArray(r.translation_groups) ? r.translation_groups.map(function (g) {
        const ids = (g && Array.isArray(g.source_box_ids) ? g.source_box_ids : [])
          .map(function (id) { return boxIdByShort[String(id)]; })
          .filter(Boolean);
        return Object.assign({}, g, { source_box_ids: ids });
      }) : r.translation_groups;
      regions.push(Object.assign({}, r, { region_id: regionIdByShort[String(r.region_id)], translation_groups: groups }));
    });
    return { regions: regions, truncated: truncated };
  }

  // ---- Two-step translation (per explicit direction) ----
  // Call 1 (grouping): the WHOLE document in ONE call. Every region's lines
  // (its blue boxes, in order) are numbered and the model returns only
  // line-number ranges per region, e.g. {"region_id":"r1","groups":[[1,1],
  // [2,4],[5,9]]}. Uses v18's grouping rules (R1-R5, R9, R15). Code then
  // validates every region (each line in exactly one range, ranges in
  // order, nothing missing); an invalid region is retried ONCE, and if it
  // is still invalid each of its lines becomes its own group.
  // Call 2 (translation): each group's full text is one entry; the model
  // returns only {"id","translated_text"} per entry (v18's R6-R14, R16,
  // R17). Grouping is already fixed, so the translator cannot break it.
  function buildGroupingPrompt() {
    return [
      'You are a professional document analyst. You will receive document regions. Each region has numbered lines, in reading order. Group each region\'s lines into translation units (sentences).',
      '',
      'RULES:',
      'R1. Every line number must appear in EXACTLY ONE group.',
      'R2. Do NOT assume one line = one sentence.',
      'R3. Do NOT split one sentence merely because it spans multiple lines.',
      'R4. Do NOT combine two independent sentences.',
      'R4a. A line that begins with its own item number or label (for example 1-1-5, 5-2, 3., 2), a), (b), ١-١-٥, ٢.) STARTS A NEW GROUP. Numbered/lettered items are separate groups even when they follow each other in sequence; a heading or lead-in line before them is its own group too.',
      'R5. Preserve reading order: every group is a continuous range of line numbers [first, last], and the groups follow each other in line order.',
      'R9. IDENTICAL TEXTS on different lines are legitimate - never merge or drop a line because it repeats another.',
      'R15. Verify: every line number exactly once; no split/merge of sentences; ranges continuous and in order.',
      'Do NOT translate anything and do NOT repeat any text - return only the ranges.',
      '',
      'OUTPUT: return ONLY a JSON object:',
      '{"regions": [{"region_id": "r1", "groups": [[1, 1], [2, 4], [5, 9]]}]}'
    ].join('\n');
  }

  // A line that STARTS with an item number / label: compound numbers made of
  // 1-3 digit parts (1-1-5, 5.2, ١-١-٥), a 1-3 digit number or a single
  // letter followed by "." or ")" ("3.", "2)", "a)"), or a parenthesised one
  // ("(b)", "(12)"), each followed by whitespace. Latin and Arabic-Indic
  // digits. Parts of 4+ digits are excluded so a wrapped line starting with
  // a date or year ("1445-09-22 ...") is not mistaken for an item.
  const ITEM_MARKER_RE = /^\s*(?:[0-9\u0660-\u0669\u06F0-\u06F9]{1,3}(?:[-.][0-9\u0660-\u0669\u06F0-\u06F9]{1,3})+[.)]?|[0-9\u0660-\u0669\u06F0-\u06F9]{1,3}[.)]|[A-Za-z][.)]|\([0-9A-Za-z\u0660-\u0669]{1,3}\))\s/;
  function lineStartsWithItemMarker(text) { return ITEM_MARKER_RE.test(text || ''); }

  // R4a enforced in code: a range is split before every line (other than
  // its first) that starts with an item marker.
  function splitRangesAtItemMarkers(ranges, lines) {
    const out = [];
    ranges.forEach(function (rg) {
      let start = rg[0];
      for (let ln = rg[0] + 1; ln <= rg[1]; ln++) {
        if (lineStartsWithItemMarker(lines[ln - 1] && lines[ln - 1].text)) { out.push([start, ln - 1]); start = ln; }
      }
      out.push([start, rg[1]]);
    });
    return out;
  }

  // Returns sorted, validated ranges for a region with n lines, or null.
  function validateLineRanges(groups, n) {
    if (!Array.isArray(groups) || !groups.length) return null;
    const ranges = [];
    for (const g of groups) {
      if (!Array.isArray(g) || g.length < 1) return null;
      const a = Number(g[0]), b = Number(g.length > 1 ? g[1] : g[0]);
      if (!Number.isInteger(a) || !Number.isInteger(b) || a < 1 || b < a || b > n) return null;
      ranges.push([a, b]);
    }
    ranges.sort(function (x, y) { return x[0] - y[0]; });
    let next = 1;
    for (const r of ranges) {
      if (r[0] !== next) return null;
      next = r[1] + 1;
    }
    return next === n + 1 ? ranges : null;
  }

  // One grouping request (with ONE bigger-max_tokens retry if truncated).
  // Returns Map(region_id -> validated ranges) for the regions that came
  // back valid; regions missing from the map are invalid/missing.
  // Regions are grouped independently of each other, so a big document is cut into chunks of consecutive regions (page order is kept)
  // that are sent at the same time; the answer of each chunk only covers its own regions. A small document stays ONE call.
  async function callGroupingChunked(model, regions, onLog) {
    const CHUNK = 100, MAX_PARALLEL = 5;
    if (regions.length <= CHUNK * 1.5) return callGroupingOnce(model, regions, onLog);
    const parts = Math.min(MAX_PARALLEL, Math.ceil(regions.length / CHUNK));
    const size = Math.ceil(regions.length / parts);
    const chunks = [];
    for (let i = 0; i < regions.length; i += size) chunks.push(regions.slice(i, i + size));
    onLog('Grouping: ' + regions.length + ' region(s) sent as ' + chunks.length + ' calls at the same time.');
    const results = await Promise.all(chunks.map(function (c) { return callGroupingOnce(model, c, onLog); }));
    const all = new Map();
    results.forEach(function (m) { m.forEach(function (v, k) { all.set(k, v); }); });
    return all;
  }

  async function callGroupingOnce(model, regions, onLog) {
    const regionIdByShort = {};
    const batch = regions.map(function (region, ri) {
      const shortId = 'r' + (ri + 1);
      regionIdByShort[shortId] = region;
      return {
        region_id: shortId,
        lines: region.blue_boxes.map(function (b, bi) { return '[' + (bi + 1) + '] ' + b.text; })
      };
    });
    let maxTokens = Math.min(60000, Math.max(24000, regions.length * 220));
    const ceiling = Math.min(100000, maxTokens * 2);
    const valid = new Map();
    for (let attempt = 1; attempt <= 2; attempt++) {
      let parsed = { regions: [], complete: false };
      let finishReason = null;
      try {
        const data = await v14ProxyJson({
          model: model,
          messages: [
            { role: 'system', content: buildGroupingPrompt() },
            { role: 'user', content: 'REGIONS:\n' + JSON.stringify(batch) }
          ],
          temperature: 0,
          max_tokens: maxTokens,
          reasoning: { effort: 'none' },
          response_format: { type: 'json_object' }
        }, 'Grouping (' + regions.length + ' region(s))');
        const choice = data.choices && data.choices[0];
        finishReason = choice && choice.finish_reason;
        parsed = parseRegionResponse((choice && choice.message && choice.message.content) || '');
      } catch (e) {
        onLog('Grouping call failed — ' + e.message);
      }
      (parsed.regions || []).forEach(function (r) {
        const region = r && regionIdByShort[String(r.region_id)];
        if (!region) return;
        const ranges = validateLineRanges(r.groups, region.blue_boxes.length);
        if (ranges) valid.set(region.region_id, ranges);
      });
      const truncated = finishReason === 'length' || !parsed.complete;
      if (!truncated || maxTokens >= ceiling) break;
      maxTokens = ceiling;
      onLog('Grouping response truncated — retrying with bigger max_tokens (' + maxTokens + ')...');
    }
    return valid;
  }

  // group_id -> texts of every box of that region group (set by translateRegionsV18, read by the translation call)
  let _v18GroupTexts = new Map();
  function normGroupStatus(v) {
    const x = String(v || '').trim().toLowerCase();
    return x === 'multi' ? 'multi' : (x === 'rtl' ? 'RTL' : (x === 'ltr' ? 'LTR' : ''));
  }

  // Shared by the group prompt and the v18 prompt: date format (dd mmm yyyy),
  // removal of a word/sentence that one box repeats in two languages, and R30
  // (company names, law citations, odd figures, idioms).
  function dateAndDuplicateRuleLines(targetLanguage) {
    return [
      'R23. DATE FORMAT: write every calendar date as "dd mmm yyyy" - two-digit day, the month as its abbreviated name in ' + targetLanguage + ', four-digit year (e.g. 03 Apr 2026; in French "03 avr. 2026"). A numeric date (05/04/2026, 05-04-2026, 05.04.2026) is read as dd/mm/yyyy. A date that is ALREADY written "dd mmm yyyy" or "dd mmmm yyyy" (month name abbreviated or in full) must be returned exactly as it is, not changed. Apply this only to real calendar dates; leave times, times of day, ids, phone numbers, amounts and other numbers alone. A date whose day, month or year is missing or unclear stays as written.',
      'R24. SAME TEXT IN TWO LANGUAGES: if ONE entry contains the same word or sentence twice, once in one language and once in another (for example the English "Expiry Date" next to its Arabic equivalent, or the same sentence in Arabic and in English), then after translating into ' + targetLanguage + ' both copies would be identical - keep it ONCE in translated_text. This applies only inside one entry; two separate entries with identical text are both kept (R9). Text that merely has a similar meaning but adds or changes information is not a duplicate.',
      'R30. NAMES, LAWS, ODD FIGURES AND IDIOMS: (a) A company\'s registered name is a proper name: write it exactly as the source writes it, letter for letter, with its legal form (Kft., Zrt., GmbH, S.A., Ltda., LLC, Ltd. and the like) kept as written - never translate the words of the name, never expand a legal-form abbreviation into words, and never add a second legal form ("Limited Liability Company" AND "Limited" for one company). Only names of authorities, courts and public bodies are translated. (b) A law, decree or code that the source cites by number and year keeps that citation exactly; translate its title only from the words the source gives, never replace it with another law whose name looks similar and never guess a title. When the source gives only an abbreviation or short form of a law, keep it as written. (c) A figure that is written oddly in the source (misplaced separators, or an amount in figures that does not agree with the same amount in words) is copied exactly as the source writes it: do not repair it, recalculate it or choose between the two, and translate the words as written. (d) A colloquial or figurative verb or phrase of the source is written as the standard contract wording for what it means, never word for word (a deposit that the tenant may not use up against the rent is "may not be set off against rent", not "lived off").',
      'R31. QUALIFIERS, AMBIGUITY AND SOURCE ERRORS: (a) Keep every qualifier and condition word with its full force: "subject to", "provided that", "unless otherwise agreed", "notwithstanding", "without prejudice to", "except where" and their equivalents in the source language - never drop, soften or move them to another clause, and keep a negative, an exception and a conditional obligation exactly as strong as the source. (b) Where the source is ambiguous, keep it ambiguous; do not pick an interpretation. (c) Keep the kind of day and the length of every period as written (calendar days, business days, working days, months, years, notice periods); never convert one into another. (d) Keep the capitalization of a defined term (Landlord, Tenant, Premises, Lease) the same everywhere. (e) Never silently correct a mistake of the source (a wrong clause number, a date that does not fit its period, a figure that does not fit its words): translate it as written. (f) A legal concept of the source country is never replaced by the concept of another legal system; use the closest neutral English term, and keep the source term in brackets after it only when no English term carries the same meaning. (g) DAMAGED SCAN TEXT: text read from a scan can contain letters that are not a real word of the source language (a word glued together from two words, letters lost under a stamp, a stray number or fragment from handwriting). Never copy such a fragment into the English as if it were a word. Where the surrounding sentence makes the meaning clear, translate the meaning; where it does not, write [illegible] in its place, and report it in source_issues.'
    ];
  }

  function buildGroupTranslationPrompt(targetLanguage) {
    return [
      'You are a professional document translator. Translate each entry into ' + targetLanguage + '.',
      '',
      'INPUT: a JSON array of entries, each with an id, a group_id and a text, followed by a GROUPS list. Each entry is ONE complete translation unit that has already been grouped - translate it as a whole.',
      '',
      'RULES:',
      'R1. Every entry id must appear in your output EXACTLY ONCE.',
      'R6. Reuse the same translation for the same defined term.',
      'R7. Never invent, infer, or complete text.',
      'R8. DUPLICATES: preserve exact repetition.',
      'R9. IDENTICAL TEXTS in different entries are legitimate. NEVER drop, merge or skip an entry because its text, or its translation, is identical to another entry. Example: one entry "Expiry Date" (English) and another entry with the Arabic for "Expiry Date" are two separate entries; the Arabic one is translated to "Expiry Date" and BOTH stay in the output.',
      'R10. If already in ' + targetLanguage + ', return UNCHANGED.',
      'R11. ABBREVIATIONS: Do NOT expand.',
      'R12. SHORT PHRASES: Translate as short.',
      'R13. MIXED-LANGUAGE TEXT: translate source, keep target unchanged, preserve both.',
      'R14. Follow "note" field if present.',
      'R19. STATUS: every entry in your output must carry a "status". If the entry\'s text is ALREADY entirely in ' + targetLanguage + ' (so nothing needs translating), set "status": "skip" and return its text unchanged in translated_text. Otherwise set "status": "translate". Never skip an entry that is only partly in ' + targetLanguage + '; mixed text is "translate" (R13).',
      'R20. GROUPSTATUS: each entry carries a "group_id". After the entries you also get a GROUPS list: for every group_id, the texts of ALL boxes of that group (including boxes that are not among the entries). Judge each group from those texts, counting only letters (digits, punctuation and spaces are NOT counted): "RTL letters" = Arabic-script (Arabic, Persian, Urdu) letters, "LTR letters" = Latin letters. If the group has MORE THAN 3 RTL letters AND MORE THAN 3 LTR letters, its groupstatus is "multi". If it has only RTL letters (3 or fewer LTR), its groupstatus is "RTL". If it has only LTR letters (3 or fewer RTL), its groupstatus is "LTR". If it has no letters at all, its groupstatus is "none". Every entry of the same group_id gets the same groupstatus.',
      'R21. LEGAL REGISTER (only when the entry is part of a contract or other legal text): write it the way a lawyer drafts in ' + targetLanguage + ', not word for word. In English: "shall" for an obligation, "may" for a permission, "may not" / "shall not" for a prohibition, "entered into by and between", "represented by", "hereinafter referred to as". A long chain of conditions is written as clear, parallel conditions, but who must do what, who may do what, every exception ("except", "unless"), every condition ("if", "provided that") and every reservation ("without prejudice to") stays exactly as in the source: never add, drop, soften or strengthen one. Not legal text: ignore this rule.',
      'R22. LEGAL FORCE FLAG (only for legal text): if, in ' + targetLanguage + ', you could NOT keep the exact legal force of the source in an entry — an obligation, a permission, a prohibition, an exception, a condition, a reservation, or a "must be in writing" requirement was weakened, strengthened, merged or lost because the language has no equivalent or the sentence had to be restructured — add to that entry "legal_force_issue": "<one short sentence saying what>". If every one of these was kept exactly, do NOT add the field at all.',
      'R23. WORDING (meaning never changes): translate EVERY word of an entry into ' + targetLanguage + ' — also titles and honorifics (Madame / Monsieur / Mr / Mrs …), connecting words on a line of their own ("ET", "AND", "le", "on"), and descriptive words inside addresses (district, quarter, street, commune …). Only proper names (people, companies, streets, places, brands), codes, numbers and identifiers stay as written. For every term use the standard wording that is used in the country of ' + targetLanguage + ' for this kind of document (for example, a lease in US English: landlord / tenant / security deposit; in British English: landlord / tenant / deposit), and use ONE wording per source term in the whole document — never alternate between synonyms (for example lessor / landlord, lessee / tenant, guarantee / deposit). Never add, drop, soften or strengthen any meaning to make the wording sound better.',
      'R25. SCANNED (OCR) TEXT: an entry may come from the OCR of a scan and contain misread letters, digits or words. Repair a misread word only when the words around it make the intended word certain; never invent a name, number or word, and keep an unreadable piece as written. Two different roles side by side in the source (Lessor and Lessee, Landlord and Tenant, Seller and Buyer) stay two different roles in the translation - never write the same role twice ("the Tenant and the Tenant"). A number written in words AND in digits must agree: when they differ only because the OCR read the currency sign as an extra digit ("57 000 000" for "$7 000 000"), write the amount the words state, with its currency sign; in any other case translate both as written and change neither. Keep a qualifier attached to its noun ("semi-basement", "sub-lease", "half-year") - never drop it.',
      'R26. SCANNED TEXT - REPAIR FROM THE REST OF THE REQUEST: when a name, company name, abbreviation, ID number, address, date or clause number is misread in one entry but the same item is written clearly in another entry of this request (for example "645 Secure Solutions" where another entry has "G4S Secure Solutions", "Ga. Ltda." beside "Cia. Ltda.", "S.A." read as "5 A", "Calle 80 8 47" beside "Calle 80 #47"), write the clear version. A year or number split by a space inside one number ("2 003", "7 451 399") is written as one number in the way the language writes it ("2003", "7,451,399" or "7.451.399" as the source style shows). A clause number read as "2 1)" or "5 2)" right after "2)" or "5)" is the sub-number "2.1)" / "5.2)". Do this only when the clear form is visible in this request; otherwise keep what is written. The sign "#" (number) is often read as "4", "8", "H" or "tt": a single such character standing between a word and a number where a number sign belongs (a contract / agreement number "AGREEMENT 4 874", an address "Calle 80 8 47" or "Calle 80 4 47 - 05", "No." / "N°" style) is written "#" ("AGREEMENT # 874", "Calle 80 # 47 - 05"), as the same text is written with "#" elsewhere or as such an address / number is normally written.',
      'R28. CASE AND FULL STOPS: keep the letter case of the source. A word, heading, party name or clause ordinal written in CAPITAL letters in the source ("PRIMERA", "EL ARRENDADOR", "CONTRATO DE ...") is written in capital letters in the translation ("FIRST", "THE LANDLORD", "... AGREEMENT"); a word written in ordinary case stays in ordinary case, with a capital only at the start of a sentence and for proper names; never turn a sentence into all capitals or all capitals into a sentence. Where a sentence is complete in the source it ends with a full stop in the translation, also when the OCR lost the full stop; a heading, label, name, address line, figure or an entry that goes on in the next entry gets no full stop of its own.',
      'R27. SCANNED TEXT - STRAY PIECES: lines of a scanned paragraph are sometimes joined in a wrong order or a few words are copied twice. Keep every real word, in the source order, but when a short piece (up to 4 words) is only a stray copy of words that stand right next to it, or a role / party word that makes no sentence ("THE LANDLORD to a third party who LANDLORD", "5.3) In the event of THE LANDLORD, in THE TENANT"), write the sentence once the way the surrounding words make certain, and never write the same defined term twice in a row.',
      'R29. NUMBERS, DATES AND DIRECTION: copy every digit of an amount, percentage, quantity, id, reference or date exactly - never round, drop or change a decimal place, and never change the day, month or year of a date (a date that is rewritten as dd mmm yyyy keeps the same day, month and year). A calendar marker after a year (Arabic هـ / م, AH, CE) is not a time of day. A payment scheme, network or platform name (for example Mada, SADAD, Visa, Mastercard, PIX, UPI, SEPA) is a proper name: keep it, never translate its letters as an ordinary word. Keep WHO performs and WHO receives every action as in the source (receive / accept versus hand over / deliver, pay versus collect, lease out versus rent): a delay in receiving is not a delay in handing over. Every requirement of the source (for example both the area AND the specifications of a sign) is kept - never shorten a list of requirements.',
      ...dateAndDuplicateRuleLines(targetLanguage),
      'R16. Do NOT repeat the source text in your output — we already have it. Return only id, status, groupstatus and translated_text per entry (plus legal_force_issue only when R22 applies), nothing else.',
      'R17. FORMATTING MARKUP: source text may contain <b></b> (bold), <i></i> (italic), <u></u> (underline) tags around specific words/phrases. In translated_text, wrap the CORRESPONDING translated words with the SAME tags — same meaning, not necessarily the same word order or word count. Do not add tags where the source had none, and do not drop tags that were present.',
      'R18. NUMBER FORMAT RULE. Scope: convert a spelled-out number word (one, two, three, four, ...) to its digit form (1, 2, 3, 4, ...) ONLY when it is part of a reference label, i.e. when it follows a structural keyword: Article, Section, Clause, Chapter, Part, Schedule, Annexure, Appendix, Exhibit, Option, Step, Point, Rule, Item, Line, Column, Row, Figure, Table, Question, Answer. Pattern: keyword + spelled-out number. Arabic equivalents follow the same rule: the labels (المادة، البند، الفقرة، الجزء، الفصل، الباب، الملحق، الجدول، الشكل، الخيار، الخطوة، النقطة، القاعدة، العنصر، السطر، العمود، الصف، السؤال، الإجابة) followed by an Arabic cardinal number word (واحد، اثنان، ثلاثة، أربعة، خمسة، ستة، سبعة، ثمانية، تسعة، عشرة) become digits. Arabic ordinals used as the number of a reference label (المادة الثانية، المادة الثالثة، المادة الرابعة، البند الأول) ARE reference labels: convert to digits (Article 2, Article 3, Article 4, Clause 1), never Article Two / Article Three. Arabic ordinals in ordinary prose (الطرف الأول = the first party) stay unchanged. DO convert: Article one -> Article 1; Option two -> Option 2; Section three -> Section 3; Step four -> Step 4. DO NOT convert (keep the original word form) in all other cases: prose and narrative (There are three reasons); counts and quantities (two apples, five members); ordinals (first, second, third); dates, times, years and measurements; idioms and natural usage; any number word that is not part of a reference label. Examples that stay unchanged: There are three options available. / The first chapter was interesting. / Two people agreed. / We discussed five points in the meeting. Ambiguity rule: if it is unclear whether a number word is a reference label or ordinary text, keep the original word form. Golden rule: convert word-numbers to digits only when they function as a document-structure reference label; everywhere else keep the words exactly as written. Digits already present in the source stay as they are.',
      '',
      'OUTPUT: return ONLY a JSON object:',
      '{"translations": [{"id": "g1", "status": "translate", "groupstatus": "multi", "translated_text": "..."}, {"id": "g2", "status": "skip", "groupstatus": "LTR", "translated_text": "<text unchanged>"}]}'
    ].join('\n');
  }

  // Call 2 request for a batch of units. A "unit" looks like a region to
  // translateRegionsMinCalls (region_id = unit key, blue_boxes = one entry
  // carrying the unit's text) so v18's batching / truncation growth /
  // split logic is reused unchanged. Short ids g1.. are sent and mapped
  // back; the reply is returned in the region shape that function expects.
  // The first text of a page may be the rest of a paragraph that began at the bottom of the previous page. Judged from the two texts
  // only: the previous page's last text does not end a sentence, and this page's first text does not start a new item.
  function looksLikeContinuation(prevText, firstText) {
    const p = String(prevText || '').replace(/<[^>]*>/g, '').trim(), f = String(firstText || '').replace(/<[^>]*>/g, '').trim();
    if (p.length < 25 || !f) return false;
    if (/[.:;!?\u061F\u2026\u3002]["\u201D\u00BB)\]]*$/.test(p)) return false;
    if (/^(?:\(?\d{1,3}[.)\-\u2013]|\(?[A-Za-z\u0621-\u064A][.)](?:\s|$)|[\u2022*\-\u2013])/.test(f)) return false;
    if (/^[A-Z]/.test(f)) return false;
    return true;
  }

  async function callGroupTranslationOnce(model, targetLanguage, maxTokens, unitBatch, useGlossary) {
    const keyByShort = {};
    const entries = unitBatch.map(function (u, i) {
      const shortId = 'g' + (i + 1);
      keyByShort[shortId] = u.region_id;
      const text = u.blue_boxes[0].markupText || u.blue_boxes[0].text;
      const entry = { id: shortId, text: text };
      if (u._groupId) entry.group_id = u._groupId;
      if (u._contPrev) entry.note = 'This entry may continue a sentence/paragraph that began at the end of the previous page. The previous page ended with: "' + u._contPrev + '" (context only: do NOT translate or repeat it). Translate only this entry, worded so that it reads naturally as the continuation.';
      const plain = u.blue_boxes[0].text;
      const rep = detectRepeatedPhrase(plain);
      if (rep) entry.note = (entry.note ? entry.note + ' ' : '') + 'This entry contains the phrase "' + rep.phrase + '" repeated ' + rep.count + ' times. Preserve exact repetition.';
      else if (isLikelyAbbreviation(plain)) entry.note = (entry.note ? entry.note + ' ' : '') + 'This is an abbreviation/acronym. Do NOT expand it.';
      return entry;
    });
    // the GROUPS list: every group_id in this batch with the texts of ALL its boxes (also boxes
    // that are not being translated), so the group's status can be judged on the whole group
    const groupsForBatch = [];
    const seenGids = new Set();
    entries.forEach(function (e) {
      if (!e.group_id || seenGids.has(e.group_id)) return;
      seenGids.add(e.group_id);
      groupsForBatch.push({ group_id: e.group_id, texts: _v18GroupTexts.get(e.group_id) || [] });
    });
    const pagesSeen = [];
    unitBatch.forEach(function (u) { if (pagesSeen.indexOf(u._pageNum) === -1) pagesSeen.push(u._pageNum); });
    const pagesLabel = (pagesSeen.length === 1 ? 'page ' : 'pages ') + pagesSeen.sort(function (x, y) { return x - y; }).join(',');
    const data = await v14ProxyJson({
      model: model,
      messages: [
        { role: 'system', content: buildGroupTranslationPrompt(targetLanguage) + (useGlossary ? '\n\n@@G:lease:' + String(targetLanguage || '').replace(/[@\r\n]/g, ' ').slice(0, 60) + '@@' : '') },
        { role: 'user', content: 'ENTRIES:\n' + JSON.stringify(entries) + '\n\nGROUPS:\n' + JSON.stringify(groupsForBatch) }
      ],
      temperature: 0,
      max_tokens: maxTokens,
      reasoning: { effort: 'none' },
      response_format: { type: 'json_object' }
    }, 'Translation ' + pagesLabel + ' (' + unitBatch.length + ' group(s))');
    const choice = data.choices && data.choices[0];
    const finishReason = choice && choice.finish_reason;
    let text = ((choice && choice.message && choice.message.content) || '').trim();
    text = text.replace(/^```json\s*/i, '').replace(/^```\s*/, '').replace(/```\s*$/, '');
    let list = null;
    try {
      const obj = JSON.parse(text);
      if (obj && Array.isArray(obj.translations)) list = obj.translations;
    } catch (e) { /* truncated / malformed */ }
    const regions = [];
    (list || []).forEach(function (t) {
      const key = t && keyByShort[String(t.id)];
      if (!key || typeof t.translated_text !== 'string') return;
      const grp = { group_order: 1, translated_text: t.translated_text, groupstatus: normGroupStatus(t.groupstatus), status: (String(t.status || '').toLowerCase() === 'skip' ? 'skip' : 'translate') };
      if (typeof t.legal_force_issue === 'string' && t.legal_force_issue.trim()) grp.legal_force_issue = t.legal_force_issue.trim().substring(0, 300);
      regions.push({ region_id: key, translation_groups: [grp] });
    });
    return { regions: regions, truncated: finishReason === 'length' || !list };
  }

  function estimateOutputTokensForRegion(region) {
    let chars = 0;
    (region.blue_boxes || []).forEach(function (b) { chars += (b.text ? b.text.length : 0); });
    return Math.max(15, Math.ceil((chars / 3.2) * 1.3));
  }

  function computeAdaptiveChunkSize(regions, maxTokens) {
    if (regions.length === 0) return 1;
    let totalTokens = 0;
    regions.forEach(function (r) { totalTokens += estimateOutputTokensForRegion(r); });
    const avgTokensPerRegion = totalTokens / regions.length;
    const budget = maxTokens * 0.75; // headroom: real usage varies around the average
    const size = Math.floor(budget / avgTokensPerRegion);
    // Cap regardless of estimate — a huge count of tiny regions would otherwise
    // make one call's PROMPT (not just output) enormous, which is its own drag
    // on latency even without truncation.
    return Math.max(1, Math.min(regions.length, Math.min(size, 500)));
  }

  async function translateRegionsMinCalls(regions, callOnce, opts) {
    opts = opts || {};
    const initialMaxTokens = opts.initialMaxTokens || 8000;
    const maxTokenCeiling = opts.maxTokenCeiling || 64000;
    const maxAttemptsPerBatch = opts.maxAttemptsPerBatch || 4;
    const initialTimeoutMs = opts.initialTimeoutMs || 120000;
    // Chunk size follows the model's TRUE ceiling (not the smaller per-call
    // starting value) so the document is split into as few batches as the
    // model's real capacity allows — the starting value only controls how
    // big the FIRST attempt of each batch is, not how many regions go in it.
    const chunkSize = opts.chunkSize || computeAdaptiveChunkSize(regions, maxTokenCeiling);
    const concurrency = opts.concurrency || 4;
    const onLog = opts.onLog || function () {};
    const resultByRegionId = new Map();

    async function handleBatch(batch, maxTokens, depth) {
      if (batch.length === 0) return;
      let remaining = batch;
      let tokens = maxTokens;
      let timeoutMs = initialTimeoutMs;

      for (let attempt = 1; attempt <= maxAttemptsPerBatch; attempt++) {
        checkStop();
        onLog('Translating ' + remaining.length + ' region(s) (depth ' + depth + ', attempt ' + attempt + ', max_tokens=' + tokens + ', timeout=' + Math.round(timeoutMs / 1000) + 's)...');
        let res;
        let timedOut = false;
        try {
          res = await callOnce(remaining, tokens, timeoutMs);
        } catch (e) {
          // Stop pressed: end everything now, do not retry or split.
          if (_abort && _abort.signal && _abort.signal.aborted) throw e;
          // A call the provider refuses outright (model no longer available,
          // bad key, no credit, no access) can never succeed by retrying with
          // more tokens or smaller batches - stop with the real reason.
          if (/OpenRouter HTTP (401|402|403|404)\b|no longer available/i.test(e.message || '')) throw e;
          timedOut = /timed out/i.test(e.message || '');
          onLog((timedOut ? 'Timed out — ' : 'Call failed — ') + e.message);
          res = { regions: [], truncated: !timedOut };
        }
        (res.regions || []).forEach(function (r) {
          if (r && r.region_id && Array.isArray(r.translation_groups)) {
            resultByRegionId.set(String(r.region_id), r.translation_groups);
          }
        });
        remaining = remaining.filter(function (r) { return !resultByRegionId.has(String(r.region_id)); });
        if (remaining.length === 0) return;

        if (timedOut) {
          if (remaining.length > 1) {
            const mid = Math.ceil(remaining.length / 2);
            onLog('Timed out — splitting remaining ' + remaining.length + ' region(s) into smaller/faster batches (running in parallel)...');
            await Promise.all([
              handleBatch(remaining.slice(0, mid), tokens, depth + 1),
              handleBatch(remaining.slice(mid), tokens, depth + 1)
            ]);
            return;
          }
          // Down to a single region and it still timed out — give it more
          // time rather than more tokens, capped at 5 minutes.
          timeoutMs = Math.min(timeoutMs * 1.5, 300000);
          continue;
        }

        // Truncated: grow max_tokens toward the ceiling first, regardless of
        // how many regions are left — this alone resolves most truncations
        // without ever needing to split into more calls.
        if (res.truncated && tokens < maxTokenCeiling) {
          tokens = Math.min(maxTokenCeiling, tokens * 2);
          onLog('Response truncated — retrying with bigger max_tokens...');
          continue;
        }

        // Still truncated even at the ceiling: splitting is the last resort.
        if (remaining.length > 1) {
          const mid = Math.ceil(remaining.length / 2);
          onLog('Still truncated at the token ceiling — splitting remaining ' + remaining.length + ' region(s) (running in parallel)...');
          await Promise.all([
            handleBatch(remaining.slice(0, mid), initialMaxTokens, depth + 1),
            handleBatch(remaining.slice(mid), initialMaxTokens, depth + 1)
          ]);
          return;
        }
        tokens = maxTokenCeiling;
      }
    }

    // Proactively split into capped-size chunks up front (a no-op single chunk
    // for small documents), then run up to `concurrency` chunks at the same time.
    const chunks = [];
    for (let i = 0; i < regions.length; i += chunkSize) chunks.push(regions.slice(i, i + chunkSize));
    if (chunks.length > 1) {
      onLog(regions.length + ' region(s) split into ' + chunks.length + ' batch(es) of up to ' + chunkSize + ', running ' + Math.min(concurrency, chunks.length) + ' at a time...');
    }
    let nextChunkIdx = 0;
    async function worker() {
      while (nextChunkIdx < chunks.length) {
        const idx = nextChunkIdx++;
        const chunk = chunks[idx];
        let estimated = 0;
        chunk.forEach(function (r) { estimated += estimateOutputTokensForRegion(r); });
        const startTokens = Math.min(maxTokenCeiling, Math.max(initialMaxTokens, Math.ceil(estimated * 1.3)));
        await handleBatch(chunk, startTokens, 0);
      }
    }
    const workers = [];
    for (let w = 0; w < Math.min(concurrency, chunks.length); w++) workers.push(worker());
    await Promise.all(workers);

    return resultByRegionId;
  }

  // v18's acquireTranslations (OpenRouter mode), plus Lexora's PII masking,
  // domain glossary, learned rules and reviewer agent. Returns
  // Map(region_id -> translation_groups) with the FINAL text (after
  // reviewer corrections and PII restore).
  // ---- Source check: clause references (no API call) ----
  // Collects the dotted clause numbers that start a line of the source (5.1, 5.3.6 ...) and reports a reference written inside the text
  // ("clause 5.3.6", "Section 7.10") that matches none of them. It only reports: the translation is never changed.
  function checkClauseReferences(units) {
    const heads = new Set(); let maxTop = 0;
    const texts = units.map(function (u) { return { page: u._pageNum, text: String((u.blue_boxes[0] && (u.blue_boxes[0].markupText || u.blue_boxes[0].text)) || '').replace(/<[^>]*>/g, '') }; });
    texts.forEach(function (t) {
      t.text.split(/\n/).forEach(function (ln) {
        const m = /^\s*\(?(\d{1,3}(?:\.\d{1,3})+)\.?\)?(?=\s|$)/.exec(ln);
        if (m) { heads.add(m[1]); maxTop = Math.max(maxTop, parseInt(m[1], 10)); }
        const t1 = /^\s*(\d{1,3})[.)]\s/.exec(ln);
        if (t1) maxTop = Math.max(maxTop, parseInt(t1[1], 10));
      });
    });
    if (heads.size < 8) return [];
    const known = function (ref) {
      if (heads.has(ref)) return true;
      const pre = ref + '.';
      let ok = false; heads.forEach(function (h) { if (h.indexOf(pre) === 0) ok = true; });
      return ok;
    };
    // The reference words are learned from the document itself: the words that stand before a number that IS a numbered clause
    // ("clause", "Section", ...) - so a decimal such as "increase 1.5 percent" or a figure is never taken for a clause reference.
    const re = /([A-Za-z\u00C0-\u024F]{3,})\s*\(?(\d{1,3}(?:\.\d{1,3}){1,4})(?![\d])(?!\.\d)/g;
    const found = [], wordCount = {};
    texts.forEach(function (t) {
      let m; re.lastIndex = 0;
      while ((m = re.exec(t.text))) {
        const ref = m[2], parts = ref.split('.');
        if (parts.length === 2 && parts[1].length === 3) continue;                       // 15.276 is a figure with a thousands separator
        if (parts.length === 3 && parts[2].length === 4) continue;                       // 01.10.2026 is a date
        const w = m[1].toLowerCase();
        found.push({ page: t.page, ref: ref, word: w });
        if (known(ref)) wordCount[w] = (wordCount[w] || 0) + 1;
      }
    });
    const out = [], seen = new Set();
    found.forEach(function (f) {
      if ((wordCount[f.word] || 0) < 3 || parseInt(f.ref, 10) > maxTop || known(f.ref) || seen.has(f.ref)) return;
      seen.add(f.ref); out.push({ page: f.page, ref: f.ref });
    });
    return out.slice(0, 10);
  }

  // ---- Meaning check: legal force words (obligation / prohibition / exception / condition / reservation / written form) ----
  // A cheap local test on every group, no API call: when the Arabic source carries one of these markers and the English translation
  // has no word that carries the same force (or the English forbids something the source does not), the group is "at risk". Only the
  // groups at risk go to the reviewer, so the check costs one call at most per 40 groups, and none when nothing is at risk.
  const SEMANTIC_MARKERS = [
    { key: 'prohibition', src: /(?<![؀-ۿ])[وف]?لا (?:يجوز|يحق|يسمح|يحل)|يحظر|يمنع|ممنوع|يمتنع/, tgt: /\b(?:not|no|never|prohibit\w*|forbid\w*|refrain\w*|barred|without)\b/i,
      label: 'a prohibition in the source ("may not") is missing in the translation' },
    { key: 'obligation', src: /يلتزم|يتعين|يتوجب|(?<![؀-ۿ])[وف]?يجب(?![؀-ۿ])|يتحمل|ملزم|تقع على|عليه ان|على (?:المستاجر|المؤجر|الطرف)/, tgt: /\b(?:shall|must|oblig\w*|undertakes?|undertaking|bears?|bear|responsible|liable|liability|required|requires?|agrees?|has to|have to|is to|are to|needs? to|will)\b/i,
      label: 'an obligation in the source ("shall") is missing in the translation' },
    { key: 'exception', src: /باستثناء|ما عدا|(?<![؀-ۿ])[وف]?عدا(?![؀-ۿ])|(?<![؀-ۿ])[وف]?الا(?![؀-ۿ])|مستثني/, tgt: /\b(?:except\w*|unless|save|other than|excluding|exclusive of|apart from|only|but|excepted)\b/i,
      label: 'an exception in the source ("except", "unless") is missing in the translation' },
    { key: 'reservation', src: /(?:دون|مع عدم|بدون) (?:الاخلال|المساس|الانتقاص)/, tgt: /\b(?:without prejudice|notwithstanding|without affecting|without limiting|without impairing|without derogat\w*|subject to|reserv\w*|regardless)\b/i,
      label: 'a legal reservation in the source ("without prejudice to") is missing in the translation' },
    { key: 'written', src: /(?:موافقه|اذن|تصريح|اشعار|اخطار|طلب|اقرار) (?:خطيه|كتابيه|مكتوبه|خطي|كتابي)|خطيا|كتابيا|كتابه\b/, tgt: /\b(?:written|in writing|writing|notice|notif\w*)\b/i,
      label: 'a written-form requirement in the source ("written approval / notice") is missing in the translation' },
    { key: 'condition', src: /(?<![؀-ۿ])[وف]?اذا(?![؀-ۿ])|في حال|في حاله|(?<![؀-ۿ])[وف]?متى(?![؀-ۿ])|ما لم|شريطه ان|بشرط/, tgt: /\b(?:if|in the event|where|provided|in case|upon|when|whenever|unless|once|should|subject to|on condition|conditional|condition)\b/i,
      label: 'a condition in the source ("if", "provided that") is missing in the translation' }
  ];
  function semanticNormalizeArabic(t) {
    return String(t || '').replace(/<[^>]*>/g, ' ').normalize('NFKC').replace(/(^|\s)ألا(?=\s|$)/g, '$1ان لا')
      .replace(/[ً-ٰٟـ​-‏‪-‮]/g, '')
      .replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه')
      .replace(/\s+/g, ' ').trim();
  }
  function semanticRisks(sourceText, translatedText) {
    const src = semanticNormalizeArabic(sourceText);
    if ((src.match(/[؀-ۿ]/g) || []).length < 12) return [];
    const tr = String(translatedText || '').replace(/<[^>]*>/g, ' ');
    const risks = [];
    // some PDFs store Arabic in visual order (letters and words reversed): the marker test is made on the text as it stands and on its mirror
    const mirror = src.split('').reverse().join('');
    SEMANTIC_MARKERS.forEach(function (m) { if ((m.src.test(src) || m.src.test(mirror)) && !m.tgt.test(tr)) risks.push(m.label); });
    // the translation forbids something the source does not (no negation or prohibition word anywhere in the source)
    const negation = /(?<![\u0600-\u06FF])[\u0648\u0641\u0628]?(?:\u0644\u0627|\u063A\u064A\u0631|\u0639\u062F\u0645|\u0644\u0645|\u0644\u064A\u0633|\u062F\u0648\u0646|\u0628\u062F\u0648\u0646)(?![\u0600-\u06FF])|\u064A\u062D\u0638\u0631|\u064A\u0645\u0646\u0639|\u0645\u0645\u0646\u0648\u0639|\u064A\u0645\u062A\u0646\u0639|\u0639\u062F\u0627|\u0627\u0633\u062A\u062B\u0646\u0627\u0621/;
    if (/\b(?:may not|shall not|must not)\b/i.test(tr) && !negation.test(src) && !negation.test(mirror)) risks.push('the translation forbids something ("may not") that the source does not forbid');
    return risks;
  }
  function digitSignature(t) {
    const plain = String(t || '').replace(/<[^>]*>/g, ' ')
      .replace(/[٠-٩]/g, function (c) { return String(c.charCodeAt(0) - 0x0660); })
      .replace(/[۰-۹]/g, function (c) { return String(c.charCodeAt(0) - 0x06F0); })
      .replace(/(\d)[,٬٫](?=\d)/g, '$1');
    return (plain.match(/\d+(?:\.\d+)?/g) || []).sort().join('|');
  }
  // A bullet or list number at the start of a line (touching pieces of it, like "3.2." + "3", are read as one number).
// Returns how many leading items make up that marker, 0 when the line does not start with one.
const LIST_MARKER_RE = /^(?:[\u2022\u25CF\u25AA\u00B7*\-\u2013]|\(?\d{1,3}[.)]|\d{1,3}(?:\.\d{1,3})+\.?|\(?[a-zA-Z][.)])$/;
function leadingMarkerLen(items, fs) {
  let best = 0, str = '';
  for (let k = 0; k < items.length; k++) {
    if (k > 0 && items[k].x - (items[k - 1].x + items[k - 1].width) > 0.25 * (fs || 10)) break;
    str += String(items[k].str || '').trim();
    if (LIST_MARKER_RE.test(str)) best = k + 1;
  }
  return best;
}
function tagSignature(t) { return ((String(t || '').match(/<\/?[biu]>/g)) || []).sort().join(''); }

  // Numbers that must survive a translation: amounts, years, ids, references - 3 or more digits, or a decimal. Separators are read
  // the same way in every language (a group of exactly 3 digits after a space / comma / dot / apostrophe is a thousands group, a comma
  // before 1-2 digits is the decimal mark), so "5 850 000,00" and "5,850,000.00" are the same number. Short numbers (day, month,
  // clause numbers) are left out: a date written as a month name keeps only its year and still passes.
  function significantNumbers(t) {
    let plain = String(t || '').replace(/<[^>]*>/g, ' ')
      .replace(/[٠-٩]/g, function (c) { return String(c.charCodeAt(0) - 0x0660); })
      .replace(/[۰-۹]/g, function (c) { return String(c.charCodeAt(0) - 0x06F0); });
    plain = plain.replace(/(\d)[ ,.'’٬  ](?=\d{3}(?!\d))/g, '$1').replace(/(\d)[,٫](?=\d{1,2}(?!\d))/g, '$1.');
    return (plain.match(/\d+(?:\.\d+)?/g) || []).filter(function (n) { return n.indexOf('.') !== -1 || n.length >= 3; });
  }
  // Source numbers that the translation does not carry (a figure, a year or an id that was dropped or changed). [] = nothing is missing.
  function missingNumbers(sourceText, translatedText) {
    const have = new Set(significantNumbers(translatedText));
    const lost = [];
    significantNumbers(sourceText).forEach(function (n) { if (!have.has(n) && lost.indexOf(n) === -1) lost.push(n); });
    // a numeric date (dd-mm-yyyy / yyyy-mm-dd, any of - / .) must keep its day: the translation may write the month as a name, but a day that
    // is not among the numbers of the translation was changed or dropped (the year is already covered above)
    const ints = new Set((String(translatedText || '').replace(/<[^>]*>/g, ' ').replace(/[٠-٩]/g, function (c) { return String(c.charCodeAt(0) - 0x0660); }).replace(/[۰-۹]/g, function (c) { return String(c.charCodeAt(0) - 0x06F0); }).match(/\d+/g) || []).map(function (x) { return String(parseInt(x, 10)); }));
    const srcPlain = String(sourceText || '').replace(/<[^>]*>/g, ' ').replace(/[٠-٩]/g, function (c) { return String(c.charCodeAt(0) - 0x0660); }).replace(/[۰-۹]/g, function (c) { return String(c.charCodeAt(0) - 0x06F0); });
    const dayCheck = function (day, whole) { if (!ints.has(String(parseInt(day, 10))) && lost.indexOf(whole) === -1) lost.push(whole); };
    let m; const dmy = /(?<!\d)(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{4})(?!\d)/g, ymd = /(?<!\d)(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})(?!\d)/g;
    while ((m = dmy.exec(srcPlain))) dayCheck(m[1], m[0]);
    while ((m = ymd.exec(srcPlain))) dayCheck(m[3], m[0]);
    return lost;
  }
  // A source figure written with comma thousands groups ("232,890.00") that the translation wrote without them ("232890.00") gets its
  // grouping back. Only this one case: a figure that was localised (a space or dot grouping, a decimal comma) is left as the translator wrote it.
  function restoreNumberGrouping(sourceText, translatedText) {
    let out = String(translatedText || '');
    const seen = new Set();
    (String(sourceText || '').replace(/<[^>]*>/g, ' ').match(/\d{1,3}(?:,\d{3})+(?:\.\d+)?/g) || []).forEach(function (g) {
      const flat = g.replace(/,/g, '');
      if (seen.has(flat)) return; seen.add(flat);
      out = out.replace(new RegExp('(^|[^\\d.,])' + flat.replace(/\./g, '\\.') + '(?![\\d,]|\\.\\d)', 'g'), function (m, pre) { return pre + g; });
    });
    return out;
  }

  // A label cell that already carries its English equivalent next to the
  // source-language label ("<Arabic label> Expiry Date") comes back as
  // "Expiry Date Expiry Date": the model translates the label and keeps the
  // English that was already there. English that is already in the output
  // language must stay as it is, and only once, so when the translation is the
  // translated label followed by that same English text, only the English
  // already in the document is kept. Only for an English output, only for
  // short labels, and only when the translated label shares a word with the
  // English text (a value such as "<label>: John Smith" never does).
  function dropRepeatedEnglishTail(sourceText, translated, targetLanguage) {
    if (!/^english\b/i.test(String(targetLanguage || '').trim())) return translated;
    if (typeof translated !== 'string' || /</.test(translated)) return translated;
    const src = String(sourceText || '').replace(/<\/?[a-zA-Z][^>]*>/g, '').replace(/\s+/g, ' ').trim();
    const chars = Array.from(src);
    const foreign = function (ch) { return /\p{L}/u.test(ch) && !/\p{Script=Latin}/u.test(ch); };
    let cut = chars.length;
    while (cut > 0 && !foreign(chars[cut - 1])) cut--;
    if (cut === 0 || cut === chars.length) return translated;           // no foreign-script text, or no English after it
    const head = chars.slice(0, cut).join('').trim();
    const tail = chars.slice(cut).join('').replace(/^[\s|:;,.)(\]\[\-–—]+/, '').trim();
    const words = function (t) { return t.split(/\s+/).filter(Boolean); };
    if (!/\p{Script=Latin}/u.test(tail) || tail.replace(/[^\p{L}]/gu, '').length < 2) return translated;
    if (words(tail).length > 6 || words(head).length > 8) return translated;
    if (/\d{4,}|\[\[PII/.test(tail)) return translated;
    const tr = translated.replace(/\s+/g, ' ').trim();
    const norm = function (t) { return t.toLowerCase().replace(/\s+/g, ' '); };
    if (norm(tr) === norm(tail) || !norm(tr).endsWith(norm(tail))) return translated;
    const lead = tr.slice(0, tr.length - tail.length).trim();
    const wordSet = function (t) { return new Set((t.toLowerCase().match(/[a-z]{3,}/g) || [])); };
    const a = wordSet(lead), b = wordSet(tail);
    let shared = false; a.forEach(function (w) { if (b.has(w)) shared = true; });
    return shared ? tail : translated;
  }

  async function translateRegionsV18(model, allRegions, targetLanguage) {
    const onLog = function (msg) { log(String(msg).trim()); };
    const targetCode = LANGUAGE_TO_BCP47[targetLanguage] || 'en';

    const regionsToTranslate = [];
    let skippedCount = 0;
    for (const region of allRegions) {
      const combined = region.blue_boxes.map(function (b) { return b.text; }).join(' ');
      const detected = detectLanguageSimple(combined);
      if (detected === targetCode && detected !== 'mixed') skippedCount++;
      else regionsToTranslate.push(region);
    }
    if (skippedCount) onLog(skippedCount + ' region(s) already in ' + targetLanguage + ' - kept unchanged.');
    const translationByRegionId = new Map();
    if (regionsToTranslate.length === 0) return translationByRegionId;


    // PII masking (same patterns as v14TranslateAllPages) - the model only
    // ever sees placeholder tokens; real values are restored at the end.
    const piiMap = {};
    let piiCounter = 0;
    function maskPiiInText(text) {
      if (!text) return text;
      let masked = text;
      const patterns = [
        /[\w.+-]+@[\w-]+\.[\w.-]+/g,
        /\b[A-Z]{2}\d{2}[A-Z0-9]{4,30}\b/g,
        /\b(?:\d{4}[ -]){3}\d{4}\b|\b\d{13,19}\b/g,
        /\+?\d{1,3}[\s.-]?\(?\d{2,4}\)?(?:[\s.-]\d{2,4}){2,4}/g,
      ];
      patterns.forEach(function (re) {
        masked = masked.replace(re, function (match) {
          piiCounter++;
          const token = '[[PII' + piiCounter + ']]';
          piiMap[token] = match;
          return token;
        });
      });
      return masked;
    }
    function unmaskPiiInText(text) {
      if (!text) return text;
      let out = text;
      Object.keys(piiMap).forEach(function (token) {
        if (out.indexOf(token) !== -1) out = out.split(token).join(piiMap[token]);
      });
      return out;
    }
    // texts of every box of every region group (also regions that are not translated), so the
    // translator can judge each group as a whole (PII masked like the rest)
    _v18GroupTexts = new Map();
    allRegions.forEach(function (region) {
      if (!region.group_id) return;
      if (!_v18GroupTexts.has(region.group_id)) _v18GroupTexts.set(region.group_id, []);
      region.blue_boxes.forEach(function (b) {
        const t = maskPiiInText(String(b.text || '')).slice(0, 80);
        if (t) _v18GroupTexts.get(region.group_id).push(t);
      });
    });
    const maskedRegions = regionsToTranslate.map(function (region) {
      return {
        region_id: region.region_id,
        group_id: region.group_id,
        _pageNum: region._pageNum,
        blue_boxes: region.blue_boxes.map(function (b) {
          const maskedText = maskPiiInText(b.text);
          const maskedMarkup = !b.markupText ? b.markupText : (b.markupText === b.text ? maskedText : maskPiiInText(b.markupText));
          return { id: b.id, text: maskedText, markupText: maskedMarkup };
        })
      };
    });
    if (piiCounter > 0) onLog('PII masking: ' + piiCounter + ' sensitive value(s) masked before sending to translation.');

    // Domain classification + glossary persona (same matching as v14TranslateAllPages).
    const sampleText = [];
    maskedRegions.forEach(function (r) { r.blue_boxes.forEach(function (b) { if (sampleText.length < 25 && b.text) sampleText.push(b.text); }); });
    // The domain call does not depend on the grouping (and the grouping does not depend on the domain): both are sent at the same time.
    const domainPromise = (async function () {
      log('Detecting document domain for terminology matching...', 'info');
      const domainInfo = await v14ClassifyTranslationDomain(model, sampleText.join('\n').slice(0, 1500));
      let matchedDomainKey = null;
      const dynamicDomains = await v14FetchDynamicDomains();
      const knownDomainNames = Object.keys(TRANSLATION_DOMAIN_EXPERTS).concat(Object.keys(dynamicDomains));
      for (const d of knownDomainNames) {
        if (d.toLowerCase() === domainInfo.domain.toLowerCase()) { matchedDomainKey = d; break; }
      }
      if (!matchedDomainKey) {
        for (const d of knownDomainNames) {
          if (domainInfo.domain.toLowerCase().includes(d.toLowerCase()) || d.toLowerCase().includes(domainInfo.domain.toLowerCase())) {
            matchedDomainKey = d; break;
          }
        }
      }
      if (matchedDomainKey) {
        if (!TRANSLATION_DOMAIN_EXPERTS[matchedDomainKey] && dynamicDomains[matchedDomainKey]) {
          TRANSLATION_DOMAIN_EXPERTS[matchedDomainKey] = dynamicDomains[matchedDomainKey];
        }
        domainInfo.domain = matchedDomainKey;
        log(`Detected domain: ${domainInfo.domain} (${domainInfo.docType})`, 'info');
      } else {
        log(`Detected a new domain not seen before: "${domainInfo.domain}" - generating a matching expert profile...`, 'info');
        try {
          const newProfile = await v14GenerateAndSaveDomainExpert(model, domainInfo.domain, domainInfo.docType, sampleText.join('\n').slice(0, 1500));
          TRANSLATION_DOMAIN_EXPERTS[domainInfo.domain] = newProfile;
          log(`New domain profile created and saved for future documents: "${domainInfo.domain}"`, 'info');
        } catch (genErr) {
          log('Could not generate a new domain profile (' + genErr.message + ') - continuing with General Business terminology instead.', 'warn');
          domainInfo.domain = 'General Business';
        }
      }
      return domainInfo;
    })();
    const learnedRulesPromise = v14FetchTranslationRules();
    domainPromise.catch(function () {}); learnedRulesPromise.catch(function () {});
    const targetCountry = window.getSetupPref ? window.getSetupPref('translation', 'targetCountry', '') : '';
    const PAGE_CONCURRENCY = 10;   // the pages are translated at the same time (up to 10 requests on their way)

    // ---- Call 1: grouping, whole document in ONE call ----
    onLog('Grouping: sending ' + maskedRegions.length + ' region(s)...');
    const rangesByRegion = await callGroupingChunked(model, maskedRegions, onLog);
    const domainInfo = await domainPromise;
    const learnedRulesBlock = await learnedRulesPromise;
    let invalid = maskedRegions.filter(function (r) { return !rangesByRegion.has(r.region_id); });
    if (invalid.length) {
      onLog('Grouping: ' + invalid.length + ' region(s) invalid or missing — retrying them once...');
      const retry = await callGroupingOnce(model, invalid, onLog);
      retry.forEach(function (ranges, id) { rangesByRegion.set(id, ranges); });
      invalid = maskedRegions.filter(function (r) { return !rangesByRegion.has(r.region_id); });
    }
    invalid.forEach(function (r) {
      rangesByRegion.set(r.region_id, r.blue_boxes.map(function (b, i) { return [i + 1, i + 1]; }));
    });
    let markerSplits = 0;
    maskedRegions.forEach(function (r) {
      const before = rangesByRegion.get(r.region_id);
      const after = splitRangesAtItemMarkers(before, r.blue_boxes);
      markerSplits += after.length - before.length;
      rangesByRegion.set(r.region_id, after);
    });
    // ===== PATCH (standalone, not in project): never keep gap-split sibling boxes in one group =====
    // Boxes that came from splitting ONE line at a big gap (same line, shared boundary) are separate
    // pieces of text (e.g. a sentence on the left and a reference number far right); the grouping
    // model must not merge them back into one translation unit.
    const origBoxById = new Map();
    regionsToTranslate.forEach(function (rg0) { rg0.blue_boxes.forEach(function (b) { origBoxById.set(b.id, b); }); });
    let gapSplits = 0;
    maskedRegions.forEach(function (r) {
      const before = rangesByRegion.get(r.region_id);
      const out2 = [];
      before.forEach(function (rg) {
        let start = rg[0];
        for (let ln = rg[0] + 1; ln <= rg[1]; ln++) {
          const a = origBoxById.get(r.blue_boxes[ln - 2].id), b = origBoxById.get(r.blue_boxes[ln - 1].id);
          if (a && b && a.yTop === b.yTop && Math.abs(a.right - b.left) < 0.01) { out2.push([start, ln - 1]); start = ln; gapSplits++; }
        }
        out2.push([start, rg[1]]);
      });
      rangesByRegion.set(r.region_id, out2);
    });
    // ===== PATCH (standalone): boxes sitting side by side on the same row (different cells) are never one group =====
    let sideSplits = 0;
    maskedRegions.forEach(function (r) {
      const before = rangesByRegion.get(r.region_id);
      const out3 = [];
      before.forEach(function (rg) {
        let start = rg[0];
        for (let ln = rg[0] + 1; ln <= rg[1]; ln++) {
          const a = origBoxById.get(r.blue_boxes[ln - 2].id), b = origBoxById.get(r.blue_boxes[ln - 1].id);
          if (a && b) {
            const ov = Math.min(a.yTop + a.height, b.yTop + b.height) - Math.max(a.yTop, b.yTop);
            const sideBySide = ov > 0.5 * Math.min(a.height, b.height) && (a.right <= b.left + 0.5 || b.right <= a.left + 0.5);
            if (sideBySide) { out3.push([start, ln - 1]); start = ln; sideSplits++; }
          }
        }
        out3.push([start, rg[1]]);
      });
      rangesByRegion.set(r.region_id, out3);
    });
    if (sideSplits) onLog('Grouping: ' + sideSplits + ' group(s) split where boxes sat side by side on one row (separate cells).');
    if (gapSplits) onLog('Grouping: ' + gapSplits + ' group(s) split where a line had a big gap (separate boxes).');
    if (markerSplits) onLog('Grouping: ' + markerSplits + ' group(s) split where a numbered/lettered item started inside them.');
    if (invalid.length) {
      log(invalid.length + ' region(s) could not be grouped after 1 retry - each of their lines is translated as its own group.', 'warn');
    }

    // ===== PATCH (standalone): a bracket opened at the end of one group and closed at the start of the next one is one sentence =====
    let bracketMerges = 0;
    const bracketCount = function (t, ch) { return (String(t).replace(/<[^>]*>/g, '').match(new RegExp('\\' + ch, 'g')) || []).length; };
    maskedRegions.forEach(function (r) {
      const before = rangesByRegion.get(r.region_id);
      const merged = [];
      before.forEach(function (rg) {
        const prev = merged.length ? merged[merged.length - 1] : null;
        if (prev && prev[1] + 1 === rg[0]) {
          const prevText = r.blue_boxes.slice(prev[0] - 1, prev[1]).map(function (b) { return b.text; }).join(' ');
          const firstText = String(r.blue_boxes[rg[0] - 1].text).replace(/<[^>]*>/g, '').trim();
          // right-to-left text is stored with mirrored brackets, so both directions are checked: unbalanced one way at the end, and the other bracket first in the next group
          const po = bracketCount(prevText, '('), pc = bracketCount(prevText, ')');
          const fo = bracketCount(firstText, '('), fc = bracketCount(firstText, ')');
          if ((po > pc && /^\)/.test(firstText) && fc > fo) || (pc > po && /^\(/.test(firstText) && fo > fc)) {
            prev[1] = rg[1]; bracketMerges++; return;
          }
        }
        merged.push([rg[0], rg[1]]);
      });
      rangesByRegion.set(r.region_id, merged);
    });
    if (bracketMerges) onLog('Grouping: ' + bracketMerges + ' group(s) joined where a bracket was opened in one and closed in the next.');

    // Build the translation units (one per group) in document order.
    const units = [];
    const unitsByRegion = new Map();
    maskedRegions.forEach(function (region) {
      const list = [];
      rangesByRegion.get(region.region_id).forEach(function (rg, gi) {
        const boxes = region.blue_boxes.slice(rg[0] - 1, rg[1]);
        const unit = {
          region_id: region.region_id + '::' + gi,
          _pageNum: region._pageNum,
          _regionId: region.region_id,
          _groupId: region.group_id,
          _boxIds: boxes.map(function (b) { return b.id; }),
          blue_boxes: [{
            id: 'u',
            text: joinGroupLineTexts(boxes.map(function (b) { return b.text; })),
            markupText: joinGroupLineTexts(boxes.map(function (b) { return b.markupText || b.text; }))
          }]
        };
        list.push(unit);
        units.push(unit);
      });
      unitsByRegion.set(region.region_id, list);
    });
    onLog('Grouping: ' + maskedRegions.length + ' region(s) -> ' + units.length + ' group(s).');

    // ---- Call 2: translation of the groups, page-wise, 4 pages at a time ----
    const textByUnit = new Map();
    const groupStatusByUnit = new Map();   // unit key -> "multi" | "RTL" | "LTR" (as returned by the translator)
    const legalFlagByUnit = new Map();     // unit key -> short note when the translator itself said it could not keep the legal force (R22)
    const skipUnits = new Set();   // groups the model marked status "skip" (already in the target language)
    // The lease / legal glossary (kept on the server) is added to the translator's instructions for a lease or other legal document;
    // the server puts in only the terms that occur in the text of that request.
    const useGlossary = !!(domainInfo && (/real\s*estate|legal|lease|property/i.test(String(domainInfo.domain || '')) || /lease|tenan|rent|bail|contrat|agreement|licen[cs]e|deed|mortgage/i.test(String(domainInfo.docType || ''))));
    if (useGlossary) log('Lease / legal glossary: matching terms are added to the translation instructions.', 'info');
    const callOnce = function (batch, maxTokens) { return callGroupTranslationOnce(model, targetLanguage, maxTokens, batch, useGlossary); };
    const pageOrder = [];
    const unitsByPage = new Map();
    units.forEach(function (u) {
      if (!unitsByPage.has(u._pageNum)) { unitsByPage.set(u._pageNum, []); pageOrder.push(u._pageNum); }
      unitsByPage.get(u._pageNum).push(u);
    });
    // pages that follow each other: the first text of a page that may continue the last text of the page before gets that text as context
    let continuations = 0;
    pageOrder.forEach(function (pageNum, idx) {
      if (idx === 0 || pageOrder[idx - 1] !== pageNum - 1) return;
      const prevUnits = unitsByPage.get(pageNum - 1), cur = unitsByPage.get(pageNum);
      const prevLast = prevUnits[prevUnits.length - 1], first = cur[0];
      if (looksLikeContinuation(prevLast.blue_boxes[0].text, first.blue_boxes[0].text)) {
        first._contPrev = String(prevLast.blue_boxes[0].text).replace(/<[^>]*>/g, '').trim().slice(-300);
        continuations++;
      }
    });
    if (continuations) onLog('Pages: ' + continuations + ' page start(s) may continue the paragraph of the page before - sent with that context.');
    const ceilingByPage = new Map();
    pageOrder.forEach(function (pageNum) {
      const n = unitsByPage.get(pageNum).length;
      ceilingByPage.set(pageNum, Math.min(100000, Math.min(60000, Math.max(24000, n * 220)) * 2));
    });
    function storeResults(resultMap) {
      resultMap.forEach(function (groups, key) {
        const t = groups && groups[0] && groups[0].translated_text;
        if (typeof t === 'string') {
          textByUnit.set(key, t);
          if (groups[0].status === 'skip') skipUnits.add(key); else skipUnits.delete(key);
          if (groups[0].groupstatus) groupStatusByUnit.set(key, groups[0].groupstatus);
          if (groups[0].legal_force_issue) legalFlagByUnit.set(key, groups[0].legal_force_issue); else legalFlagByUnit.delete(key);
        }
      });
    }
    let nextPageIdx = 0, pagesTranslated = 0;
    async function pageWorker() {
      while (nextPageIdx < pageOrder.length) {
        const pi = nextPageIdx++;
        const pageNum = pageOrder[pi];
        const pageUnits = unitsByPage.get(pageNum);
        const initialMaxTokens = Math.min(60000, Math.max(24000, pageUnits.length * 220));
        const modelTokenCeiling = ceilingByPage.get(pageNum);
        onLog('Page ' + pageNum + ' (' + (pi + 1) + '/' + pageOrder.length + '): ' + pageUnits.length + ' group(s), max_tokens ' + initialMaxTokens + ' (up to ' + modelTokenCeiling + ' if truncated)');
        storeResults(await translateRegionsMinCalls(pageUnits, callOnce,
          { initialMaxTokens: initialMaxTokens, maxTokenCeiling: modelTokenCeiling, onLog: onLog }));
        pagesTranslated++;
        emitProgress('translate', pagesTranslated, pageOrder.length);
      }
    }
    const pageWorkers = [];
    for (let w = 0; w < Math.min(PAGE_CONCURRENCY, pageOrder.length); w++) pageWorkers.push(pageWorker());
    await Promise.all(pageWorkers);

    // Retries: all still-missing groups together per round (max 3 rounds),
    // then all still-untranslated groups together per round (max 2 rounds).
    function retryTokens(list) {
      const start = Math.min(60000, Math.max(24000, list.length * 220));
      return { initialMaxTokens: start, maxTokenCeiling: Math.min(100000, start * 2), onLog: onLog };
    }
    let stillMissing = units.filter(function (u) { return !textByUnit.has(u.region_id); });
    for (let attempt = 1; stillMissing.length > 0 && attempt <= 3; attempt++) {
      onLog(stillMissing.length + ' group(s) missing — retrying (attempt ' + attempt + ')...');
      storeResults(await translateRegionsMinCalls(stillMissing, callOnce, retryTokens(stillMissing)));
      stillMissing = units.filter(function (u) { return !textByUnit.has(u.region_id); });
    }
    function unitLooksUntranslated(u) {
      return textByUnit.has(u.region_id) && !skipUnits.has(u.region_id) && looksLikelyUntranslated(textByUnit.get(u.region_id) || '', targetLanguage);
    }
    let stillBad = units.filter(unitLooksUntranslated);
    for (let attempt = 1; stillBad.length > 0 && attempt <= 2; attempt++) {
      onLog(stillBad.length + ' group(s) still look untranslated — retrying (attempt ' + attempt + ')...');
      const res = await translateRegionsMinCalls(stillBad, callOnce, retryTokens(stillBad));
      res.forEach(function (groups, key) {
        const t = groups && groups[0] && groups[0].translated_text;
        if (typeof t === 'string' && !looksLikelyUntranslated(t, targetLanguage)) { textByUnit.set(key, t); if (groups[0].status === 'skip') skipUnits.add(key); }
        if (typeof t === 'string' && groups[0].groupstatus) groupStatusByUnit.set(key, groups[0].groupstatus);
        if (typeof t === 'string' && groups[0].legal_force_issue) legalFlagByUnit.set(key, groups[0].legal_force_issue);
      });
      stillBad = units.filter(unitLooksUntranslated);
    }

    // ---- Reviewer: ONE call over the translated groups (missing translation, glossary, rules, meaning, quality, terminology) ----
    // Replaces the three separate passes (final agent on pending groups, quality review, meaning check). Groups that are still missing /
    // untranslated, groups the local meaning test or the translator flagged, and every group long enough to need a second look go to the
    // reviewer together with the selected Lexora rules, the domain persona, the target country, the learned rules and the glossary.
    // A document of up to REVIEW_BATCH groups is ONE call; a bigger one is cut into batches that are sent at the same time.
    await (async function reviewerPass() {
      const REVIEW_BATCH = 80;
      const pendingIds = new Set(units.filter(function (u) { return !textByUnit.has(u.region_id) || unitLooksUntranslated(u); }).map(function (u) { return u.region_id; }));
      function localRisks(u) {
        const srcT = u.blue_boxes[0].markupText || u.blue_boxes[0].text, trT = textByUnit.get(u.region_id);
        const r = targetCode === 'en' ? semanticRisks(srcT, trT) : [];
        const lost = missingNumbers(srcT, unmaskPiiInText(String(trT || '')));
        if (lost.length) r.push('number(s) of the source missing in the translation: ' + lost.slice(0, 6).join(', ') + ' - restore each one exactly as the source writes it (this is the one case where a number may be added)');
        return r;
      }
      const riskById = new Map();
      units.forEach(function (u) {
        if (skipUnits.has(u.region_id) || !textByUnit.has(u.region_id)) return;
        const r = localRisks(u).slice();
        if (legalFlagByUnit.has(u.region_id)) r.push('the translator reports: ' + legalFlagByUnit.get(u.region_id));
        if (r.length) riskById.set(u.region_id, r);
      });
      const cand = units.filter(function (u) {
        if (pendingIds.has(u.region_id) || riskById.has(u.region_id)) return true;
        if (skipUnits.has(u.region_id) || !textByUnit.has(u.region_id)) return false;
        return String(textByUnit.get(u.region_id) || '').replace(/<[^>]*>/g, '').trim().length >= 25;
      });
      if (!cand.length) { onLog('Reviewer skipped - no group to review.'); return; }
      onLog('Reviewer on ' + cand.length + ' group(s): ' + pendingIds.size + ' missing / untranslated, ' + riskById.size + ' flagged for meaning, the rest for quality.');
      const baseRules = finalAgentRulesBlock(targetLanguage, targetCountry, domainInfo) + (learnedRulesBlock || '') +
        (useGlossary ? '\n\n@@G:lease:' + String(targetLanguage || '').replace(/[@\r\n]/g, ' ').slice(0, 60) + '@@' : '') +
        '\n\nREVIEW - for EVERY entry compare the source with the current translation. An entry whose translation is empty or still in the source language must be translated. Otherwise correct it ONLY where one of these is wrong: ' +
        '(1) meaning: a word, sentence, condition or exception that is missing, added, or changed; an obligation ("shall"), a permission ("may"), a prohibition ("may not"), an exception, a condition or a reservation ("without prejudice") that the source has must be in the translation, and the translation must not forbid, allow or oblige anything the source does not; ' +
        '(2) terminology: a term that does not follow the terminology glossary / required wording above, or the same term written in different ways in different entries (the same defined party name, e.g. THE LANDLORD / THE TENANT, is always written the same way); ' +
        '(3) grammar and fluency of the ' + targetLanguage + ' text; ' +
        '(4) upper / lower case: a word written in capitals in the source (a heading, a party name, a clause ordinal such as PRIMERA / SEGUNDA) is in capitals in the translation, ordinary words keep ordinary case and every sentence starts with a capital; ' +
        '(5) full stops: a sentence that ends in the source ends with a full stop in the translation (also when the OCR lost the full stop); do NOT add a full stop to a heading, a label, a name or a line of figures; ' +
        '(6) OCR slips that are certain from the rest of the text (a name, an ID, a clause number such as "2 1)" for "2.1)", "#" read as a digit); ' +
        '(7) a stray piece or a duplicated word / party name that makes no sentence. ' +
        'Do not re-phrase text that is already correct, do not change numbers, dates or amounts, keep the <b> <i> <u> tags exactly where they are. Return an entry ONLY when you change it.';
      const batches = [];
      for (let at = 0; at < cand.length; at += REVIEW_BATCH) batches.push(cand.slice(at, at + REVIEW_BATCH));
      let fixed = 0, refused = 0, filled = 0, applied = 0;
      const allCodeIssues = [], allLearned = [], allScores = [], allSourceIssues = [];
      await Promise.all(batches.map(async function (part, bi) {
        const notes = part.filter(function (u) { return pendingIds.has(u.region_id) || riskById.has(u.region_id); }).map(function (u) {
          return '- entry ' + u.region_id + ': ' + (pendingIds.has(u.region_id) ? 'no translation yet or still untranslated - translate it' : riskById.get(u.region_id).join('; '));
        }).join('\n');
        const collect = {};
        try {
          const reviewed = await v14ReviewTranslation(model,
            part.map(function (u) { return { id: u.region_id, text: u.blue_boxes[0].markupText || u.blue_boxes[0].text }; }),
            part.map(function (u) { return { id: u.region_id, translated_text: textByUnit.get(u.region_id) || '' }; }),
            targetLanguage, targetCountry, domainInfo,
            { extraRulesBlock: baseRules + (notes ? '\n\nFLAGGED ENTRIES (look at these first):\n' + notes : ''), collect: collect,
              label: 'Reviewer (' + part.length + ' group(s))' + (batches.length > 1 ? ' ' + (bi + 1) + '/' + batches.length : '') });
          const byId = new Map(); (reviewed || []).forEach(function (t) { if (t && t.id) byId.set(t.id, t.translated_text); });
          part.forEach(function (u) {
            const id = u.region_id, old = textByUnit.get(id) || '', nw = byId.get(id);
            if (typeof nw !== 'string' || !nw.trim() || nw === old) return;
            if (pendingIds.has(id)) { textByUnit.set(id, nw); filled++; return; }
            const flagged = riskById.has(id);
            const hi = flagged ? 2.2 : 1.5, lo = flagged ? 0.4 : 0.6;
            // a correction normally never changes a number; the exception is a group flagged for a missing source number: the new text must
            // then carry every source number and no significant number that neither the source nor the old text had
            let numbersOk = digitSignature(nw) === digitSignature(old);
            if (!numbersOk && flagged) {
              const srcT = u.blue_boxes[0].markupText || u.blue_boxes[0].text;
              const allowed = new Set(significantNumbers(srcT).concat(significantNumbers(old)));
              numbersOk = !missingNumbers(srcT, unmaskPiiInText(nw)).length && significantNumbers(unmaskPiiInText(nw)).every(function (n) { return allowed.has(n); });
            }
            if (!numbersOk || tagSignature(nw) !== tagSignature(old) || nw.length > hi * old.length + 20 || nw.length < lo * old.length - 10) { refused++; return; }
            textByUnit.set(id, nw); fixed++;
          });
          applied += collect.applied || 0;
          (collect.codeIssues || []).forEach(function (x) { allCodeIssues.push(x); });
          (collect.learnedRules || []).forEach(function (x) { allLearned.push(x); });
          (collect.scores || []).forEach(function (x) { allScores.push(x); });
          (collect.sourceIssues || []).forEach(function (x) { allSourceIssues.push(x); });
        } catch (e) {
          if (_abort && _abort.signal && _abort.signal.aborted) throw e;
          onLog('Reviewer could not complete a batch (' + (e && e.message || e) + ') - those groups are kept as they are.', 'warn');
        }
      }));
      onLog('Reviewer: ' + fixed + ' group(s) corrected' + (filled ? ', ' + filled + ' missing translation(s) filled' : '') + (refused ? ', ' + refused + ' correction(s) not taken (numbers / tags / length changed)' : '') +
        (allCodeIssues.length ? ', ' + allCodeIssues.length + ' possible code-level issue(s) flagged for review' : '') + (allLearned.length ? ', ' + allLearned.length + ' possible new rule(s) suggested for review' : '') + '.');
      if (allScores.length) log('Faithfulness score: ' + allScores[0] + '/100', allScores[0] >= 90 ? 'info' : 'warn');
      if (allSourceIssues.length) {
        const pageOf = new Map(); units.forEach(function (u) { pageOf.set(u.region_id, u._pageNum); });
        const seenSrc = new Set();
        allSourceIssues.forEach(function (x) {
          const pg = pageOf.get(x.id), line = (pg ? 'Page ' + pg + ': ' : '') + x.description.trim();
          if (seenSrc.has(line) || seenSrc.size >= 30) return;
          seenSrc.add(line);
          onLog('Source check (translated as written, not changed): ' + line, 'warn');
        });
      }
      if (allCodeIssues.length) v14SaveCodeIssues(allCodeIssues, domainInfo).catch(function (e) { log('Could not save flagged code issue(s): ' + e.message, 'warn'); });
      if (allLearned.length) v14SaveLearnedRules(allLearned, domainInfo).catch(function (e) { log('Could not save learned rule(s): ' + e.message, 'warn'); });
      try {
        checkClauseReferences(units).forEach(function (r) { onLog('Source check (translated as written, not changed): ' + (r.page ? 'Page ' + r.page + ': ' : '') + 'clause reference ' + r.ref + ' does not match any numbered clause of the document.', 'warn'); });
      } catch (e) { /* advisory check only */ }
      let regrouped = 0;
      units.forEach(function (u) {
        if (skipUnits.has(u.region_id) || !textByUnit.has(u.region_id)) return;
        const cur = textByUnit.get(u.region_id), fixedT = restoreNumberGrouping(u.blue_boxes[0].markupText || u.blue_boxes[0].text, cur);
        if (fixedT !== cur) { textByUnit.set(u.region_id, fixedT); regrouped++; }
      });
      if (regrouped) onLog('Numbers: ' + regrouped + ' figure(s) got the thousands separators of the source back.');
      const still = Array.from(riskById.keys()).map(function (id) { return units.find(function (u) { return u.region_id === id; }); }).filter(function (u) { return u && localRisks(u).length; });
      if (still.length) onLog('Meaning check: ' + still.length + ' group(s) still flagged for a human check (page ' + Array.from(new Set(still.map(function (u) { return u._pageNum; }))).sort(function (x, y) { return x - y; }).join(', ') + ').', 'warn');
    })();
    // One status per region group_id: all units of the group agree -> that status; they disagree
    // (e.g. a group split over two calls) -> "multi".
    const finalStatusByGroupId = new Map();
    (function () {
      const seen = new Map();
      units.forEach(function (u) {
        const st = groupStatusByUnit.get(u.region_id);
        if (!u._groupId || !st) return;
        if (!seen.has(u._groupId)) seen.set(u._groupId, new Set());
        seen.get(u._groupId).add(st);
      });
      seen.forEach(function (set, gid) {
        finalStatusByGroupId.set(gid, (set.has('multi') || set.size > 1) ? 'multi' : Array.from(set)[0]);
      });
    })();

    // Assemble the v18 output shape: region_id -> translation_groups. A
    // group that never got a translation keeps its original text.
    maskedRegions.forEach(function (region) {
      const list = unitsByRegion.get(region.region_id);
      if (!list.some(function (u) { return textByUnit.has(u.region_id); })) return;
      translationByRegionId.set(region.region_id, list.map(function (u, gi) {
        return {
          group_order: gi + 1,
          source_box_ids: u._boxIds,
          status: skipUnits.has(u.region_id) ? 'skip' : 'translate',
          groupstatus: finalStatusByGroupId.get(u._groupId) || '',
          translated_text: textByUnit.has(u.region_id)
            ? (skipUnits.has(u.region_id) ? textByUnit.get(u.region_id)
              : dropRepeatedEnglishTail(u.blue_boxes.map(function (bb) { return bb.text; }).join(' '), textByUnit.get(u.region_id), targetLanguage))
            : (u.blue_boxes[0].markupText || u.blue_boxes[0].text)
        };
      }));
    });

    // Never silent: remaining problems are reported with page numbers.
    function pagesOf(list) {
      const seen = [];
      list.forEach(function (u) { if (seen.indexOf(u._pageNum) === -1) seen.push(u._pageNum); });
      return seen.sort(function (x, y) { return x - y; }).join(', ');
    }
    const finalMissing = units.filter(function (u) { return !textByUnit.has(u.region_id); });
    const finalBad = units.filter(unitLooksUntranslated);
    if (finalMissing.length) {
      log(finalMissing.length + ' group(s) got no translation after all retries - original text kept (page(s) ' + pagesOf(finalMissing) + ').', 'warn');
    }
    if (finalBad.length) {
      log(finalBad.length + ' group(s) still contain untranslated text after all retries (page(s) ' + pagesOf(finalBad) + ').', 'warn');
    }

    if (piiCounter > 0) {
      translationByRegionId.forEach(function (groups) {
        groups.forEach(function (g) { if (typeof g.translated_text === 'string') g.translated_text = unmaskPiiInText(g.translated_text); });
      });
    }
    return translationByRegionId;
  }


  // ======================================================================
  // STANDALONE ADDITIONS (new code, NOT from the project).
  // Everything above this line is the project's own engine code (copied
  // unchanged) + the small prelude. This block adds only what the project
  // does not have: Azure OCR -> searchable PDF, a detection report, and a
  // translated-PDF writer (the project's own output is a Word file).
  // ======================================================================


  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  const ARABIC_SCRIPT_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;

  const _fontBytesCache = {};
  async function loadFontBytes(kind) {
    const urls = { r: AMIRI_FONT_URL, b: AMIRI_BOLD_FONT_URL, i: AMIRI_ITALIC_FONT_URL, bi: AMIRI_BOLDITALIC_FONT_URL };
    if (!_fontBytesCache[kind]) {
      const r = await fetch(urls[kind]);
      if (!r.ok) throw new Error('font HTTP ' + r.status);
      _fontBytesCache[kind] = await r.arrayBuffer();
    }
    return _fontBytesCache[kind];
  }
  // ---- script fonts -------------------------------------------------------------------------------------
  // Helvetica (WinAnsi) writes Latin-1 text. Every other character of the translation (Latin Extended,
  // Cyrillic, Greek, Vietnamese, Hebrew, the Indic scripts, Thai, Lao, Khmer, Burmese, Ethiopic, Chinese,
  // Japanese, Korean) is written with a Noto font from /fonts (listed in /fonts/manifest.json: each font
  // file with the code point ranges it covers). Only the files the translation really needs are loaded.
  let _fontManifest = null;
  async function loadFontManifest() {
    if (_fontManifest) return _fontManifest;
    const r = await fetch('/fonts/manifest.json');
    if (!r.ok) throw new Error('font list HTTP ' + r.status);
    _fontManifest = await r.json();
    return _fontManifest;
  }
  function pickFontEntry(man, cp, lang) {
    if (!man._byFam) {
      man._byFam = {};
      man.fonts.forEach(function (f) { (man._byFam[f.family] = man._byFam[f.family] || []).push(f); });
      man._rest = Object.keys(man._byFam);
    }
    const order = (man.languages[lang] || []).concat(['latinx'], man._rest);
    for (let k = 0; k < order.length; k++) {
      const list = man._byFam[order[k]] || [];
      for (let i = 0; i < list.length; i++) {
        const rg = list[i].ranges;
        for (let j = 0; j < rg.length; j++) if (cp >= rg[j][0] && cp <= rg[j][1]) return list[i];
      }
    }
    return null;
  }

  // Embeds Helvetica x4 and (only when needed) Amiri x4 and the script fonts into a pdf-lib doc.
  // scriptOpts (optional): { chars: Set of the characters to be written, lang: target language }.
  async function embedFontSets(doc, needArabic, regularOnly, scriptOpts) {
    const SF = PDFLib.StandardFonts;
    const helv = {
      r: await doc.embedFont(SF.Helvetica), b: await doc.embedFont(SF.HelveticaBold),
      i: await doc.embedFont(SF.HelveticaOblique), bi: await doc.embedFont(SF.HelveticaBoldOblique)
    };
    let amiri = null;
    const glyphSrc = new Map();   // pdf-lib font -> fontkit font (glyph-level drawing)
    if (needArabic) {
      doc.registerFontkit(fontkit);
      amiri = {};
      for (const k of (regularOnly ? ['r'] : ['r', 'b', 'i', 'bi'])) {
        try {
          const fb = await loadFontBytes(k);
          amiri[k] = await doc.embedFont(fb, { subset: false });
          try { glyphSrc.set(amiri[k], fontkit.create(new Uint8Array(fb))); } catch (e2) { /* drawn with drawText instead */ }
        }
        catch (e) { log('Amiri font (' + k + ') could not be loaded: ' + e.message, 'warn'); amiri[k] = amiri.r || null; }
      }
      if (!amiri.r) amiri = null;
      else if (regularOnly) { amiri.b = amiri.r; amiri.i = amiri.r; amiri.bi = amiri.r; }
    }
    // fonts whose text is measured and drawn as a whole string (the font itself shapes / reorders it)
    const shaped = new Set();
    if (amiri) Object.keys(amiri).forEach(function (k) { if (amiri[k]) shaped.add(amiri[k]); });
    const scriptFont = new Map();   // code point -> pdf-lib font
    const scriptBold = new Map();   // code point -> bold pdf-lib font (script fonts that come with a bold file)
    if (scriptOpts && scriptOpts.chars) {
      const todo = [];
      scriptOpts.chars.forEach(function (ch) {
        if (amiri && ARABIC_SCRIPT_RE.test(ch)) return;
        try { helv.r.encodeText(ch); return; } catch (e) { /* not a Helvetica character */ }
        todo.push(ch);
      });
      if (todo.length) {
        const man = await loadFontManifest();
        doc.registerFontkit(fontkit);
        const wanted = new Map();   // manifest entry -> code points
        const missing = [];
        todo.forEach(function (ch) {
          const cp = ch.codePointAt(0);
          const e = pickFontEntry(man, cp, scriptOpts.lang);
          if (!e) { missing.push(ch); return; }
          if (!wanted.has(e)) wanted.set(e, []);
          wanted.get(e).push(cp);
        });
        const entries = Array.from(wanted.keys());
        // regular file of every entry, then the bold file of the entries that have one
        const jobs = [];
        entries.forEach(function (e) { jobs.push({ e: e, file: e.file, bold: false }); });
        if (!regularOnly) entries.forEach(function (e) { if (e.bold) jobs.push({ e: e, file: e.bold, bold: true }); });
        const bytes = await Promise.all(jobs.map(async function (j) {
          const url = j.file.charAt(0) === '/' ? j.file : '/fonts/' + j.file;
          const r = await fetch(url);
          if (!r.ok) throw new Error('font ' + j.file + ' HTTP ' + r.status);
          return r.arrayBuffer();
        }));
        for (let i = 0; i < jobs.length; i++) {
          const ent = jobs[i].e;
          const f = await doc.embedFont(bytes[i], { subset: !ent.full });   // CJK slices are WOFF (subset only); the other fonts are whole TTF files
          try {
            const fkf = f.embedder && f.embedder.font;
            if (fkf && !fkf.__safeLayout) {
              const orig = fkf.layout;
              fkf.layout = function (s, feat, sc, lg) {
                try { return orig.call(this, s, feat, sc, lg); }
                catch (err) { return orig.call(this, s, { mark: false, mkmk: false, curs: false, abvm: false, blwm: false, dist: false, kern: false }, sc, lg); }
              };
              fkf.__safeLayout = true;
            }
            if (fkf && ent.full && ent.shape) glyphSrc.set(f, fkf);
          } catch (e3) { /* keep the font's own layout */ }
          if (ent.shape) shaped.add(f);
          wanted.get(ent).forEach(function (cp) { (jobs[i].bold ? scriptBold : scriptFont).set(cp, f); });
        }
        if (missing.length) log(missing.length + ' character(s) have no font and are written as "?": ' + missing.slice(0, 12).join(' '), 'warn');
        log('Fonts for ' + (scriptOpts.lang || 'the output') + ': ' + jobs.length + ' font file(s) loaded.');
      }
    }
    const cache = new Map();
    function variant(set, bold, italic) { return set[(bold ? 'b' : '') + (italic ? 'i' : '') || 'r']; }
    function fontFor(ch, bold, italic) {
      if (amiri && ARABIC_SCRIPT_RE.test(ch)) return variant(amiri, bold, italic) || variant(helv, bold, italic);
      if (scriptFont.size) { const cpf = ch.codePointAt(0); const sf = (bold && scriptBold.get(cpf)) || scriptFont.get(cpf); if (sf) return sf; }
      return variant(helv, bold, italic);
    }
    // Helvetica (WinAnsi) throws on characters it cannot encode -> '?'.
    function drawable(font, ch) {
      const key = font.name + '|' + ch;
      if (cache.has(key)) return cache.get(key);
      let out = ch;
      try { font.encodeText(ch); } catch (e) { out = '?'; }
      cache.set(key, out);
      return out;
    }
    return { fontFor: fontFor, drawable: drawable, hasGlyph: function (f, ch) { const fk = glyphSrc.get(f); if (!fk) return true; try { return !!fk.hasGlyphForCodePoint(ch.codePointAt(0)); } catch (e) { return true; } }, isShaped: function (f) { return shaped.has(f); }, hasScript: scriptFont.size > 0, glyphFont: function (f) { return glyphSrc.get(f) || null; } };
  }

  // ---------------- STEP 1: Azure OCR -> searchable PDF ----------------
  async function findScannedPages(buf) {
    const doc = await pdfjsLib.getDocument({ data: buf.slice(0) }).promise;
    const scanned = [];
    for (let p = 1; p <= doc.numPages; p++) {
      const tc = await (await doc.getPage(p)).getTextContent();
      const n = tc.items.filter(function (it) { return it.str && it.str.trim(); }).length;
      if (n < 3) scanned.push(p); // same "fewer than 3 text items = scanned" rule as the project's probe
    }
    return { numPages: doc.numPages, scanned: scanned };
  }

  function pagesParam(list) {
    const parts = [];
    let i = 0;
    while (i < list.length) {
      let j = i;
      while (j + 1 < list.length && list[j + 1] === list[j] + 1) j++;
      parts.push(j > i ? (list[i] + '-' + list[j]) : String(list[i]));
      i = j + 1;
    }
    return parts.join(',');
  }

  // The Azure key lives on the server (AZURE_DI_ENDPOINT / AZURE_DI_KEY): the page only sends the PDF and
  // asks for the result of the operation.
  async function _serverJson(url, body) {
    const headers = { 'Content-Type': 'application/json' };
    if (_authToken) headers['Authorization'] = 'Bearer ' + _authToken;
    const init = { method: 'POST', headers: headers, body: JSON.stringify(body) };
    if (_abort) init.signal = _abort.signal;
    const r = await fetch(url, init);
    let j = {}; try { j = await r.json(); } catch (e) {}
    if (!r.ok) { const err = new Error((j && j.error) || ('HTTP ' + r.status)); err.status = r.status; if (j && j.code) err.code = j.code; throw err; }
    return j;
  }
  async function azureAnalyze(buf, cfg, pagesList, tier) {
    const pg = pagesList && pagesList.length ? pagesParam(pagesList) : '';
    let bin = '';
    const u8 = new Uint8Array(buf);
    for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    let start;
    try { start = await _serverJson('/api/translation/azure-start', { pdfBase64: btoa(bin), pages: pg, tier: tier === 'free' ? 'free' : 'paid' }); }
    catch (e) { if (e.status === 503) e.noRetry = true; throw e; }
    log('Azure OCR started - waiting for result...');
    const t0 = Date.now();
    while (Date.now() - t0 < 15 * 60 * 1000) {
      await sleep(1500);
      const j = await _serverJson('/api/translation/azure-result', { opId: start.opId });
      if (j.status === 'succeeded') return j.analyzeResult;
      if (j.status === 'failed') throw new Error('Azure OCR failed: ' + String(j.error || '').slice(0, 400));
    }
    throw new Error('Azure OCR timed out.');
  }

  // pdf-lib shapes Arabic when encoding a whole string, which breaks its text-extraction (ToUnicode)
  // map (words came back as garbage). The OCR layer is invisible, so encode each character on its
  // own: one glyph per character, in logical order, and extraction returns the real letters.
  function encodePerChar(font, text) {
    const fk = font.embedder && font.embedder.font;
    if (fk && typeof fk.glyphForCodePoint === 'function') {
      // custom (Amiri) font: the font's own nominal glyph for each character (no shaping),
      // which is the glyph its text-extraction map is built from
      return PDFLib.PDFHexString.of(Array.from(text).map(function (ch) {
        return fk.glyphForCodePoint(ch.codePointAt(0)).id.toString(16).padStart(4, '0');
      }).join(''));
    }
    return font.encodeText(text);
  }

  // width the text really gets in the PDF: the sum of the nominal glyph advances (what the font's /W
  // table says and what the encoding above selects), not the shaped width pdf-lib would report
  function nominalWidth(font, text, fs) {
    const fk = font.embedder && font.embedder.font;
    if (fk && typeof fk.glyphForCodePoint === 'function') {
      let sum = 0;
      for (const ch of text) sum += fk.glyphForCodePoint(ch.codePointAt(0)).advanceWidth;
      return sum * fs / (fk.unitsPerEm || 1000);
    }
    return font.widthOfTextAtSize(text, fs);
  }

  async function buildSearchablePdf(buf, result, popts) {
    const textOnly = !!(popts && popts.textOnly);   // true: scanned pages become blank pages carrying the OCR words as visible text
    const P = PDFLib;
    const doc = await P.PDFDocument.load(buf);
    const pagesRes = (result && result.pages) || [];
    let needArabic = false;
    pagesRes.forEach(function (pg) { (pg.words || []).forEach(function (w) { if (ARABIC_SCRIPT_RE.test(w.content || '')) needArabic = true; }); });
    const fonts = await embedFontSets(doc, needArabic, true); // invisible layer: regular weight only
    let wordCount = 0;
    let rotatedPages = 0;
    for (const pg of pagesRes) {
      const idx = pg.pageNumber - 1;
      let page = doc.getPage(idx);
      if (textOnly) { const bl = doc.insertPage(idx, [page.getWidth(), page.getHeight()]); doc.removePage(idx + 1); page = bl; }
      // Azure reports the clockwise angle of the text on the scan. Pages whose text is
      // sideways/upside-down (multiples of 90) are re-drawn upright on a new page, so the
      // later steps (which assume horizontal text) see a normal page. Small skew is left alone.
      const rot = ((Math.round(-(Number(pg.angle) || 0) / 90) * 90) % 360 + 360) % 360;
      let W = pg.width, H = pg.height, mapPt = function (x, y) { return [x, y]; };
      if (rot) {
        const ow = page.getWidth(), oh = page.getHeight();
        if (page.getRotation().angle) log('Page ' + pg.pageNumber + ' already has /Rotate ' + page.getRotation().angle + ' - orientation fix may be off.', 'warn');
        const emb = await doc.embedPage(page);
        const swap = (rot === 90 || rot === 270);
        const np = doc.insertPage(idx, [swap ? oh : ow, swap ? ow : oh]);
        const org = rot === 90 ? { x: 0, y: ow } : (rot === 180 ? { x: ow, y: oh } : { x: oh, y: 0 });
        np.drawPage(emb, { x: org.x, y: org.y, rotate: P.degrees(-rot) });
        doc.removePage(idx + 1);
        page = np;
        const W0 = pg.width, H0 = pg.height;
        if (rot === 90) { mapPt = function (x, y) { return [H0 - y, x]; }; W = H0; H = W0; }
        else if (rot === 180) { mapPt = function (x, y) { return [W0 - x, H0 - y]; }; }
        else { mapPt = function (x, y) { return [y, W0 - x]; }; W = H0; H = W0; }
        rotatedPages++;
        log('Page ' + pg.pageNumber + ': text angle ' + pg.angle + ' deg - page rotated ' + rot + ' deg clockwise to make it upright.');
      }
      const size = page.getSize();
      const sx = size.width / W, sy = size.height / H;
      const pgWords = pg.words || [];
      const polys = pgWords.map(function (w) {
        const p0 = w && w.polygon; if (!p0 || p0.length < 8) return null;
        const out = []; for (let q = 0; q < 8; q += 2) { const m = mapPt(p0[q], p0[q + 1]); out.push(m[0], m[1]); } return out;
      });
      // OCR polygons hug the ink, so the same label gets a different height (and a different bottom for words
      // with descenders) from word to word. Words of one line (consecutive words at the same height) therefore
      // share the line's MEDIAN height and bottom; the project then sees one font size per line instead of noise.
      (function normaliseLines() {
        const median = function (a) { const t = a.slice().sort(function (x, y) { return x - y; }); return t[Math.floor((t.length - 1) / 2)]; };
        const flat = function (p) { return p && Math.abs(p[3] - p[1]) < 0.2 * Math.abs(p[7] - p[1]) && Math.abs(p[7] - p[1]) > 0; };
        let i = 0;
        while (i < polys.length) {
          if (!flat(polys[i])) { i++; continue; }
          let j = i + 1, cy = (polys[i][1] + polys[i][7]) / 2, hh = Math.abs(polys[i][7] - polys[i][1]);
          while (j < polys.length && flat(polys[j]) && Math.abs((polys[j][1] + polys[j][7]) / 2 - cy) < 0.5 * hh) j++;
          if (j - i >= 2) {
            const H = median(polys.slice(i, j).map(function (p) { return p[7] - p[1]; }));
            const B = median(polys.slice(i, j).map(function (p) { return p[7]; }));
            for (let k = i; k < j; k++) { const p = polys[k]; p[7] = p[5] = B; p[1] = p[3] = B - H; }
          }
          i = j;
        }
      })();
      for (let wi = 0; wi < pgWords.length; wi++) {
        const w = pgWords[wi];
        const poly = polys[wi];
        if (!poly || !w.content) continue;
        const x1 = poly[0] * sx, y1 = size.height - poly[1] * sy;   // top-left
        const x2 = poly[2] * sx, y2 = size.height - poly[3] * sy;   // top-right
        const x4 = poly[6] * sx, y4 = size.height - poly[7] * sy;   // bottom-left
        const wPt = Math.hypot(x2 - x1, y2 - y1), hPt = Math.hypot(x4 - x1, y4 - y1);
        if (!(wPt > 0) || !(hPt > 0)) continue;
        const ang = Math.atan2(y2 - y1, x2 - x1), cos = Math.cos(ang), sin = Math.sin(ang);
        const fs = Math.max(1, hPt * 0.95);
        const hasAr = ARABIC_SCRIPT_RE.test(w.content);
        const font = fonts.fontFor(hasAr ? '\u0627' : 'a', false, false);
        let text = '';
        for (const ch of w.content) text += fonts.drawable(font, ch);
        const natural = nominalWidth(font, text, fs);
        // A word followed by another word on the same line is drawn a little narrower (about 7% + 10% of
        // its height) than its OCR polygon, so the gap to the next word always reads as a word break to
        // the project's text-line rebuild (it drops whitespace-only items and decides spaces from the gap
        // alone; stylised fonts give very small polygon gaps). The last word of a line keeps its full width.
        // The layer is invisible, so nothing shows.
        const nextPoly = polys[wi + 1];
        const hRaw = Math.abs(poly[7] - poly[1]);
        const sameLineNext = nextPoly && Math.abs(nextPoly[1] - poly[1]) < 0.5 * hRaw && nextPoly[0] !== poly[0];
        const nextIsLeft = sameLineNext && nextPoly[0] < poly[0];     // right-to-left text: the next word sits to the left
        const wDraw = sameLineNext ? Math.max(wPt * 0.6, wPt * 0.93 - 0.1 * hPt) : wPt;
        const shiftPt = nextIsLeft ? (wPt - wDraw) : 0;                // then shrink from the left edge instead
        const squeeze = natural > 0 ? Math.max(5, Math.min(1000, wDraw / natural * 100)) : 100;
        // origin = bottom-left corner lifted ~20% of the height (descender) along the text's "up" direction
        const ox = x4 + (-sin) * hPt * 0.2 + cos * shiftPt;
        const oy = y4 + cos * hPt * 0.2 + sin * shiftPt;
        const fontKey = page.node.newFontDictionary(font.name, font.ref);
        page.pushOperators(
          P.pushGraphicsState(), P.beginText(),
          P.setTextRenderingMode(textOnly ? P.TextRenderingMode.Fill : P.TextRenderingMode.Invisible),
          P.setFontAndSize(fontKey, fs),
          P.setCharacterSqueeze(squeeze),
          P.setTextMatrix(cos, sin, -sin, cos, ox, oy),
          P.showText(encodePerChar(font, text)),
          P.endText(), P.popGraphicsState()
        );
        wordCount++;
      }
    }
    const bytes = await saveClean(doc);
    return { blob: new Blob([bytes], { type: 'application/pdf' }), words: wordCount, rotatedPages: rotatedPages };
  }

  async function azureOcrSearchablePdf(buf, cfg) {
    const sc = await findScannedPages(buf);
    if (sc.scanned.length === 0) {
      log('All ' + sc.numPages + ' page(s) already have a text layer - nothing to OCR.');
      return { blob: null, pagesOcred: [], numPages: sc.numPages };
    }
    log('Scanned (no text layer) page(s): ' + pagesParam(sc.scanned) + ' of ' + sc.numPages + '. Sending only these to Azure.');
    const result = await azureAnalyze(buf, cfg, sc.scanned.length === sc.numPages ? null : sc.scanned);
    log('Azure returned ' + ((result.pages || []).length) + ' page(s). Writing invisible text layer...');
    const out = await buildSearchablePdf(buf, result);
    log('Searchable PDF ready: ' + out.words + ' word(s) added.');
    return { blob: out.blob, pagesOcred: sc.scanned, numPages: sc.numPages, words: out.words };
  }

  // ---------------- raster rectangles (for image-only / scanned pages) ----------------
  // A scanned page has no vector rectangles, so the project's table/cell detection finds nothing.
  // For a page whose content is one big image and that has no vector fills, the page picture is
  // searched for flat-coloured regions and long thin lines; they are handed to the detection in the
  // same form as vector fills ({x, yTop, w, h, color} in detection scale).
  function pageIsImageOnly(ops, pageWpt, pageHpt) {
    const OPS = pdfjsLib.OPS;
    let ctm = [1, 0, 0, 1, 0, 0]; const st = []; let best = 0;
    const GRID = 40, covered = new Uint8Array(GRID * GRID);
    function mul(m1, m2) { return [m1[0]*m2[0]+m1[1]*m2[2], m1[0]*m2[1]+m1[1]*m2[3], m1[2]*m2[0]+m1[3]*m2[2], m1[2]*m2[1]+m1[3]*m2[3], m1[4]*m2[0]+m1[5]*m2[2]+m2[4], m1[4]*m2[1]+m1[5]*m2[3]+m2[5]]; }
    for (let i = 0; i < ops.fnArray.length; i++) {
      const fn = ops.fnArray[i];
      if (fn === OPS.save) st.push(ctm.slice());
      else if (fn === OPS.restore) { if (st.length) ctm = st.pop(); }
      else if (fn === OPS.transform) ctm = mul(ops.argsArray[i], ctm);
      else if (fn === OPS.paintImageXObject || fn === OPS.paintInlineImageXObject || fn === OPS.paintImageXObjectRepeat) {
        best = Math.max(best, Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2]));
        // the picture's corners on the page: a scan stored as many strips / tiles covers the page together, not one by one
        const xs = [ctm[4], ctm[4] + ctm[0], ctm[4] + ctm[2], ctm[4] + ctm[0] + ctm[2]], ys = [ctm[5], ctm[5] + ctm[1], ctm[5] + ctm[3], ctm[5] + ctm[1] + ctm[3]];
        const gx0 = Math.max(0, Math.floor(Math.min.apply(null, xs) / pageWpt * GRID)), gx1 = Math.min(GRID - 1, Math.ceil(Math.max.apply(null, xs) / pageWpt * GRID) - 1);
        const gy0 = Math.max(0, Math.floor(Math.min.apply(null, ys) / pageHpt * GRID)), gy1 = Math.min(GRID - 1, Math.ceil(Math.max.apply(null, ys) / pageHpt * GRID) - 1);
        for (let gy = gy0; gy <= gy1; gy++) for (let gx = gx0; gx <= gx1; gx++) covered[gy * GRID + gx] = 1;
      }
    }
    if (best >= 0.5 * pageWpt * pageHpt) return true;
    let coveredCells = 0; for (let c = 0; c < covered.length; c++) coveredCells += covered[c];
    return coveredCells >= 0.7 * GRID * GRID;   // the strips together cover (nearly) the whole page
  }

  // Bold and underline of the words of an image-only page, read from the picture (an OCR text layer has no font style).
  // Bold: the dark strokes of a word are clearly thicker than the page's usual strokes at the same font size - a whole line
  // is bold when its words are, a single word only when it is far thicker. Underline: a thin dark line under (almost) the whole word.
  function markPictureStyles(items, img, W, H, ratio) {
    const lum = function (d) { return (img[d] + img[d + 1] + img[d + 2]) / 3; };
    const cand = items.filter(function (it) { return it.width > 0 && it.fontSize >= 7 && it.str; });
    // Words written in light colour on a dark band (a table heading) have the band as background: their ink is the LIGHT pixels.
    // The background is the median brightness around the word; on a dark one a pixel is ink when it is clearly brighter than it.
    const inkOf = function (it) {
      const fs = it.fontSize;
      const ax0 = Math.max(0, Math.floor(it.x * ratio)), ax1 = Math.min(W - 1, Math.ceil((it.x + it.width) * ratio));
      const ay0 = Math.max(0, Math.floor((it.yTop - 0.1 * fs) * ratio)), ay1 = Math.min(H - 1, Math.ceil((it.yTop + 1.4 * fs) * ratio));
      const vals = [];
      for (let y = ay0; y <= ay1; y += 2) for (let x = ax0; x <= ax1; x += 2) vals.push(lum((y * W + x) * 4));
      if (!vals.length) return function (v) { return v < 150; };
      vals.sort(function (a, b) { return a - b; });
      const bg = vals[Math.floor(vals.length / 2)];
      if (bg < 140) { const f = function (v) { return v > bg + 70; }; f.onDark = true; return f; }
      return function (v) { return v < 150; };
    };
    cand.forEach(function (it) {
      const fs = it.fontSize;
      it._ink = inkOf(it);
      const x0 = Math.max(0, Math.floor(it.x * ratio)), x1 = Math.min(W - 1, Math.ceil((it.x + it.width) * ratio));
      const sy0 = Math.max(0, Math.floor((it.yTop + 0.1 * fs) * ratio)), sy1 = Math.min(H - 1, Math.ceil((it.yTop + 0.7 * fs) * ratio));
      let runSum = 0, runCount = 0;
      for (let y = sy0; y <= sy1; y++) {
        let run = 0;
        for (let x = x0; x <= x1 + 1; x++) {
          if (x <= x1 && it._ink(lum((y * W + x) * 4))) run++; else { if (run) { runSum += run; runCount++; } run = 0; }
        }
      }
      it._stroke = runCount ? runSum / runCount / (fs * ratio) : 0;
      let best = 0, bestY = 0;
      const uy1 = Math.min(H - 1, Math.ceil((it.yTop + 1.5 * fs) * ratio));
      for (let y = Math.floor((it.yTop + 0.8 * fs) * ratio); y <= uy1; y++) {
        let c = 0;
        for (let x = x0; x <= x1; x++) if (it._ink(lum((y * W + x) * 4))) c++;
        if (c / Math.max(1, x1 - x0 + 1) > best) { best = c / Math.max(1, x1 - x0 + 1); bestY = y; }
      }
      it._ul = it._ink.onDark ? 0 : best; it._ulY = bestY;
      // an underline is a thin line; the edge of a dark band or a thick border is not (looked at in several columns of the word)
      if (it._ul >= 0.93) {
        const th = [];
        for (let k = 1; k <= 5; k++) {
          const xc = Math.min(x1, x0 + Math.floor((x1 - x0) * k / 6));
          let a = bestY, b = bestY;
          while (a > 0 && it._ink(lum(((a - 1) * W + xc) * 4))) a--;
          while (b < H - 1 && it._ink(lum(((b + 1) * W + xc) * 4))) b++;
          th.push(b - a + 1);
        }
        th.sort(function (u, v) { return u - v; });
        if (th[2] > 0.3 * fs * ratio + 2) it._ul = 0;
      }   // below a dark band lies the light page: that is not an underline
    });
    const letters = function (it) { return (String(it.str).match(/[\p{L}\p{N}]/gu) || []).length; };
    const sizable = cand.filter(function (it) { return letters(it) >= 3 && it._stroke > 0; });
    if (sizable.length < 10) return;
    // the usual stroke is taken among the words of the same font size (a heading and its body text share one size)
    const bySize = sizable.slice().sort(function (x, y) { return x.fontSize - y.fontSize; });
    const classes = [];
    bySize.forEach(function (it) {
      const c = classes[classes.length - 1];
      if (c && it.fontSize - c.items[c.items.length - 1].fontSize <= 0.06 * it.fontSize) c.items.push(it); else classes.push({ items: [it] });
    });
    const median = function (arr) { const v = arr.slice().sort(function (x, y) { return x - y; }); return v[Math.floor((v.length - 1) / 2)]; };
    const globalUsual = median(sizable.map(function (it) { return it._stroke; }));
    classes.forEach(function (c) {
      const u = c.items.length >= 8 ? median(c.items.map(function (it) { return it._stroke; })) : globalUsual;
      c.items.forEach(function (it) { it._rel = it._stroke / u; });
    });
    // group the words into lines
    const lines = [];
    cand.slice().sort(function (a, b) { return a.yTop - b.yTop; }).forEach(function (it) {
      const ln = lines.find(function (l) { return Math.abs(l.yTop - it.yTop) < 0.4 * it.fontSize; });
      if (ln) ln.items.push(it); else lines.push({ yTop: it.yTop, items: [it] });
    });
    lines.forEach(function (ln) {
      const its = ln.items.slice().sort(function (a, b) { return a.x - b.x; });
      const sz = its.filter(function (it) { return it._rel > 0; }).map(function (it) { return it._rel; }).sort(function (a, b) { return a - b; });
      const lineRef = sz.length <= 4 ? sz.reduce(function (x, y) { return x + y; }, 0) / Math.max(1, sz.length) : sz[Math.floor((sz.length - 1) / 2)];
      const lineBold = sz.length >= 2 && lineRef >= 1.15 && sz.filter(function (v) { return v >= 1.05; }).length >= 0.8 * sz.length;   // nearly every word is thick, not just a bold phrase   // a short line (a heading) needs less proof
      its.forEach(function (it) { it._isUl = it._ul >= 0.93; });
      // a table border (the bottom edge of a short cell) crosses the underline zone too: it goes on past both ends of the line, an underline stops with the words
      if (its.some(function (it) { return it._isUl; })) {
        const lx0 = Math.floor(Math.min.apply(null, its.map(function (it) { return it.x; })) * ratio);
        const lx1 = Math.ceil(Math.max.apply(null, its.map(function (it) { return it.x + it.width; })) * ratio);
        const ulItem = its.find(function (it) { return it._isUl; });
        const darkAround = function (xa, xb) {
          let c = 0, n = 0;
          for (let x = xa; x <= xb; x++) { if (x < 0 || x >= W) continue; n++; if (ulItem._ink(lum((ulItem._ulY * W + x) * 4))) c++; }
          return n >= 2 && c >= 0.8 * n;
        };
        if (darkAround(lx0 - 6, lx0 - 2) && darkAround(lx1 + 2, lx1 + 6)) its.forEach(function (it) { it._isUl = false; });
      }
      if (lineBold) its.forEach(function (it) { it.bold = true; });
      else {
        // bold words inside a normal line: a run of clearly thick words (one tiny word between two of them joins the run, and a
        // slightly thick word next to the run too); a single word needs to be much thicker
        const strong = its.map(function (it) { return it._rel >= 1.3; });
        const flag = strong.slice();
        for (let i = 1; i < its.length - 1; i++) if (!strong[i] && strong[i - 1] && strong[i + 1] && (letters(its[i]) <= 3 || its[i]._rel >= 1.1)) flag[i] = true;
        for (let i = 0; i < its.length;) {
          if (!flag[i]) { i++; continue; }
          let j = i; while (j + 1 < its.length && flag[j + 1]) j++;
          if (j > i) {
            if (i > 0 && its[i - 1]._rel >= 1.15) its[i - 1].bold = true;
            if (j + 1 < its.length && its[j + 1]._rel >= 1.15) its[j + 1].bold = true;
            for (let k = i; k <= j; k++) its[k].bold = true;
          } else if (its[i]._rel >= 1.5) its[i].bold = true;
          i = j + 1;
        }
      }
      // a short word between two underlined words (a number, a dash) is underlined with them
      for (let i = 1; i < its.length - 1; i++) if (!its[i]._isUl && its[i - 1]._isUl && its[i + 1]._isUl && letters(its[i]) <= 3) its[i]._isUl = true;
      // an underline runs under several words in a row (a single word with a dark baseline stroke is not underlined),
      // except on a very short line
      // the line under the words goes on between them: the gap to the next word is dark at the same height
      const gapDark = function (a, b) {
        const lo = Math.min(a.x + a.width, b.x + b.width), hi = Math.max(a.x, b.x);   // the space between the two words
        const gx0 = Math.floor(Math.min(lo, hi) * ratio), gx1 = Math.ceil(Math.max(lo, hi) * ratio);
        if (gx1 - gx0 < 3) return true;
        let c = 0;
        for (let x = gx0; x <= gx1; x++) { const d = (a._ulY * W + Math.min(W - 1, x)) * 4; if (a._ink(lum(d))) c++; }
        return c / (gx1 - gx0 + 1) >= 0.7;
      };
      for (let i = 0; i < its.length;) {
        if (!its[i]._isUl) { i++; continue; }
        let j = i; while (j + 1 < its.length && its[j + 1]._isUl && gapDark(its[j], its[j + 1])) j++;
        if (j > i || its.length <= 2) {
          // the first / last word of an underlined run is often cut short by its own end strokes: it joins when the line reaches it
          while (j > i && j + 1 < its.length && its[j + 1]._ul >= 0.75 && !its[j + 1]._isUl && gapDark(its[j], its[j + 1])) { j++; }
          let i0 = i; while (j > i0 && i0 > 0 && its[i0 - 1]._ul >= 0.75 && !its[i0 - 1]._isUl && gapDark(its[i0 - 1], its[i0])) i0--;
          for (let k = i0; k <= j; k++) its[k].underline = true;
        }
        i = j + 1;
      }
    });
  }

  // Thin dark rules (table borders) in the picture of an image-only page. A rule is a long, thin run of dark pixels:
  // horizontal runs are joined with the same run in the next rows, vertical runs the same way (a corner does not
  // join a horizontal and a vertical rule, because each direction is searched on its own). Result: 1-unit thin rects,
  // like the lines a digital PDF draws.
  function rasterLinesForPage(img, W, H, ratio, textItems) {
    let minLen = 14 * ratio; const maxThick = 4 * ratio + 1;
    // a page that is mostly a colourful picture (a cover, a photo) has no table rules: its edges are not borders
    (function () {
      let colourful = 0, seen = 0;
      for (let p = 0; p < W * H; p += 7) { const d = p * 4, mx = Math.max(img[d], img[d + 1], img[d + 2]), mn = Math.min(img[d], img[d + 1], img[d + 2]); seen++; if (mx - mn > 50) colourful++; }
      if (colourful > 0.12 * seen) minLen = Infinity;
    })();
    const dark = new Uint8Array(W * H);
    for (let p = 0; p < W * H; p++) { const d = p * 4; dark[p] = ((img[d] + img[d + 1] + img[d + 2]) / 3 < 228) ? 1 : 0; }
    // the written words are not part of any rule: their pixels are taken out first (a letter stem is not a border)
    (textItems || []).forEach(function (it) {
      if (!(it.width > 0)) return;
      const x0 = Math.max(0, Math.floor((it.x - 1) * ratio)), x1 = Math.min(W - 1, Math.ceil((it.x + it.width + 1) * ratio));
      const y0 = Math.max(0, Math.floor((it.yTop - 0.1 * it.fontSize) * ratio)), y1 = Math.min(H - 1, Math.ceil((it.yTop + 1.15 * it.fontSize) * ratio));
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) dark[y * W + x] = 0;
    });
    // a pixel belongs to a horizontal rule only when the dark stretch across it (up/down) is thin, and to a vertical rule only
    // when the dark stretch sideways is thin: this keeps a rule apart from the bands and from the rules crossing it
    const darkH = new Uint8Array(W * H), darkV = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) {
      let x = 0;
      while (x < W) {
        if (!dark[y * W + x]) { x++; continue; }
        let e = x; while (e + 1 < W && dark[y * W + e + 1]) e++;
        if (e - x + 1 <= maxThick) for (let k = x; k <= e; k++) darkV[y * W + k] = 1;
        x = e + 1;
      }
    }
    for (let x = 0; x < W; x++) {
      let y = 0;
      while (y < H) {
        if (!dark[y * W + x]) { y++; continue; }
        let e = y; while (e + 1 < H && dark[(e + 1) * W + x]) e++;
        if (e - y + 1 <= maxThick) for (let k = y; k <= e; k++) darkH[k * W + x] = 1;
        y = e + 1;
      }
    }
    const out = [];
    function colorAt(x, y) { const d = (y * W + x) * 4; return [img[d], img[d + 1], img[d + 2]].map(function (v) { return v.toString(16).padStart(2, '0'); }).join('').toUpperCase(); }
    function scan(horizontal) {
      const nMain = horizontal ? H : W, nAcross = horizontal ? W : H;
      const mk = horizontal ? darkH : darkV;
      const at = function (m, a) { return horizontal ? mk[m * W + a] : mk[a * W + m]; };
      let open = [];                                   // runs continued from the previous row/column
      const done = [];
      for (let m = 0; m <= nMain; m++) {
        const runs = [];
        if (m < nMain) {
          let a = 0;
          while (a < nAcross) {
            if (at(m, a)) { let e = a; while (e + 1 < nAcross && at(m, e + 1)) e++; if (e - a + 1 >= minLen) runs.push([a, e]); a = e + 1; } else a++;
          }
        }
        const next = [];
        runs.forEach(function (r) {
          const prev = open.find(function (o) { const ov = Math.min(o.a1, r[1]) - Math.max(o.a0, r[0]); return ov >= 0.8 * Math.min(o.a1 - o.a0, r[1] - r[0]) ; });
          if (prev) { prev.m1 = m; prev.a0 = Math.min(prev.a0, r[0]); prev.a1 = Math.max(prev.a1, r[1]); next.push(prev); }
          else next.push({ m0: m, m1: m, a0: r[0], a1: r[1] });
        });
        open.forEach(function (o) { if (next.indexOf(o) < 0) done.push(o); });
        open = next;
      }
      done.forEach(function (o) {
        const thick = o.m1 - o.m0 + 1;
        if (thick > maxThick) return;
        const mid = Math.round((o.m0 + o.m1) / 2), len = o.a1 - o.a0 + 1;
        // a rule has LIGHTER ground on both of its sides; the edge of a filled band, or a gap between two words inside a
        // dark band, does not
        const lumP = function (m, a) { const d = (horizontal ? m * W + a : a * W + m) * 4; return (img[d] + img[d + 1] + img[d + 2]) / 3; };
        let lineLum = 0, cnt = 0, lightA = 0, lightB = 0, tot = 0;
        const gapPx = Math.max(3, Math.round(1.5 * ratio));
        let lineSq = 0;
        for (let a = o.a0; a <= o.a1; a += 2) { const lv = lumP(mid, a); lineLum += lv; lineSq += lv * lv; cnt++; }
        lineLum /= Math.max(1, cnt);
        // a rule has one even colour along its length (the edges of an illustration or a photo do not)
        if (Math.sqrt(Math.max(0, lineSq / Math.max(1, cnt) - lineLum * lineLum)) > 14) return;
        for (let a = o.a0; a <= o.a1; a += 2) {
          const m1 = o.m0 - gapPx, m2 = o.m1 + gapPx;
          if (m1 < 0 || m2 >= nMain) continue;
          tot++; if (lumP(m1, a) > Math.max(lineLum + 14, 215)) lightA++; if (lumP(m2, a) > Math.max(lineLum + 14, 215)) lightB++;
        }
        if (tot === 0 || lightA < 0.8 * tot || lightB < 0.8 * tot) return;
        if (horizontal) out.push({ x: o.a0 / ratio, yTop: mid / ratio, w: len / ratio, h: 1, color: colorAt(Math.round((o.a0 + o.a1) / 2), mid) });
        else out.push({ x: mid / ratio, yTop: o.a0 / ratio, w: 1, h: len / ratio, color: colorAt(mid, Math.round((o.a0 + o.a1) / 2)) });
      });
    }
    scan(true); scan(false);
    return out;
  }

  function rasterRectsForPage(img, W, H, ratio, textItems) {
    // img = RGBA pixels of the page at (detection scale x ratio); result coordinates are in detection scale
    const N = W * H, seen = new Uint8Array(N), queue = new Int32Array(N);
    const out = [];
    function near(i, r0, g0, b0) {
      const d = i * 4, dr = img[d] - r0, dg = img[d + 1] - g0, db = img[d + 2] - b0;
      return dr * dr + dg * dg + db * db <= 8 * 8;
    }
    for (let p0 = 0; p0 < N; p0++) {
      if (seen[p0]) continue;
      const d0 = p0 * 4, r0 = img[d0], g0 = img[d0 + 1], b0 = img[d0 + 2];
      if (r0 > 238 && g0 > 238 && b0 > 238) { seen[p0] = 1; continue; }   // white-ish paper
      // grow a region of (nearly) the seed colour
      let qh = 0, qt = 0; queue[qt++] = p0; seen[p0] = 1;
      let minx = W, maxx = 0, miny = H, maxy = 0, area = 0;
      while (qh < qt) {
        const p = queue[qh++], x = p % W, y = (p - x) / W;
        area++; if (x < minx) minx = x; if (x > maxx) maxx = x; if (y < miny) miny = y; if (y > maxy) maxy = y;
        if (x > 0 && !seen[p - 1] && near(p - 1, r0, g0, b0)) { seen[p - 1] = 1; queue[qt++] = p - 1; }
        if (x < W - 1 && !seen[p + 1] && near(p + 1, r0, g0, b0)) { seen[p + 1] = 1; queue[qt++] = p + 1; }
        if (y > 0 && !seen[p - W] && near(p - W, r0, g0, b0)) { seen[p - W] = 1; queue[qt++] = p - W; }
        if (y < H - 1 && !seen[p + W] && near(p + W, r0, g0, b0)) { seen[p + W] = 1; queue[qt++] = p + W; }
      }
      // Thin lines of the next cell (the borders of a row below) can hang on to the region and stretch its box: edge rows and
      // columns that are hardly filled with the region's colour are cut off again.
      if ((maxx - minx + 1) > 12 * ratio && (maxy - miny + 1) > 12 * ratio) {
        const rowN = new Int32Array(maxy - miny + 1), colN = new Int32Array(maxx - minx + 1);
        for (let q = 0; q < qt; q++) { const p = queue[q], x = p % W, y = (p - x) / W; rowN[y - miny]++; colN[x - minx]++; }
        const wFull = maxx - minx + 1, hFull = maxy - miny + 1;
        let t0 = 0, t1 = hFull - 1, l0 = 0, l1 = wFull - 1;
        while (t0 < t1 && rowN[t0] < 0.25 * wFull) t0++;
        while (t1 > t0 && rowN[t1] < 0.25 * wFull) t1--;
        while (l0 < l1 && colN[l0] < 0.25 * hFull) l0++;
        while (l1 > l0 && colN[l1] < 0.25 * hFull) l1--;
        miny += t0; maxy = miny - t0 + t1; minx += l0; maxx = minx - l0 + l1;
      }
      const bw = maxx - minx + 1, bh = maxy - miny + 1, fill = area / (bw * bh);
      const w = bw / ratio, h = bh / ratio;                      // detection-scale size
      const thin = Math.min(w, h) <= 5;
      const ok = thin ? (Math.max(w, h) >= 90 && fill >= 0.6) : (w >= 12 && h >= 8 && fill >= 0.55);
      if (!ok) continue;
      if (bw * bh >= 0.9 * N) continue;                          // the page itself
      out.push({ x: minx / ratio, yTop: miny / ratio, w: w, h: h, color: [r0, g0, b0].map(function (v) { return v.toString(16).padStart(2, '0'); }).join('').toUpperCase() });
    }
    // A row of neighbouring cells with the same fill is grown into ONE region when the gap between the cells is
    // only a faint, blurred (JPEG) light line. Look inside every big region for a column / row whose typical
    // (median) brightness is clearly lighter than the rest of the region and split the region there.
    function lum(i) { const d = i * 4; return (img[d] + img[d + 1] + img[d + 2]) / 3; }
    // pixels of written words are left out when a faint dividing line is searched for (a line of text is not a divider)
    const textMask = new Uint8Array(W * H);
    (textItems || []).forEach(function (it) {
      if (!(it.width > 0)) return;
      const x0 = Math.max(0, Math.floor((it.x - 1) * ratio)), x1 = Math.min(W - 1, Math.ceil((it.x + it.width + 1) * ratio));
      const y0 = Math.max(0, Math.floor((it.yTop - 0.1 * it.fontSize) * ratio)), y1 = Math.min(H - 1, Math.ceil((it.yTop + 1.15 * it.fontSize) * ratio));
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) textMask[y * W + x] = 1;
    });
    function splitAt(r) {
      const x0 = Math.round(r.x * ratio), y0 = Math.round(r.yTop * ratio), x1 = Math.min(W, Math.round((r.x + r.w) * ratio)), y1 = Math.min(H, Math.round((r.yTop + r.h) * ratio));
      const med = function (a) { const t = a.slice().sort(function (p, q) { return p - q; }); return t[t.length >> 1]; };
      const cuts = function (len, at) {
        const prof = []; for (let k = 0; k < len; k++) prof.push(at(k));
        const known = prof.filter(function (v) { return v !== null; });
        if (known.length < 8) return [];
        const base = med(known), lines = []; let k = 0;
        for (let q = 0; q < len; q++) if (prof[q] === null) prof[q] = base;
        while (k < len) {
          if (Math.abs(prof[k] - base) >= 2) { let e = k; while (e + 1 < len && Math.abs(prof[e + 1] - base) >= 2) e++; if (e - k + 1 <= 6 && k >= 6 && e <= len - 7) lines.push([k, e]); k = e + 1; } else k++;
        }
        return lines;
      };
      const cols = cuts(x1 - x0, function (k) { const v = []; for (let y = y0; y < y1; y++) if (!textMask[y * W + x0 + k]) v.push(lum(y * W + x0 + k)); return v.length >= 3 ? med(v) : null; });
      const rows = cuts(y1 - y0, function (k) { const v = []; for (let x = x0; x < x1; x++) if (!textMask[(y0 + k) * W + x]) v.push(lum((y0 + k) * W + x)); return v.length >= 3 ? med(v) : null; });
      if (!cols.length && !rows.length) return [r];
      const parts = [];
      const xEdges = []; let cur = 0; cols.forEach(function (c) { xEdges.push([cur, c[0] - 1]); cur = c[1] + 1; }); xEdges.push([cur, x1 - x0 - 1]);
      const yEdges = []; cur = 0; rows.forEach(function (c) { yEdges.push([cur, c[0] - 1]); cur = c[1] + 1; }); yEdges.push([cur, y1 - y0 - 1]);
      yEdges.forEach(function (ye) { xEdges.forEach(function (xe) {
        const w = (xe[1] - xe[0] + 1) / ratio, h = (ye[1] - ye[0] + 1) / ratio;
        if (w >= 12 && h >= 8) parts.push({ x: (x0 + xe[0]) / ratio, yTop: (y0 + ye[0]) / ratio, w: w, h: h, color: r.color });
      }); });
      return parts.length ? parts : [r];
    }
    const split = [];
    out.forEach(function (r) { if (Math.min(r.w, r.h) > 5) Array.prototype.push.apply(split, splitAt(r)); else split.push(r); });
    out.length = 0; Array.prototype.push.apply(out, split);
    // Thin lines hugging the edge of a bigger filled region are the anti-aliased edge of that region
    // (a blend of the two colours), not real rules: drop them so they do not glue all regions together.
    const big = out.filter(function (r) { return Math.min(r.w, r.h) > 5; });
    return out.filter(function (t) {
      if (Math.min(t.w, t.h) > 5) return true;
      const horiz = t.w >= t.h;
      return !big.some(function (b) {
        if (horiz) {
          const ov = Math.min(t.x + t.w, b.x + b.w) - Math.max(t.x, b.x);
          return ov >= 0.7 * t.w && t.yTop >= b.yTop - 2.5 && t.yTop + t.h <= b.yTop + b.h + 2.5 &&
            (Math.abs(t.yTop - b.yTop) <= 2.5 || Math.abs(t.yTop + t.h - (b.yTop + b.h)) <= 2.5);
        }
        const ov = Math.min(t.yTop + t.h, b.yTop + b.h) - Math.max(t.yTop, b.yTop);
        return ov >= 0.7 * t.h && t.x >= b.x - 2.5 && t.x + t.w <= b.x + b.w + 2.5 &&
          (Math.abs(t.x - b.x) <= 2.5 || Math.abs(t.x + t.w - (b.x + b.w)) <= 2.5);
      });
    });
  }

  // ---------------- page selection ("1-5", "1,2", "1-3,7") ----------------
  function parsePageSelection(str, numPages) {
    const out = [];
    String(str || '').split(',').forEach(function (tok) {
      tok = tok.trim(); if (!tok) return;
      const m = tok.match(/^(\d+)\s*(?:-\s*(\d+))?$/);
      if (!m) throw new Error('Page selection "' + tok + '" is not valid. Use e.g. 1-5 or 1,2 or 1-3,7.');
      const a = parseInt(m[1], 10), b = m[2] ? parseInt(m[2], 10) : a;
      if (a < 1 || b < a || b > numPages) throw new Error('Page selection "' + tok + '" is outside this file (it has ' + numPages + ' page(s)).');
      for (let p = a; p <= b; p++) if (out.indexOf(p) === -1) out.push(p);
    });
    if (!out.length) throw new Error('Select at least one page.');
    return out.sort(function (x, y) { return x - y; });
  }
  async function subsetPdf(buf, pages) {
    const src = await PDFLib.PDFDocument.load(buf);
    // a file that was saved with incremental updates can hold objects with generation number > 0 (e.g. the catalog as "7 1"):
    // pdf-lib writes every generation as 0, which breaks the file, so such a file is always rebuilt (copied into a new document)
    let oddGeneration = false;
    src.context.enumerateIndirectObjects().forEach(function (e) { if (e[0].generationNumber) oddGeneration = true; });
    if (!oddGeneration && pages.length === src.getPageCount() && pages.every(function (p, i) { return p === i + 1; })) return null;   // all pages: keep the file as is
    const dst = await PDFLib.PDFDocument.create();
    const copied = await dst.copyPages(src, pages.map(function (p) { return p - 1; }));
    copied.forEach(function (p) { dst.addPage(p); });
    const bytes = await dst.save();
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  }

  // ---------------- rotated pages ----------------
  // A page with /Rotate 90/180/270 is shown turned, but its content is stored upright. Everything after this step
  // (detection, cover boxes, translated text) works on the page as it is SHOWN, so each such page is rebuilt with the
  // turn baked into its content (matrix wrapped around the page content), the page size swapped for 90/270 and
  // /Rotate set to 0. Annotation rectangles are turned the same way. Returns null when no page is rotated.
  // A PDF that was edited and saved again by appending (an incremental update) can hold two versions of an object under the same
  // number with different generation numbers (for example the catalog as 10 0 and 10 1). The file written from it then points at
  // "10 1" while its cross-reference table only knows "10", and strict readers reject it or show one page. When a loaded document
  // has such objects its pages are copied into a fresh document (all numbers start again at generation 0) before it is saved.
  async function saveClean(doc) {
    let hasGen = false;
    doc.context.enumerateIndirectObjects().forEach(function (pair) { if (pair[0].generationNumber > 0) hasGen = true; });
    if (!hasGen) return await doc.save({ useObjectStreams: false });
    const fresh = await PDFLib.PDFDocument.create();
    const copied = await fresh.copyPages(doc, doc.getPageIndices());
    copied.forEach(function (pg) { fresh.addPage(pg); });
    log('The PDF holds objects with generation numbers (an edited file) - pages were copied into a clean document before saving.');
    return await fresh.save({ useObjectStreams: false });
  }

  // A scan that carries an old hidden OCR layer (invisible text drawn over one full-page picture). That layer
  // was made by another tool and may not match how the picture is turned, so it is not trusted: such a page is
  // reported here, its hidden text is cut out of the page, and the page then counts as a scanned page (fresh OCR).
  async function pageIsImageWithHiddenText(jp) {
    const OPS = pdfjsLib.OPS;
    const ol = await jp.getOperatorList();
    const view = jp.view, pageArea = Math.abs((view[2] - view[0]) * (view[3] - view[1]));
    function mul(m1, m2) { return [m1[0]*m2[0]+m1[1]*m2[2], m1[0]*m2[1]+m1[1]*m2[3], m1[2]*m2[0]+m1[3]*m2[2], m1[2]*m2[1]+m1[3]*m2[3], m1[4]*m2[0]+m1[5]*m2[2]+m2[4], m1[4]*m2[1]+m1[5]*m2[3]+m2[5]]; }
    let ctm = [1, 0, 0, 1, 0, 0], mode = 0;
    const stack = [];
    let hidden = 0, visible = 0, bigImage = false;
    const showOps = [OPS.showText, OPS.showSpacedText, OPS.nextLineShowText, OPS.nextLineSetSpacingShowText];
    const imgOps = [OPS.paintImageXObject, OPS.paintInlineImageXObject, OPS.paintImageMaskXObject, OPS.paintJpegXObject];
    for (let i = 0; i < ol.fnArray.length; i++) {
      const fn = ol.fnArray[i], a = ol.argsArray[i] || [];
      if (fn === OPS.save) stack.push([ctm.slice(), mode]);
      else if (fn === OPS.restore) { if (stack.length) { const t = stack.pop(); ctm = t[0]; mode = t[1]; } }
      else if (fn === OPS.transform) ctm = mul(a, ctm);
      else if (fn === (OPS.setTextRenderingMode !== undefined ? OPS.setTextRenderingMode : OPS.setTextRenderMode)) mode = a[0];
      else if (showOps.indexOf(fn) >= 0) { if (mode === 3) hidden++; else visible++; }
      else if (imgOps.indexOf(fn) >= 0) { if (pageArea > 0 && Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2]) >= 0.6 * pageArea) bigImage = true; }
    }
    return hidden > 0 && visible === 0 && bigImage;
  }
  // drops every text block drawn in the invisible render mode (3 Tr) from the page's content streams
  function stripHiddenText(doc, page) {
    const ctx = doc.context, P = PDFLib;
    const contents = page.node.Contents();
    const streams = [];
    if (contents instanceof P.PDFArray) { for (let i = 0; i < contents.size(); i++) streams.push(contents.lookup(i)); }
    else if (contents) streams.push(contents);
    let text = '';
    streams.forEach(function (st) {
      let bytes; try { bytes = P.decodePDFRawStream(st).decode(); } catch (e) { bytes = st.getContents ? st.getContents() : new Uint8Array(0); }
      for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      text += '\n';
    });
    let mode = 0, removed = 0;
    const out = text.replace(/\bBT\b[\s\S]*?\bET\b/g, function (blk) {
      const m = blk.match(/(\d)\s+Tr\b/g);
      if (m) mode = Number(m[m.length - 1].trim().charAt(0));
      if (mode === 3) { removed++; return ''; }
      return blk;
    });
    if (!removed) return 0;
    const u8 = new Uint8Array(out.length);
    for (let i = 0; i < out.length; i++) u8[i] = out.charCodeAt(i) & 255;
    page.node.set(P.PDFName.of('Contents'), ctx.register(ctx.flateStream(u8)));
    return removed;
  }

  // A PDF that is encrypted (owner password / permissions only) cannot be loaded by pdf-lib: the server saves it again without the encryption.
  async function unlockPdfIfEncrypted(buf) {
    try { await PDFLib.PDFDocument.load(buf.slice(0)); return buf; }
    catch (e) { if (!/encrypted/i.test(String(e && e.message || e))) return buf; }
    log('The PDF is encrypted - removing the protection first...');
    const bytes = new Uint8Array(buf); let bin = '';
    for (let i = 0; i < bytes.length; i += 32768) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768));
    const fetcher = window.authFetch || window.fetch;
    const r = await fetcher('/api/translation/decrypt-pdf', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pdfBase64: btoa(bin) }) });
    const d = await r.json();
    if (!d || !d.ok) throw new Error((d && d.error) || 'The encrypted PDF could not be opened.');
    const raw = atob(d.pdfBase64); const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out.buffer;
  }

  async function normalizePageRotation(buf) {
    const doc = await PDFLib.PDFDocument.load(buf);
    const pages = doc.getPages();
    // angle (clockwise, multiple of 90) at which most of the text is SHOWN on each page, measured with pdf.js
    // (its viewport already includes /Rotate). Text shown turned by theta is turned back by theta.
    const shown = [];
    const stripped = new Set();   // pages that were a picture + old hidden OCR text: the text is removed, the page is turned the way it is DISPLAYED
    const jsDoc = await pdfjsLib.getDocument({ data: buf.slice(0) }).promise;
    for (let i = 1; i <= jsDoc.numPages; i++) {
      const jp = await jsDoc.getPage(i);
      const vp = jp.getViewport({ scale: 1 });
      const tc = await jp.getTextContent();
      const w = { 0: 0, 90: 0, 180: 0, 270: 0 };
      tc.items.forEach(function (it) {
        const n = String(it.str || '').trim().length; if (n < 2) return;
        const m = pdfjsLib.Util.transform(vp.transform, it.transform);
        if (m[0] * m[3] - m[1] * m[2] >= 0) return;   // (the viewport flips y, so real text has a negative determinant here) a mirrored matrix (e.g. an OCR layer writing right-to-left words with a negative x scale) is not a turned page
        let a = Math.atan2(m[1], m[0]) * 180 / Math.PI; a = ((a % 360) + 360) % 360;
        const q = Math.round(a / 90) * 90;
        if (Math.abs(a - q) > 15) return;          // skewed / arbitrary angle: not counted
        w[q % 360] += n;
      });
      let best = 0; [90, 180, 270].forEach(function (q) { if (w[q] > w[best]) best = q; });
      // a picture + hidden text layer (turned or not): the layer was made by another tool and is not trusted (see pageIsImageWithHiddenText)
      if (w[best] > 0) {
        let oldLayer = false;
        try { oldLayer = await pageIsImageWithHiddenText(jp); } catch (e) { oldLayer = false; }
        if (oldLayer) {
          try { if (stripHiddenText(doc, pages[i - 1])) { stripped.add(i - 1); shown.push(0); log('Page ' + i + ': old hidden text layer removed (a scan carrying an earlier OCR layer, which is not trusted) - it will be read again with OCR.'); continue; } } catch (e) {}
        }
      }
      shown.push(w[best] > 0 ? best : 0);
    }
    let changed = stripped.size;
    pages.forEach(function (page, pi) {
      const ang = ((((page.getRotation().angle - shown[pi]) % 360) + 360) % 360);
      if (!ang && !page.getRotation().angle) return;
      if (!ang) { page.node.set(PDFLib.PDFName.of('Rotate'), PDFLib.PDFNumber.of(0)); changed++; return; }
      const mb = page.getMediaBox();
      const x0 = mb.x, y0 = mb.y, W = mb.width, H = mb.height;
      let m, nw, nh;
      if (ang === 90) { m = [0, -1, 1, 0, 0, W]; nw = H; nh = W; }
      else if (ang === 180) { m = [-1, 0, 0, -1, W, H]; nw = W; nh = H; }
      else if (ang === 270) { m = [0, 1, -1, 0, H, 0]; nw = H; nh = W; }
      else return;
      // move the media-box origin to (0,0) first, then turn
      const e = m[4] - m[0] * x0 - m[2] * y0, f = m[5] - m[1] * x0 - m[3] * y0;
      const cm = [m[0], m[1], m[2], m[3], e, f];
      const ctx = doc.context;
      const pre = ctx.register(ctx.stream('q ' + cm.map(function (v) { return Number(v.toFixed(6)); }).join(' ') + ' cm\n'));
      const post = ctx.register(ctx.stream('\nQ'));
      const contents = page.node.Contents();
      const list = [pre];
      if (contents instanceof PDFLib.PDFArray) { for (let i = 0; i < contents.size(); i++) list.push(contents.get(i)); }
      else if (contents) { list.push(page.node.get(PDFLib.PDFName.of('Contents'))); }
      list.push(post);
      page.node.set(PDFLib.PDFName.of('Contents'), ctx.obj(list));
      // annotations: turn the rectangle
      const annots = page.node.lookup(PDFLib.PDFName.of('Annots'));
      if (annots && annots.size) {
        for (let i = 0; i < annots.size(); i++) {
          const a = annots.lookup(i);
          if (!a || !a.lookup) continue;
          const r = a.lookup(PDFLib.PDFName.of('Rect'));
          if (!r || r.size() < 4) continue;
          const xs = [r.lookup(0).asNumber(), r.lookup(2).asNumber()], ys = [r.lookup(1).asNumber(), r.lookup(3).asNumber()];
          const pts = [[xs[0], ys[0]], [xs[1], ys[1]]].map(function (p) { return [cm[0] * p[0] + cm[2] * p[1] + cm[4], cm[1] * p[0] + cm[3] * p[1] + cm[5]]; });
          a.set(PDFLib.PDFName.of('Rect'), ctx.obj([Math.min(pts[0][0], pts[1][0]), Math.min(pts[0][1], pts[1][1]), Math.max(pts[0][0], pts[1][0]), Math.max(pts[0][1], pts[1][1])]));
        }
      }
      page.node.set(PDFLib.PDFName.of('MediaBox'), ctx.obj([0, 0, nw, nh]));
      page.node.delete(PDFLib.PDFName.of('CropBox')); page.node.delete(PDFLib.PDFName.of('TrimBox')); page.node.delete(PDFLib.PDFName.of('BleedBox')); page.node.delete(PDFLib.PDFName.of('ArtBox'));
      page.node.set(PDFLib.PDFName.of('Rotate'), PDFLib.PDFNumber.of(0));
      changed++;
    });
    if (!changed) return null;
    const bytes = await saveClean(doc);
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  }

  // ---------------- "convert every page to an image first" ----------------
  async function rasterizePdf(buf, dpi) {
    const doc = await pdfjsLib.getDocument({ data: buf.slice(0) }).promise;
    const out = await PDFLib.PDFDocument.create();
    const scale = (dpi || 150) / 72;
    for (let pn = 1; pn <= doc.numPages; pn++) {
      checkStop();
      const page = await doc.getPage(pn);
      const base = page.getViewport({ scale: 1 });
      const vp = page.getViewport({ scale: scale });
      const cv = document.createElement('canvas');
      cv.width = Math.ceil(vp.width); cv.height = Math.ceil(vp.height);
      const ctx = cv.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cv.width, cv.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      const jpg = cv.toDataURL('image/jpeg', 0.88).split(',')[1];
      const bin = atob(jpg), bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const img = await out.embedJpg(bytes);
      const p = out.addPage([base.width, base.height]);
      p.drawImage(img, { x: 0, y: 0, width: base.width, height: base.height });
    }
    const bytes2 = await out.save();
    return bytes2.buffer.slice(bytes2.byteOffset, bytes2.byteOffset + bytes2.byteLength);
  }

  // ---------------- STEP 1 (hybrid): per-page OCR router (Tesseract / Azure) ----------------
  // digital page            -> no OCR
  // scanned page            -> Tesseract first; page confidence >= threshold -> keep Tesseract result,
  //                            below threshold -> that page goes to Azure (all such pages in ONE mini PDF)
  function checkStop() { if (_abort && _abort.signal && _abort.signal.aborted) throw new Error('Stopped by user.'); }

  async function tesseractOcrPages(buf, pagesList, cfg) {
    const TS = (typeof Tesseract !== 'undefined') ? Tesseract : null;
    if (!TS) throw new Error('Tesseract.js is not loaded (the script from the CDN could not be fetched).');
    const langs = String(cfg.tessLangs || 'eng').trim() || 'eng';
    log('Tesseract: loading language data (' + langs + ') - first time can take a while...');
    const worker = await TS.createWorker(langs, 1, Object.assign({}, cfg.tessOptions || {}));
    const doc = await pdfjsLib.getDocument({ data: buf.slice(0) }).promise;
    const out = [];
    try {
      for (const pn of pagesList) {
        checkStop();
        const page = await doc.getPage(pn);
        const base = page.getViewport({ scale: 1 });
        let scale = 3;
        while (scale > 1 && base.width * scale * base.height * scale > 30e6) scale -= 0.5;
        const vp = page.getViewport({ scale: scale });
        const cv = document.createElement('canvas');
        cv.width = Math.ceil(vp.width); cv.height = Math.ceil(vp.height);
        const ctx = cv.getContext('2d');
        ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cv.width, cv.height);
        await page.render({ canvasContext: ctx, viewport: vp }).promise;
        const ret = await worker.recognize(cv.toDataURL('image/png'));
        const words = [];
        let sum = 0;
        // Tesseract word boxes hug the ink (a word without tall letters is shorter, one with descenders reaches
        // lower), which makes sizes and baselines jump from word to word. All words of one Tesseract line
        // therefore share the line's top and bottom (the union of its words).
        const lineOf = new Map();
        ((ret && ret.data && ret.data.lines) || []).forEach(function (ln) {
          const ws = (ln.words || []).filter(function (w) { return w && w.bbox && String(w.text || '').trim(); });
          if (!ws.length) return;
          const top = Math.min.apply(null, ws.map(function (w) { return w.bbox.y0; }));
          const bot = Math.max.apply(null, ws.map(function (w) { return w.bbox.y1; }));
          ws.forEach(function (w) { lineOf.set(w, { y0: top, y1: bot }); });
        });
        const allWords = (ret && ret.data && ret.data.words) || [];
        allWords.forEach(function (w) {
          const t = String(w.text || '').trim();
          if (!t || !w.bbox) return;
          const lv = lineOf.get(w);
          const x0 = w.bbox.x0 / scale / 72, y0 = (lv ? lv.y0 : w.bbox.y0) / scale / 72, x1 = w.bbox.x1 / scale / 72, y1 = (lv ? lv.y1 : w.bbox.y1) / scale / 72;
          words.push({ content: t, polygon: [x0, y0, x1, y0, x1, y1, x0, y1] });
          sum += Number(w.confidence) || 0;
        });
        const conf = words.length ? sum / words.length : 0;
        out.push({ pageNumber: pn, angle: 0, width: base.width / 72, height: base.height / 72, words: words, confidence: conf });
      }
    } finally { try { await worker.terminate(); } catch (e) {} }
    return out;
  }

  // ---- language detection for Tesseract (asks OpenRouter which languages the scan contains) ----
  const OCR_LANG_CODES = {
    eng: 'English', ara: 'Arabic', hin: 'Hindi', urd: 'Urdu', tam: 'Tamil', fra: 'French', spa: 'Spanish', deu: 'German',
    ita: 'Italian', por: 'Portuguese', rus: 'Russian', chi_sim: 'Chinese (Simplified)', chi_tra: 'Chinese (Traditional)',
    jpn: 'Japanese', kor: 'Korean', ben: 'Bengali', guj: 'Gujarati', pan: 'Punjabi (Gurmukhi)', mar: 'Marathi', tel: 'Telugu',
    kan: 'Kannada', mal: 'Malayalam', nep: 'Nepali', tur: 'Turkish', fas: 'Persian (Farsi)', heb: 'Hebrew', tha: 'Thai',
    vie: 'Vietnamese', nld: 'Dutch', pol: 'Polish', ukr: 'Ukrainian', ell: 'Greek', ind: 'Indonesian'
  };

  async function detectOcrLanguages(buf, pagesList, cfg) {
    const doc = await pdfjsLib.getDocument({ data: buf.slice(0) }).promise;
    // up to 3 scanned pages spread over the document (first, middle, last)
    const pick = [];
    [0, Math.floor((pagesList.length - 1) / 2), pagesList.length - 1].forEach(function (i) {
      if (pagesList[i] != null && pick.indexOf(pagesList[i]) === -1) pick.push(pagesList[i]);
    });
    const content = [{ type: 'text', text: 'These are ' + pick.length + ' scanned page(s) of one document. Which languages is the printed or handwritten text written in?' }];
    for (const pn of pick) {
      const page = await doc.getPage(pn);
      const base = page.getViewport({ scale: 1 });
      const sc = Math.min(2, 1600 / Math.max(base.width, base.height));
      const vp = page.getViewport({ scale: sc });
      const cv = document.createElement('canvas');
      cv.width = Math.ceil(vp.width); cv.height = Math.ceil(vp.height);
      const ctx = cv.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cv.width, cv.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      content.push({ type: 'image_url', image_url: { url: cv.toDataURL('image/jpeg', 0.75) } });
    }
    const list = Object.keys(OCR_LANG_CODES).map(function (k) { return k + ' = ' + OCR_LANG_CODES[k]; }).join('; ');
    const sys = 'You identify the languages of text in scanned document pages so an OCR engine can be configured. ' +
      'Reply with ONLY a JSON object {"languages":["code1","code2"]}. Use ONLY codes from this list: ' + list + '. ' +
      'Include every language that has a meaningful amount of text on the pages (also small text such as headers, footers, stamps), most text first, at most 4. ' +
      'If a language is not in the list, use the closest listed language that uses the same script.';
    const resp = await _visionFetch({ model: cfg.model, temperature: 0, max_tokens: 400,
      reasoning: { effort: 'none' }, response_format: { type: 'json_object' },
      messages: [{ role: 'system', content: sys }, { role: 'user', content: content }] });
    if (!resp.ok) { let t = ''; try { t = (await resp.text()).slice(0, 200); } catch (e) {} throw new Error('OpenRouter HTTP ' + resp.status + ' ' + t); }
    const j = await resp.json();
    let txt = (j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '';
    if (Array.isArray(txt)) txt = txt.map(function (p) { return p && p.text ? p.text : ''; }).join('');
    const m = String(txt).match(/\{[\s\S]*\}/);
    const arr = m ? (JSON.parse(m[0]).languages || []) : [];
    const codes = [];
    arr.forEach(function (c) { c = String(c || '').trim().toLowerCase(); if (OCR_LANG_CODES[c] && codes.indexOf(c) === -1) codes.push(c); });
    if (!codes.length) throw new Error('OpenRouter returned no usable language code: ' + String(txt).slice(0, 120));
    return codes.slice(0, 4);
  }

  async function miniPdf(buf, pagesList) {
    const src = await PDFLib.PDFDocument.load(buf);
    const dst = await PDFLib.PDFDocument.create();
    const copied = await dst.copyPages(src, pagesList.map(function (p) { return p - 1; }));
    copied.forEach(function (p) { dst.addPage(p); });
    return await dst.save();
  }

  // Reads the given pages with Azure. The free resource (if the server has one) takes them two pages at a time - that is all
  // its tier gives per file; when it refuses (monthly pages used up, too many calls, not set up) the rest goes in ONE file to the
  // paid resource. Every page that comes back is handed to onPages at once, so a failure later does not lose the earlier pages.
  const _azurePages = { free: 0, paid: 0 };   // pages Azure read in this run: on the free resource / on the paid one
  async function azureReadPages(buf, pagesList, cfg, onPages) {
    const FREE_CHUNK = 2;
    let remaining = pagesList.slice();
    let freeOn = cfg.azureFree !== false;
    while (remaining.length) {
      checkStop();
      const chunk = freeOn ? remaining.slice(0, FREE_CHUNK) : remaining.slice();
      const tier = freeOn ? 'free' : 'paid';
      log('Sending page(s) ' + pagesParam(chunk) + ' to Azure (' + (tier === 'free' ? 'free tier, 2 pages at a time' : 'paid tier, one file') + ')...');
      _apiCalls.azure++;
      log('Azure OCR > Sent > ' + tier + ' > pages ' + pagesParam(chunk));
      const mini = await miniPdf(buf, chunk);
      let result;
      try {
        result = await azureAnalyze(mini.buffer.slice(mini.byteOffset, mini.byteOffset + mini.byteLength), cfg, null, tier);
      } catch (e) {
        if (_abort && _abort.signal && _abort.signal.aborted) throw e;
        if (tier === 'free') {
          freeOn = false;
          log('Azure free tier did not take page(s) ' + pagesParam(chunk) + ' (' + e.message + ') - the paid tier reads the remaining page(s).', 'warn');
          continue;
        }
        throw e;
      }
      const got = [];
      (result.pages || []).forEach(function (pg) {
        const orig = chunk[(pg.pageNumber || 1) - 1];
        if (!orig) return;
        pg.pageNumber = orig; got.push(pg);
      });
      onPages(got);
      _azurePages[tier] += got.length;
      log('Azure OCR > Received > ' + tier + ' > pages ' + pagesParam(got.map(function (g) { return g.pageNumber; })));
      remaining = remaining.filter(function (n) { return chunk.indexOf(n) < 0; });   // a page Azure left out of its answer is not asked again: Tesseract takes it
      if (tier === 'paid') break;   // the paid call carried every remaining page: whatever it did not return goes to Tesseract
    }
  }

  async function ocrSearchablePdf(buf, cfg) {
    const sc = await findScannedPages(buf);
    if (sc.scanned.length === 0) {
      log('All ' + sc.numPages + ' page(s) already have a text layer - no OCR needed.');
      return { blob: null, pagesOcred: [], numPages: sc.numPages, engines: {} };
    }
    const digital = sc.numPages - sc.scanned.length;
    log('Pages: ' + sc.numPages + ' total, ' + digital + ' digital (no OCR), ' + sc.scanned.length + ' scanned (' + pagesParam(sc.scanned) + ').');
    const engines = {};
    const ocrPages = [];
    // Azure reads every scanned page (all in one file, nothing to measure beforehand). Tesseract only takes the pages Azure could
    // not give: when Azure is not set up, or fails after its tries, or leaves a page out of its answer.
    let missing = sc.scanned.slice();
    if (cfg.azure) {
      const azureTries = 3, azureWaits = (cfg.azureWaitsMs || [3000, 8000]);
      for (let attempt = 1; attempt <= azureTries && missing.length; attempt++) {
        checkStop();
        try {
          log('Azure OCR for ' + missing.length + ' page(s) (' + pagesParam(missing) + ')' + (attempt > 1 ? ' (try ' + attempt + '/' + azureTries + ')' : '') + '...');
          await azureReadPages(buf, missing, cfg, function (got) {
            got.forEach(function (pg) { if (!engines[pg.pageNumber]) { engines[pg.pageNumber] = 'azure'; ocrPages.push(pg); } });
          });
          missing = sc.scanned.filter(function (n) { return !engines[n]; });
          if (missing.length) log('Azure gave no result for page(s) ' + pagesParam(missing) + '.', 'warn');
          break;
        } catch (e) {
          if (_abort && _abort.signal && _abort.signal.aborted) throw e;
          if (e && e.noRetry) { log('Azure OCR is not set up on the server (' + e.message + ') - the scanned pages go to Tesseract.', 'warn'); break; }
          log('Azure failed: ' + e.message + (attempt < azureTries ? ' - trying again...' : ''), 'warn');
          if (attempt < azureTries) await _sleep(azureWaits[attempt - 1] != null ? azureWaits[attempt - 1] : 8000);
        }
      }
    } else {
      log('Azure OCR is switched off - the scanned pages go to Tesseract.', 'warn');
    }
    if (missing.length) {
      checkStop();
      if (typeof Tesseract === 'undefined') throw new Error('Pages ' + pagesParam(missing) + ' could not be read by Azure and Tesseract.js is not available.');
      log('Fallback: Tesseract reads page(s) ' + pagesParam(missing) + '.', 'warn');
      let langs = null;
      if (cfg.detectLanguages) {
        try {
          log('Asking OpenRouter which languages the pages contain...');
          const codes = await detectOcrLanguages(buf, missing, cfg);
          langs = codes.join('+');
          log('Detected language(s): ' + codes.map(function (c) { return OCR_LANG_CODES[c] + ' (' + c + ')'; }).join(', ') + ' -> Tesseract will use "' + langs + '".');
        } catch (e) {
          if (_abort && _abort.signal && _abort.signal.aborted) throw e;
          log('Language detection failed (' + e.message + ') - using the fallback language field instead.', 'warn');
        }
      } else {
        log('Language detection is switched off - using the fallback language for Tesseract.', 'warn');
      }
      const tess = await tesseractOcrPages(buf, missing, Object.assign({}, cfg, { tessLangs: langs || cfg.tessLangs }));
      tess.forEach(function (tp) {
        log('Page ' + tp.pageNumber + ': Tesseract (fallback), confidence ' + tp.confidence.toFixed(1) + '% (' + tp.words.length + ' words)' + (tp.confidence < 50 ? ' - low, please check this page' : ''), tp.confidence < 50 ? 'warn' : undefined);
        engines[tp.pageNumber] = 'tesseract (fallback)'; ocrPages.push(tp);
      });
    }
    ocrPages.sort(function (a, b) { return a.pageNumber - b.pageNumber; });
    log('Writing invisible text layer...');
    const out = await buildSearchablePdf(buf, { pages: ocrPages });
    let textBlob = null;
    if (cfg.textOnlyCopy) textBlob = (await buildSearchablePdf(buf, { pages: ocrPages }, { textOnly: true })).blob;
    if (_azurePages.free + _azurePages.paid > 0) log('Azure OCR > Pages read: ' + _azurePages.free + ' on the free tier, ' + _azurePages.paid + ' on the paid tier (billed).');
    log('Searchable PDF ready: ' + out.words + ' word(s) added. Engines: ' + Object.keys(engines).map(function (k) { return 'p' + k + '=' + engines[k]; }).join(', '));
    return { blob: out.blob, textBlob: textBlob, pagesOcred: sc.scanned, numPages: sc.numPages, words: out.words, engines: engines };
  }

  // ---------------- STEP 2: detect images / tables / vectors / annotations ----------------
  async function detectContent(buf) {
    log('Detecting regions and layout...');
    const base = await buildBasePdf(buf, { downloadBase: false, boxMode: 'with' });
    let withBoxBlob = new Blob([await base.pdfDoc.save()], { type: 'application/pdf' });
    const pageData = base.pageData;
    const droppedKeys = new Set();
    const pageNumbers = Array.from(pageData.keys()).sort(function (a, b) { return a - b; });
    // Marks that repeat on every page of a scanned document (a logo, a letterhead, a stamp seen through the paper) are part of the
    // picture, not text to translate: a short text box (3 words or fewer) that sits at the same place with the same text on two or
    // more pages, and a rotated text fragment at the same place on two or more pages, are left as they are.
    (function dropRepeatedMarks() {
      const norm = function (t) { return String(t || '').replace(/<[^>]*>/g, '').replace(/[\s\u200B-\u200F\u202A-\u202E]+/g, '').toLowerCase(); };
      const words = function (t) { return String(t || '').replace(/<[^>]*>/g, '').trim().split(/\s+/).filter(Boolean).length; };
      const close = function (a, b, tol) { return Math.abs(a - b) <= tol; };
      const marks = [];   // { page, box, region }
      pageNumbers.forEach(function (pn) {
        // the typical text size of the page: a short text set at 1.6 times that size or more (a logo's lettering) that repeats at the same place on other pages is a logo
        const sizes0 = [];
        pageData.get(pn).pageRegions.forEach(function (r) { (r.blue_boxes || []).forEach(function (b) { if (b.pic && b.fontSize > 0) sizes0.push(b.fontSize); }); });
        sizes0.sort(function (a, b) { return a - b; });
        const pageMed = sizes0.length >= 5 ? sizes0[Math.floor((sizes0.length - 1) / 2)] : 0;
        pageData.get(pn).pageRegions.forEach(function (r) {
          (r.blue_boxes || []).forEach(function (b) {
            if (!(b.pic || (r.region_type === 'rotated' && pageData.get(pn).textItems.some(function (it) { return it.pic; })))) return;
            if (r.region_type === 'rotated') marks.push({ page: pn, b: b, r: r, rot: true });
            else if (r.region_type === 'green' && words(b.text) <= 4 && !(/\p{L}{4,}/u.test(String(b.text || '').replace(/<[^>]*>/g, '')))) marks.push({ page: pn, b: b, r: r, rot: false });
            else if (r.region_type === 'green' && pageMed > 0 && words(b.text) <= 3 && b.fontSize >= 1.6 * pageMed) marks.push({ page: pn, b: b, r: r, rot: false, logo: true });
          });
        });
      });
      const drop = new Set();
      const multiPage = pageNumbers.length >= 2;
      // a picture box with only one or two letters and no digit (a cut-off stroke of a logo read as text) is noise
      // ...unless it is a real short word of the text: it sits on the same row as another text box (part of a line), or its left edge
      // lines up with at least two other text boxes of the page (a short line such as "AND" / "ET" in the text column).
      const partOfText = function (m) {
        const others = [];
        pageData.get(m.page).pageRegions.forEach(function (r) { (r.blue_boxes || []).forEach(function (b) { if (b !== m.b && b.pic && String(b.text || '').trim()) others.push(b); }); });
        const h = m.b.height || 0;
        // (a real piece of a line stands right next to the rest of its line: side by side and within about 3 font sizes - a speck lying inside
        // another box's width, or far away from it, only happens to share its row)
        const sameRow = others.some(function (o) {
          const top = Math.max(o.yTop, m.b.yTop), bot = Math.min(o.yTop + (o.height || 0), m.b.yTop + h);
          if (!(bot - top >= 0.5 * Math.min(o.height || 0, h || 1))) return false;
          const side = Math.max(o.naturalLeft - m.b.naturalRight, m.b.naturalLeft - o.naturalRight);
          return side >= -2 && side <= 3 * Math.max(m.b.fontSize || 10, o.fontSize || 10);
        });
        const aligned = others.filter(function (o) { return Math.abs(o.naturalLeft - m.b.naturalLeft) <= 6; }).length >= 2;
        return sameRow || aligned;
      };
      marks.forEach(function (m) { if (!m.rot && (String(m.b.text).match(/\p{L}/gu) || []).length <= 2 && !/\p{N}/u.test(m.b.text) && !((String(m.b.text).match(/\p{L}/gu) || []).length >= 1 && partOfText(m))) drop.add(m.b); });
      // a small coloured fragment of text (a piece of a coloured logo or stamp) is not body text
      (function () {
        marks.forEach(function (m) {
          if (m.rot) return;
          const c = String(m.b.color || '000000'), v = [0, 2, 4].map(function (i) { return parseInt(c.substr(i, 2), 16) || 0; });
          if (Math.max.apply(null, v) - Math.min.apply(null, v) > 30 && words(m.b.text) <= 2 && (String(m.b.text).match(/\p{L}/gu) || []).length <= 12) drop.add(m.b);
        });
      })();
      marks.forEach(function (m) {
        if (!multiPage) return;
        const seenElsewhere = marks.some(function (o) {
          if (o.page === m.page || o.rot !== m.rot) return false;
          if (m.rot) {
            const A = m.r.region_box, B = o.r.region_box;
            return close(A.left, B.left, 8) && close(A.top, B.top, 8) && close(A.w, B.w, 6) && close(A.h, B.h, 6);
          }
          return norm(o.b.text) === norm(m.b.text) && norm(m.b.text).length > 0
            && close(o.b.naturalLeft, m.b.naturalLeft, 6) && close(o.b.yTop, m.b.yTop, 6);
        });
        if (seenElsewhere) drop.add(m.b);
      });
      // Stamp / seal text on a picture: dark, clearly coloured ink (blue / red / purple), set smaller than the typed text of the same page
      // (the page's own text is black or grey). It belongs to the stamp picture, not to the typed text, so it is left exactly as it is.
      let stampCount = 0;
      (function () {
        const rgb = function (b) { const c = String(b.color || '000000'); return [0, 2, 4].map(function (i) { return parseInt(c.substr(i, 2), 16) || 0; }); };
        pageNumbers.forEach(function (pn) {
          const boxes = [];
          pageData.get(pn).pageRegions.forEach(function (r) { if (r.region_type === 'green') (r.blue_boxes || []).forEach(function (b) { if (b.pic && String(b.text || '').trim()) boxes.push(b); }); });
          const plain = boxes.filter(function (b) { const v = rgb(b); return Math.max.apply(null, v) - Math.min.apply(null, v) <= 30 && b.fontSize > 0; }).map(function (b) { return b.fontSize; }).sort(function (a, b) { return a - b; });
          if (plain.length < 3) return;
          const body = plain[Math.floor((plain.length - 1) / 2)];
          boxes.forEach(function (b) {
            const v = rgb(b), sat = Math.max.apply(null, v) - Math.min.apply(null, v), lum = 0.299 * v[0] + 0.587 * v[1] + 0.114 * v[2];
            if (sat > 60 && lum < 170 && b.fontSize > 0 && b.fontSize <= 0.8 * body && !drop.has(b)) { drop.add(b); stampCount++; }
          });
          // Handwriting (a pen note beside a signature): read by the OCR as a few words set much LARGER than the typed text of the page, in an ink that
          // is not the neutral grey-black of print. It is a picture of a person's hand, not text to translate: left as it is.
          const allSizes = boxes.filter(function (b) { return b.fontSize > 0; }).map(function (b) { return b.fontSize; }).sort(function (a, b) { return a - b; });
          if (allSizes.length < 3) return;
          const med = allSizes[Math.floor((allSizes.length - 1) / 2)];
          boxes.forEach(function (b) {
            const v = rgb(b), sat = Math.max.apply(null, v) - Math.min.apply(null, v);
            if (sat >= 12 && b.fontSize >= 1.6 * med && words(b.text) <= 8 && !drop.has(b)) { drop.add(b); stampCount++; }
          });
        });
      })();
      // The lettering of a round or slanted stamp / seal runs along a circle, so the OCR reads it as ROTATED lines. On a picture page such a line
      // whose ink is clearly coloured (blue, violet, red - the printed text of the page is grey-black) belongs to the stamp picture: left as it is.
      (function () {
        marks.forEach(function (m) {
          if (!m.rot || drop.has(m.b)) return;
          const c = String(m.b.color || '000000'), v = [0, 2, 4].map(function (i) { return parseInt(c.substr(i, 2), 16) || 0; });
          if (Math.max.apply(null, v) - Math.min.apply(null, v) >= 24) { drop.add(m.b); stampCount++; }
        });
      })();
      // OCR noise from a big stamp / watermark / handwriting: the OCR reads its strokes as a few short "words" set much LARGER than the typed text
      // of the page ("I 4 &~Mrs", "0%4l8404WI%"). Such a piece has no real word (no run of 4 letters), is at least 1.5x the page's body size and
      // sits on top of a real text box. It is not text to translate (and written over the real line it would hide it): it is left as it is.
      let noiseCount = 0;
      (function () {
        const plainText = function (t) { return String(t || '').replace(/<[^>]*>/g, ''); };
        pageNumbers.forEach(function (pn) {
          const all = [];
          pageData.get(pn).pageRegions.forEach(function (r) { (r.blue_boxes || []).forEach(function (b) { if (b.pic && plainText(b.text).trim()) all.push(b); }); });
          const sizes = all.filter(function (b) { return b.fontSize > 0 && words(b.text) >= 3; }).map(function (b) { return b.fontSize; }).sort(function (a, b) { return a - b; });
          if (sizes.length < 3) return;
          const body = sizes[Math.floor((sizes.length - 1) / 2)];
          all.forEach(function (b) {
            const t = plainText(b.text).trim();
            if (drop.has(b) || !(b.fontSize >= 1.5 * body) || t.length > 24 || words(t) > 3) return;
            if (/\p{L}{4,}/u.test(t)) return;
            const h = b.height || 0;
            const onText = all.some(function (o) {
              if (o === b || words(o.text) < 3) return false;
              return Math.min(o.yTop + (o.height || 0), b.yTop + h) - Math.max(o.yTop, b.yTop) > 0;
            });
            if (onText) { drop.add(b); noiseCount++; }
          });
        });
      })();
      // Reviewer for marks that are not typed text, whatever their size: (a) a short piece (3 words at most) of CLEARLY COLOURED ink set 1.5 times larger than the typed text (a logo's lettering) on a page
      // whose typed text is neutral grey-black, and (b) a short piece of very LIGHT ink set larger than the typed text (a watermark). Both are
      // left as they are - not translated, and so nothing is written over them.
      let markCount = 0;
      (function () {
        const rgb = function (b) { const c = String(b.color || '000000'); return [0, 2, 4].map(function (i) { return parseInt(c.substr(i, 2), 16) || 0; }); };
        pageNumbers.forEach(function (pn) {
          const all = [];
          pageData.get(pn).pageRegions.forEach(function (r) { (r.blue_boxes || []).forEach(function (b) { if (b.pic && norm(b.text) && b.fontSize > 0) all.push(b); }); });
          const neutral = all.filter(function (b) { const v = rgb(b); return Math.max.apply(null, v) - Math.min.apply(null, v) <= 30; });
          if (neutral.length < 5) return;
          const sz = neutral.map(function (b) { return b.fontSize; }).sort(function (a, b) { return a - b; });
          const body = sz[Math.floor((sz.length - 1) / 2)];
          all.forEach(function (b) {
            if (drop.has(b) || words(b.text) > 3) return;
            const v = rgb(b), sat = Math.max.apply(null, v) - Math.min.apply(null, v), lum = 0.299 * v[0] + 0.587 * v[1] + 0.114 * v[2];
            if ((sat >= 48 && lum < 200 && b.fontSize >= 1.5 * body) || (sat <= 30 && lum >= 185 && b.fontSize >= 1.5 * body)) { drop.add(b); markCount++; }
          });
        });
      })();
      if (markCount) log(markCount + ' logo / seal / watermark piece(s) (coloured or very light ink on a neutral text page) are left as they are - not translated.');
      // OCR garbage of the picture (a stroke, a stamp edge, handwriting read as letters), whatever its size: a SHORT piece that has a symbol
      // no ordinary text has in it ("S %swsaa", "~wwaw", "DE»84 O") or a few one/two-letter "words" without a digit ("ww w- a"), and no
      // real word (no run of 4 letters). It is not text to translate; it is left as it is.
      let garbageCount = 0;
      (function () {
        const plainText = function (t) { return String(t || '').replace(/<[^>]*>/g, ''); };
        pageNumbers.forEach(function (pn) {
          pageData.get(pn).pageRegions.forEach(function (r) {
            (r.blue_boxes || []).forEach(function (b) {
              if (drop.has(b) || !b.pic) return;
              const t = plainText(b.text).trim();
              if (!t || t.length > 16 || /\p{L}{4,}/u.test(t)) return;
              if (!/\p{L}/u.test(t) || /^[+\-\u2212]?[\d.,\s]+%?$/.test(t)) return;   // a number / percentage is real text
              const toks = t.split(/\s+/);
              const symbol = /[%~\u00AB\u00BB\u00B9\u00A4|\\^<>_=]/.test(t);
              const noWord = toks.length >= 3 && t.length <= 8 && !/\d/.test(t) && !/\p{L}{3,}/u.test(t);
              if (symbol || noWord) { drop.add(b); garbageCount++; }
            });
          });
        });
      })();
      if (garbageCount) log(garbageCount + ' OCR garbage piece(s) (symbols / strokes read as letters, no real word) are left as they are - not translated.');
      if (!drop.size) return;
      pageNumbers.forEach(function (pn) {
        pageData.get(pn).pageRegions.forEach(function (r) { (r.blue_boxes || []).forEach(function (b) { if (drop.has(b)) droppedKeys.add(pn + '|' + b.id); }); });
      });
      pageNumbers.forEach(function (pn) {
        const pd = pageData.get(pn);
        pd.pageRegions.forEach(function (r) { if (r.blue_boxes) r.blue_boxes = r.blue_boxes.filter(function (b) { return !drop.has(b); }); });
        pd.pageRegions = pd.pageRegions.filter(function (r) { return r.region_type === 'red' || (r.blue_boxes && r.blue_boxes.length > 0); });
      });
      if (noiseCount) log(noiseCount + ' oversized OCR fragment(s) lying on text (stamp / watermark / handwriting read as letters) are left as they are - not translated.');
      if (drop.size - stampCount - noiseCount - markCount > 0) log((drop.size - stampCount - noiseCount - markCount) + ' text mark(s) repeated on several pages of a picture (logo / letterhead / stamp) are kept as they are.');
      if (stampCount) log(stampCount + ' stamp / seal text region(s) (coloured ink, smaller than the typed text) are left exactly as they are - not translated.');
    })();
    log('Layout detected: ' + pageNumbers.length + ' page(s), ' + pageNumbers.reduce(function (n, pn) { return n + pageData.get(pn).pageRegions.reduce(function (m, r) { return m + (r.blue_boxes || []).length; }, 0); }, 0) + ' text box(es).');
    // The With_Box file shows what is really used: when marks were left out above, it is drawn again without their boxes. That second drawing
    // takes as long as the detection itself, so it is done AFTER the translation (see translateDocument), not before it.
    // (the redraw runs after the line wrap decisions were cleared: it keeps the ones this detection used, so it shows the same boxes)
    const _decidedForRedraw = _wrapDecisions;
    const redrawWithBox = async function () {
      if (!droppedKeys.size) return withBoxBlob;
      const _prevDecisions = _wrapDecisions;
      try {
        _wrapDecisions = _decidedForRedraw;
        const base2 = await buildBasePdf(buf, { downloadBase: false, boxMode: 'with', skipIds: droppedKeys });
        withBoxBlob = new Blob([await base2.pdfDoc.save()], { type: 'application/pdf' });
      } catch (e) { log('With_Box redraw skipped: ' + (e && e.message)); } finally { _wrapDecisions = _prevDecisions; }
      return withBoxBlob;
    };
    const jsDoc = await pdfjsLib.getDocument({ data: buf.slice(0) }).promise;
    const pages = [];
    for (const pageNum of pageNumbers) {
      const pd = pageData.get(pageNum);
      const page = await jsDoc.getPage(pageNum);
      const vp = page.getViewport({ scale: 1 });
      const ops = await page.getOperatorList();
      const images = await extractPageImagesForDocx(page, 2, vp.height);
      const vec = extractPageVectorsForDocx(ops, vp.height);
      let annots = [];
      try { annots = await page.getAnnotations(); } catch (e) {}
      const annotTypes = {};
      annots.forEach(function (a) { annotTypes[a.subtype] = (annotTypes[a.subtype] || 0) + 1; });
      const red = pd.pageRegions.filter(function (r) { return r.region_type === 'red'; });
      const green = pd.pageRegions.filter(function (r) { return r.region_type === 'green'; });
      const annReg = pd.pageRegions.filter(function (r) { return r.region_type === 'annotation'; });
      const rotReg = pd.pageRegions.filter(function (r) { return r.region_type === 'rotated'; });
      const textBoxes = pd.pageRegions.reduce(function (n, r) { return n + (r.blue_boxes ? r.blue_boxes.length : 0); }, 0);
      pages.push({
        page: pageNum,
        images: images.map(function (im) { return { x: +im.x.toFixed(1), yTop: +im.yTop.toFixed(1), w: +im.w.toFixed(1), h: +im.h.toFixed(1) }; }),
        vectorRects: vec.simpleRects.length,
        vectorComplexPaths: vec.complexPaths.length,
        annotations: annotTypes,
        rectTableCellRegions: red.length,
        textRegions: green.length,
        annotationTextRegions: annReg.length,
        rotatedTextLines: rotReg.length,
        textLines: textBoxes
      });
      log('Page ' + pageNum + ': ' + images.length + ' image(s), ' + vec.simpleRects.length + ' rect(s) + ' + vec.complexPaths.length +
        ' complex path(s), ' + annots.length + ' annotation(s), ' + red.length + ' rect/table-cell region(s), ' + green.length +
        ' text region(s), ' + (rotReg.length ? rotReg.length + ' rotated text line(s) (' + rotReg.map(function (r) { return r.rot.angle + ' deg'; }).join(', ') + '), ' : '') + textBoxes + ' text line(s).');
    }
    return { pageData: pageData, pageNumbers: pageNumbers, fontForChar: base.fontForChar, withBoxBlob: withBoxBlob, redrawWithBox: redrawWithBox, pages: pages };
  }

  // ---------------- STEP 3: translate (project's agent flow) + write translated PDF ----------------
  function hexRgb(hex) {
    const h = String(hex || '000000').replace('#', '').padStart(6, '0');
    return PDFLib.rgb(parseInt(h.slice(0, 2), 16) / 255, parseInt(h.slice(2, 4), 16) / 255, parseInt(h.slice(4, 6), 16) / 255);
  }

  // Most common colour in a thin band just OUTSIDE the box (= the background
  // the original text sat on). Rect is in points, top-left origin.
  function sampleBackground(img, scale, x, yTop, w, h) {
    const counts = new Map();
    const W = img.width, H = img.height, d = img.data;
    function add(px, py) {
      if (px < 0 || py < 0 || px >= W || py >= H) return;
      const i = (py * W + px) * 4;
      const key = (d[i] >> 3) + ',' + (d[i + 1] >> 3) + ',' + (d[i + 2] >> 3);
      const e = counts.get(key);
      if (e) { e.n++; e.r += d[i]; e.g += d[i + 1]; e.b += d[i + 2]; } else counts.set(key, { n: 1, r: d[i], g: d[i + 1], b: d[i + 2] });
    }
    const x0 = Math.floor(x * scale) - 2, x1 = Math.ceil((x + w) * scale) + 2;
    const y0 = Math.floor(yTop * scale) - 2, y1 = Math.ceil((yTop + h) * scale) + 2;
    for (let px = x0; px <= x1; px++) { add(px, y0); add(px, y0 + 1); add(px, y1); add(px, y1 - 1); }
    for (let py = y0; py <= y1; py++) { add(x0, py); add(x0 + 1, py); add(x1, py); add(x1 - 1, py); }
    if (counts.size === 0) return PDFLib.rgb(1, 1, 1);
    // Neighbouring shades of one background (the grey of a scanned bar, noise, a soft gradient) count as one colour: otherwise a flat
    // colour that fills a few exact bins (the white page just outside the bar) can out-count a background spread over many bins.
    const ents = [];
    counts.forEach(function (e, k) { const p = k.split(',').map(Number); ents.push({ k: p, e: e }); });
    let best = null;
    ents.forEach(function (a) {
      let n = 0, r = 0, g = 0, b = 0;
      ents.forEach(function (o) {
        if (Math.abs(a.k[0] - o.k[0]) <= 2 && Math.abs(a.k[1] - o.k[1]) <= 2 && Math.abs(a.k[2] - o.k[2]) <= 2) { n += o.e.n; r += o.e.r; g += o.e.g; b += o.e.b; }
      });
      if (!best || n > best.n) best = { n: n, r: r, g: g, b: b };
    });
    // A box that sits tight in its cell has the cell's dark border lines on two sides of the sampled ring: if the commonest colour is dark
    // but a light colour is nearly as common (the real cell background on the other two sides), the light one is the background.
    const lumOf = function (e) { return (0.299 * e.r + 0.587 * e.g + 0.114 * e.b) / e.n; };
    if (lumOf(best) < 110) {
      let light = null;
      counts.forEach(function (e) { if (lumOf(e) > 180 && (!light || e.n > light.n)) light = e; });
      // the dark colour is counted as a whole (its shades fall in several bins): a dark band whose edge ring touches the white page on
      // one side is still a dark band; only about as much light as dark means the dark is a pair of border lines
      let darkAll = 0; counts.forEach(function (e) { if (lumOf(e) < 150) darkAll += e.n; });
      if (light && light.n >= 0.7 * Math.max(best.n, darkAll)) best = light;
    }
    return PDFLib.rgb(best.r / best.n / 255, best.g / best.n / 255, best.b / best.n / 255);
  }

  const RTL_LETTER_RE = /[֐-׿؀-ۿݐ-ݿࢠ-ࣿיִ-﷿ﹰ-﻿]/;
  const RTL_DIGIT_RE = /[٠-٩۰-۹]/;
  const MIRROR_PAIRS = { '(': ')', ')': '(', '[': ']', ']': '[', '{': '}', '}': '{', '<': '>', '>': '<', '«': '»', '»': '«' };

  // One line of a right-to-left paragraph, in the order it is drawn from left to right: the runs of the line
  // are reversed, text of the paragraph's own direction (Arabic / Hebrew letters and the spaces between them)
  // is one run, numbers and Latin words are runs of their own that keep their order. (The font itself
  // reverses and joins the letters inside one drawn run.)
  function visualSegments(lineChars, fonts, isRtl, splitAtSpaces) {
    const n = lineChars.length;
    const cls = new Array(n);
    for (let i = 0; i < n; i++) {
      const ch = lineChars[i].ch;
      if (RTL_DIGIT_RE.test(ch) || /[0-9]/.test(ch)) cls[i] = 'N';
      else if (RTL_LETTER_RE.test(ch)) cls[i] = 'R';
      else if (/\p{M}/u.test(ch)) cls[i] = i > 0 ? cls[i - 1] : 'L';
      else if (/\p{L}/u.test(ch)) cls[i] = 'L';
      else cls[i] = 'W';
    }
    const dir = new Array(n);
    for (let i = 0; i < n; i++) {
      if (cls[i] === 'R') dir[i] = 'R';
      else if (cls[i] === 'L' || cls[i] === 'N') dir[i] = 'L';
    }
    for (let i = 0; i < n;) {
      if (cls[i] !== 'W') { i++; continue; }
      let j = i; while (j < n && cls[j] === 'W') j++;
      const prev = i > 0 ? cls[i - 1] : null, next = j < n ? cls[j] : null;
      const between = prev && next && prev !== 'R' && next !== 'R';
      for (let k = i; k < j; k++) dir[k] = (isRtl ? (between ? 'L' : 'R') : (prev === 'R' && next === 'R' ? 'R' : 'L'));
      i = j;
    }
    // runs
    const runs = [];
    for (let i = 0; i < n; i++) {
      const last = runs[runs.length - 1];
      if (last && last.dir === dir[i]) last.idx.push(i); else runs.push({ dir: dir[i], idx: [i] });
    }
    const out = [];
    runs.forEach(function (run) {
      const items = run.idx.map(function (i) {
        const rc = lineChars[i];
        let f = fonts.fontFor(rc.ch, rc.bold, rc.italic), ch = rc.ch;
        if (run.dir === 'R') {
          if (cls[i] === 'W') {
            // a space or punctuation mark inside right-to-left text is written with the font of its neighbour letter
            let k = i - 1; while (k >= run.idx[0] && cls[k] !== 'R') k--;
            if (k < run.idx[0]) { k = i + 1; while (k <= run.idx[run.idx.length - 1] && cls[k] !== 'R') k++; }
            if (MIRROR_PAIRS[ch]) ch = MIRROR_PAIRS[ch];
            if (k >= run.idx[0] && k <= run.idx[run.idx.length - 1]) {
              const nf = fonts.fontFor(lineChars[k].ch, rc.bold, rc.italic);
              if (fonts.hasGlyph(nf, ch)) f = nf;   // only when the neighbour's font really has this mark (Noto Hebrew has no "." -> would be a box)
            }
          }
        }
        return { ch: fonts.drawable(f, ch), font: f, color: rc.color, u: !!rc.underline, isSp: rc.ch === ' ' };
      });
      const segs = [];
      items.forEach(function (it) {
        const last = segs[segs.length - 1];
        if (last && last.font === it.font && last.color === it.color && last.u === it.u && (!splitAtSpaces || last.sp === it.isSp)) last.text += it.ch;
        else segs.push({ text: it.ch, font: it.font, color: it.color, u: it.u, sp: splitAtSpaces && it.isSp, dir: run.dir });
      });
      segs.forEach(function (s) {
        // the font reverses any run of right-to-left script, digits of that script included: turn those back
        if (s.dir === 'L' && fonts.isShaped(s.font) && (RTL_LETTER_RE.test(s.text) || RTL_DIGIT_RE.test(s.text))) s.text = Array.from(s.text).reverse().join('');
      });
      if (run.dir === 'R' && isRtl) segs.reverse();
      out.push(segs);
    });
    if (isRtl) out.reverse();
    return Array.prototype.concat.apply([], out);
  }

  // Draws one text run glyph by glyph with the positions the font's layout gives (mark and cursive attachment),
  // which pdf-lib's drawText does not apply. Falls back to drawText when the font has no layout engine.
  function drawRun(page, fonts, text, x, y, size, color, font) {
    const fk = fonts.glyphFont(font);
    if (fk) {
      try {
        const run = fk.layout(text);
        const P = PDFLib, k = size / fk.unitsPerEm;
        page.setFont(font);
        const key = page.fontKey;
        const ops = [P.pushGraphicsState(), P.setFillingColor(color)];
        let cx = x;
        for (let i = 0; i < run.glyphs.length; i++) {
          const pos = run.positions[i];
          ops.push(P.beginText(), P.setFontAndSize(key, size),
            P.setTextMatrix(1, 0, 0, 1, cx + pos.xOffset * k, y + pos.yOffset * k),
            P.showText(P.PDFHexString.of(run.glyphs[i].id.toString(16).padStart(4, '0'))), P.endText());
          cx += pos.xAdvance * k;
        }
        ops.push(P.popGraphicsState());
        page.pushOperators.apply(page, ops);
        return;
      } catch (e) { /* fall through */ }
    }
    page.drawText(text, { x: x, y: y, size: size, font: font, color: color });
  }

  // The line boxes a placement really takes up on the page (the same wrapping drawPlacement uses): one { x0, x1, yTop, yBot } per line.
  function placementLineBoxes(p, fonts) {
    const fs = p.fontSize, lh = fs * 1.2;
    const isRtl = p.direction === 'rtl';
    const r0 = richCharsFromTranslatedParagraphs([p.spans]);
    annotateShapedWidths(r0, function (rc) {
      const f = fonts.fontFor(rc.ch, rc.bold, rc.italic);
      return { shaped: fonts.isShaped(f), key: f,
        wordWidth: function (t, size) { return f.widthOfTextAtSize(Array.from(t).map(function (c) { return fonts.drawable(f, c); }).join(''), size); },
        widthOfTextAtSize: function (c, size) { return f.widthOfTextAtSize(fonts.drawable(f, c), size); } };
    });
    const measure = function (rc) { if (rc.wu != null) return rc.wu * fs; const f = fonts.fontFor(rc.ch, rc.bold, rc.italic); return f.widthOfTextAtSize(fonts.drawable(f, rc.ch), fs); };
    const ind = isRtl ? 0 : (p.indentLeftPt || 0);
    const availW = Math.max(4, p.w - ind);
    const firstOffW = (!isRtl && !p.noWrap && p.firstLineOffsetPt > 0) ? Math.min(p.firstLineOffsetPt, availW * 0.9) : 0;
    const lines = (firstOffW > 0)
      ? wrapLogicalStringRichMultiWidth(r0, measure, function (i) { return i === 0 ? Math.max(4, availW - firstOffW) : availW; })
      : wrapLogicalStringRich(r0, measure, p.noWrap ? 1e9 : availW);
    return lines.map(function (lineChars, li) {
      let width = 0;
      lineChars.forEach(function (rc) { width += measure(rc); });
      const firstOff = (!isRtl && li === 0) ? (p.firstLineOffsetPt || 0) : 0;
      let x0;
      if (p.align === 'right') x0 = p.x + p.w - width;
      else if (p.align === 'center') x0 = p.x + (p.w - width) / 2;
      else x0 = p.x + ind + firstOff;
      let x1 = x0 + width;
      if (p.align === 'both' && li < lines.length - 1) x1 = Math.max(x1, p.x + p.w);   // a justified line runs to the right margin
      return { x0: x0, x1: x1, yTop: p.yTop + li * lh, yBot: p.yTop + (li + 1) * lh };
    });
  }

  // Reviewer: before a page is written, the real line boxes of every translated block are compared with each other. Where two blocks lie on
  // top of one another, the upper one is first set a little smaller (down to 80 % of its size) so it ends above the lower one; when that is
  // not enough the lower block is moved down by what is left, as long as it stays on the page. Returns how many overlaps were found / fixed.
  function reviewPlacementOverlaps(placements, ph, fonts) {
    const list = placements.filter(function (p) { return !p._rot && p.spans && p.spans.length && p.fontSize > 0; });
    const boxes = new Map();
    const boxesOf = function (p) { if (!boxes.has(p)) boxes.set(p, placementLineBoxes(p, fonts)); return boxes.get(p); };
    // the worst vertical overlap between a line of a and a line of b that also share horizontal ground (0 = no collision)
    const clash = function (a, b) {
      const la = Math.min(a.fontSize, b.fontSize) * 1.2;
      let worst = 0;
      boxesOf(a).forEach(function (x) {
        boxesOf(b).forEach(function (y) {
          const hx = Math.min(x.x1, y.x1) - Math.max(x.x0, y.x0);
          if (hx <= 2) return;
          const vy = Math.min(x.yBot, y.yBot) - Math.max(x.yTop, y.yTop);
          if (vy > 0.3 * la && vy > worst) worst = vy;
        });
      });
      return worst;
    };
    // 0. a block whose text runs below the region it came from (more lines than the source had room for) is set smaller (down to 80 %) until it
    //    fits that region; this is what keeps a long translation from running into the block below
    list.forEach(function (p) {
      const orig = p._origFs || (p._origFs = p.fontSize);
      const lastBot = function () { const bx = boxesOf(p); return bx[bx.length - 1].yBot; };
      let n = 0;
      while (lastBot() > p.yTop + p.h * 1.05 + 1 && n < 8 && p.fontSize * 0.97 >= 0.8 * orig) { p.fontSize *= 0.97; boxes.delete(p); n++; }
    });
    let found = 0, fixed = 0;
    for (let pass = 0; pass < 8; pass++) {
      let changed = false;
      list.sort(function (a, b) { return a.yTop - b.yTop; });
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          const a = list[i], b = list[j];
          if (b.yTop >= a.yTop + a.h + 3 * a.fontSize + 400) break;
          let ov = clash(a, b);
          if (!(ov > 0)) continue;
          if (pass === 0) found++;
          // 1. the lower block moves down (a few lines at most, and only while it stays on the page)
          const origFs = a._origFs || (a._origFs = a.fontSize);
          let tries = 0;
          const lastBotOf = function (q) { const bx = boxesOf(q); return bx[bx.length - 1].yBot; };
          if (lastBotOf(b) + ov + 1 <= ph * 0.98 && (b._shifted || 0) + ov + 1 <= 6 * b.fontSize) {
            b.yTop += ov + 1; b._shifted = (b._shifted || 0) + ov + 1; boxes.delete(b); ov = clash(a, b);
          }
          // 2. otherwise the upper block is set a little smaller (down to 80 % of its size)
          while (ov > 0 && tries < 6 && a.fontSize * 0.96 >= 0.8 * origFs) {
            a.fontSize *= 0.96; boxes.delete(a); tries++;
            ov = clash(a, b);
          }
          // 3. what is left: the lower block still moves down while it stays on the page
          if (ov > 0 && lastBotOf(b) + ov + 1 <= ph * 0.98) { b.yTop += ov + 1; boxes.delete(b); ov = clash(a, b); }
          if (tries > 0 || ov === 0) changed = true;
          if (ov === 0) fixed++;
        }
      }
      if (!changed) break;
    }
    // final check after all changes: whatever still collides is counted (a moved or resized block can itself cause a new collision)
    let left = 0;
    list.sort(function (a, b) { return a.yTop - b.yTop; });
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        if (list[j].yTop >= list[i].yTop + list[i].h + 3 * list[i].fontSize + 400) break;
        if (clash(list[i], list[j]) > 0) left++;
      }
    }
    return { found: found, fixed: fixed, left: left };
  }

  function drawPlacement(page, ph, p, fonts) {
    const fs = p.fontSize, lh = fs * 1.2;
    const isRtl = p.direction === 'rtl';
    const prepRich = function (spans) {
      const r = richCharsFromTranslatedParagraphs([spans]);
      annotateShapedWidths(r, function (rc) {
        const f = fonts.fontFor(rc.ch, rc.bold, rc.italic);
        return { shaped: fonts.isShaped(f), key: f,
          wordWidth: function (t, size) { return f.widthOfTextAtSize(Array.from(t).map(function (c) { return fonts.drawable(f, c); }).join(''), size); },
          widthOfTextAtSize: function (c, size) { return f.widthOfTextAtSize(fonts.drawable(f, c), size); } };
      });
      return r;
    };
    let rich = prepRich(p.spans);
    function measureRc(rc) { if (rc.wu != null) return rc.wu * fs; const f = fonts.fontFor(rc.ch, rc.bold, rc.italic); return f.widthOfTextAtSize(fonts.drawable(f, rc.ch), fs); }
    const ind = isRtl ? 0 : (p.indentLeftPt || 0);
    const availW = Math.max(4, p.w - ind);
    // the first line starts further right by firstLineOffsetPt (a first line that begins in the middle of the line, e.g. the tail of a
    // sentence that started in the region above): its width is the rest of the box, so it never runs past the right margin
    const firstOffW = (!isRtl && !p.noWrap && p.firstLineOffsetPt > 0) ? Math.min(p.firstLineOffsetPt, availW * 0.9) : 0;
    const wrapAll = function (r) {
      return (firstOffW > 0)
        ? wrapLogicalStringRichMultiWidth(r, measureRc, function (lineIdx) { return lineIdx === 0 ? Math.max(4, availW - firstOffW) : availW; })
        : wrapLogicalStringRich(r, measureRc, p.noWrap ? 1e9 : availW);
    };
    let lines = wrapAll(rich);
    // The paragraph goes on on the next page: the words that open it there fill up this last line (as many as fit), so the line is not
    // stretched over a gap. p._carryTaken tells the caller how many words were taken.
    if (p._carry && p._carry.length && !isRtl && !p.noWrap && p.align === 'both' && lines.length >= 2 && !rich.some(function (rc) { return fonts.isShaped(fonts.fontFor(rc.ch, rc.bold, rc.italic)); })) {
      const lastTxt = lines[lines.length - 1].map(function (rc) { return rc.ch; }).join('');
      if (!/[.!?;:\u2026\u3002\u061F]["'\u201D\u2019)\]]*\s*$/.test(lastTxt) && !p._lastShort) {
        const lastSp = p.spans[p.spans.length - 1] || {};
        let k = 0;
        while (k < p._carry.length) {
          const trySpans = p.spans.concat([Object.assign({}, lastSp, { text: ' ' + p._carry.slice(0, k + 1).join(' ') })]);
          const tr = prepRich(trySpans);
          if (wrapAll(tr).length > lines.length) break;
          k++;
        }
        if (k > 0) {
          p.spans = p.spans.concat([Object.assign({}, lastSp, { text: ' ' + p._carry.slice(0, k).join(' ') })]);
          rich = prepRich(p.spans); lines = wrapAll(rich);
          p._carryTaken = k;
        }
      }
    }
    function segWidth(s) {
      if (fonts.isShaped(s.font)) return s.font.widthOfTextAtSize(s.text, fs);
      let w0 = 0; Array.from(s.text).forEach(function (ch) { w0 += s.font.widthOfTextAtSize(ch, fs); });
      return w0;
    }
    lines.forEach(function (lineChars, li) {
      if (!lineChars.length) return;
      // lines in a shaped script, and every line of a right-to-left paragraph, are laid out run by run
      const runWise = isRtl || lineChars.some(function (rc) { return fonts.isShaped(fonts.fontFor(rc.ch, rc.bold, rc.italic)); });
      let segs = null, width = 0;
      if (runWise) {
        segs = visualSegments(lineChars, fonts, isRtl, false);
        segs.forEach(function (s) { width += segWidth(s); });
      } else {
        lineChars.forEach(function (rc) { width += measureRc(rc); });
      }
      const firstOff = (!isRtl && li === 0) ? (p.firstLineOffsetPt || 0) : 0;
      let x0, gap = 0;
      if (p.align === 'right') x0 = p.x + p.w - width;
      else if (p.align === 'center') x0 = p.x + (p.w - width) / 2;
      else {
        x0 = p.x + ind + firstOff;
        // A justified line is stretched to both margins only when the sentence goes on in the next line of the SAME paragraph. The last line of
        // a paragraph (a hard line break follows, or the next line opens a list item) stays as it is; the very last line of the text is
        // stretched only when it stops in the middle of a sentence (the paragraph goes on in the next box / page).
        const nextLine = lines[li + 1];
        const nextOpensItem = !!nextLine && /^\s*(?:\(?\d{1,3}(?:\.\d{1,3})*[.)\-\u2013]|\(?[A-Za-z][.)])(?:\s|$)/.test(nextLine.map(function (rc) { return rc.ch; }).join(''));
        const endsSentence = /[.!?;:\u2026\u3002\u061F]["'\u201D\u2019)\]]*\s*$/.test(lineChars.map(function (rc) { return rc.ch; }).join(''));
        const hardEnd = lineChars.hardEnd === true;
        const lastLine = li === lines.length - 1;
        const stretch = lastLine ? (lines.length >= 2 && !endsSentence && !p._lastShort) : (!hardEnd && !(nextOpensItem && endsSentence));
        if (p.align === 'both' && stretch) {
          const spaces = lineChars.filter(function (rc) { return rc.ch === ' '; }).length;
          const extra = (p.w - ind - firstOff) - width;
          if (spaces > 0 && extra > 0 && (!runWise || extra / spaces <= fs) && (!lastLine || extra / spaces <= 1.5 * fs)) gap = extra / spaces;
          else if (isRtl) x0 = p.x + p.w - width;
        } else if (p.align === 'both' && isRtl) {
          x0 = p.x + p.w - width;   // last line of a justified right-to-left paragraph stands at the right edge
        }
      }
      const yBase = ph - (p.yTop + fs * 0.85 + li * lh);
      if (runWise) {
        if (gap > 0) segs = visualSegments(lineChars, fonts, isRtl, true);
        let x = x0;
        segs.forEach(function (s) {
          const w = segWidth(s) + (s.sp ? gap * s.text.length : 0);
          if (!s.sp || s.u) {
            if (!s.sp) drawRun(page, fonts, s.text, x, yBase, fs, hexRgb(s.color), s.font);
            if (s.u) page.drawLine({ start: { x: x, y: yBase - fs * 0.12 }, end: { x: x + w, y: yBase - fs * 0.12 }, thickness: Math.max(0.4, fs * 0.05), color: hexRgb(s.color) });
          }
          x += w;
        });
        return;
      }
      // split into segments of same font/colour/underline (and at spaces so justify can add gap)
      segs = [];
      lineChars.forEach(function (rc) {
        const f = fonts.fontFor(rc.ch, rc.bold, rc.italic);
        const isSp = rc.ch === ' ';
        const last = segs[segs.length - 1];
        const ch = fonts.drawable(f, rc.ch);
        const split = gap > 0; // only split at spaces when justifying (to widen each space)
        if (last && last.font === f && last.color === rc.color && last.u === !!rc.underline && (!split || last.sp === isSp)) last.text += ch;
        else segs.push({ text: ch, font: f, color: rc.color, u: !!rc.underline, sp: split && isSp });
      });
      let x = x0;
      segs.forEach(function (s) {
        // width = sum of the single characters (what the line layout used): the font's whole-string width includes
        // kerning, but the text is drawn without it, so the next segment (e.g. a bold word) would start too early
        const w0 = segWidth(s);
        const w = w0 + (s.sp ? gap * s.text.length : 0);
        if (!s.sp || s.u) {
          if (!s.sp) page.drawText(s.text, { x: x, y: yBase, size: fs, font: s.font, color: hexRgb(s.color) });
          if (s.u) page.drawLine({ start: { x: x, y: yBase - fs * 0.12 }, end: { x: x + w, y: yBase - fs * 0.12 }, thickness: Math.max(0.4, fs * 0.05), color: hexRgb(s.color) });
        }
        x += w;
      });
    });
  }

  async function writeTranslatedPdf(buf, pageData, pageNumbers, responseByRegionId, measureFontForChar, wopts) {
    const P = PDFLib;
    const doc = await P.PDFDocument.load(buf);
    let needArabic = false;
    responseByRegionId.forEach(function (groups) {
      (groups || []).forEach(function (g) { if (ARABIC_SCRIPT_RE.test((g && g.translated_text) || '')) needArabic = true; });
    });
    // every character of the translation: the ones Helvetica cannot write get a script font
    const outChars = new Set();
    responseByRegionId.forEach(function (groups) {
      (groups || []).forEach(function (g) {
        Array.from(String((g && g.translated_text) || '').replace(/<\/?[a-zA-Z][^>]*>/g, '')).forEach(function (ch) { if (ch.codePointAt(0) > 0x7F) outChars.add(ch); });
      });
    });
    const fonts = await embedFontSets(doc, needArabic, false, { chars: outChars, lang: (wopts && wopts.targetLang) || '' });
    const jsDoc = await pdfjsLib.getDocument({ data: buf.slice(0) }).promise;
    const SAMPLE_SCALE = 2;
    let hiddenAnnots = 0, strippedAnnots = 0;
    let keptAsIs = 0;
    // Removes the text drawing (BT..ET blocks) from an annotation's normal appearance stream and from every form XObject
    // nested in it, keeping images/graphics. Returns true when at least one text block was removed and nothing failed.
    function stripAnnotationText(annot) {
      const ap = annot.lookup(P.PDFName.of('AP'));
      if (!ap || !ap.lookup) return false;
      const n = ap.get(P.PDFName.of('N'));
      if (!n) return false;
      const seen = new Set(); let removed = 0;
      const visit = function (ref) {
        const key = (ref && ref.toString) ? ref.toString() : String(Math.random());
        if (seen.has(key)) return; seen.add(key);
        const stream = doc.context.lookup(ref);
        if (!stream || !stream.dict || stream.contents === undefined) return;
        // nested forms first
        const res = stream.dict.lookup(P.PDFName.of('Resources'));
        const xo = res && res.lookup ? res.lookup(P.PDFName.of('XObject')) : null;
        if (xo && xo.entries) xo.entries().forEach(function (e) { if (e[1] instanceof P.PDFRef) visit(e[1]); });
        const filter = stream.dict.lookup(P.PDFName.of('Filter'));
        const sub = stream.dict.lookup(P.PDFName.of('Subtype'));
        if (!sub || sub.toString() !== '/Form') return;
        let bytes;
        if (filter) { bytes = P.decodePDFRawStream(stream).decode(); } else { bytes = stream.contents; }
        let txt = ''; for (let i = 0; i < bytes.length; i++) txt += String.fromCharCode(bytes[i]);
        const out = txt.replace(/(^|[\s>\]])BT\b[\s\S]*?\bET\b/g, function (m, pre) { removed++; return pre; });
        if (out === txt) return;
        const nb = new Uint8Array(out.length); for (let i = 0; i < out.length; i++) nb[i] = out.charCodeAt(i) & 255;
        const newDict = stream.dict.clone(doc.context);
        newDict.delete(P.PDFName.of('Filter')); newDict.delete(P.PDFName.of('DecodeParms'));
        newDict.set(P.PDFName.of('Length'), P.PDFNumber.of(nb.length));
        doc.context.assign(ref, P.PDFRawStream.of(newDict, nb));
      };
      if (n instanceof P.PDFRef) visit(n); else return false;
      return removed > 0;
    }
    function normForCompare(x) { return String(x || '').replace(/<\/?[a-zA-Z][^>]*>/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ''); }   // ignores <b>/<i>/<u> markup, case, spacing, punctuation
    let pagesWritten = 0;
    for (const pageNum of pageNumbers) {
      emitProgress('write', pagesWritten++, pageNumbers.length);
      const pd = pageData.get(pageNum);
      if (!pd) continue;
      const page = doc.getPage(pageNum - 1);
      if (page.getRotation().angle) log('Page ' + pageNum + ' has /Rotate ' + page.getRotation().angle + ' - translated text position may be off for rotated pages.', 'warn');
      // keep only boxes whose group really got a (different) translation
      const filtered = [];
      const coverBoxes = [];
      pd.pageRegions.forEach(function (region) {
        if (!region.blue_boxes || !region.blue_boxes.length) return;
        const groups = responseByRegionId.get(region.region_id) || [];
        const ids = new Set();
        const byId = new Map(region.blue_boxes.map(function (b) { return [b.id, b]; }));
        groups.forEach(function (g) {
          const t = String((g && g.translated_text) || '').trim();
          if (!t) return;
          // Status check first: a group the translator marked "skip" (already in the output
          // language) is left exactly as it is - nothing is injected for its boxes.
          if (g.status === 'skip' && region.region_type !== 'annotation') { keptAsIs++; return; }
          // RULE (permanent): text already in the output language is never changed/replaced.
          // Source = the group's original boxes; same text (ignoring case/spacing/punctuation) = untouched.
          const srcTxt = (g.source_box_ids || []).map(function (id) { const bb = byId.get(id); return bb ? bb.text : ''; }).join(' ');
          if (normForCompare(srcTxt) === normForCompare(t) && !g._rejoined && region.region_type !== 'annotation') { keptAsIs++; return; }
          (g.source_box_ids || []).forEach(function (id) { ids.add(id); });
        });
        const kept = region.blue_boxes.filter(function (b) { return ids.has(b.id); });
        if (!kept.length) return;
        filtered.push(Object.assign({}, region, { blue_boxes: kept }));
        kept.forEach(function (b) { coverBoxes.push({ b: b, annotation: region.region_type === 'annotation', region: region }); });
      });
      if (!filtered.length) continue;
      // width measuring must never throw on a character the font cannot encode (it is drawn as '?')
      const safeMeasure = function (ch, bold, italic) {
        // with script fonts the lines are fitted with the fonts they are really written in
        if (fonts.hasScript) {
          const sf = fonts.fontFor(ch, bold, italic);
          return {
            widthOfTextAtSize: function (c, size) { return sf.widthOfTextAtSize(fonts.drawable(sf, c), size); },
            shaped: fonts.isShaped(sf), key: sf,
            wordWidth: function (t, size) { return sf.widthOfTextAtSize(Array.from(t).map(function (c) { return fonts.drawable(sf, c); }).join(''), size); }
          };
        }
        const f = measureFontForChar(ch, bold, italic);
        return { widthOfTextAtSize: function (c, size) { try { return f.widthOfTextAtSize(c, size); } catch (e) { return f.widthOfTextAtSize('?', size); } } };
      };
      const placements = buildDocxTextPlacements(filtered, responseByRegionId, pd, safeMeasure);

      // background colour for the cover rectangles
      const jsPage = await jsDoc.getPage(pageNum);
      const vp = jsPage.getViewport({ scale: SAMPLE_SCALE });
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(vp.width); canvas.height = Math.ceil(vp.height);
      const ctx = canvas.getContext('2d');
      await jsPage.render({ canvasContext: ctx, viewport: vp }).promise;
      const img = ctx.getImageData(0, 0, canvas.width, canvas.height);

      // annotations that carry translated text: hide their appearance so the page-level text shows
      const annRegions = filtered.filter(function (r) { return r.region_type === 'annotation'; });
      if (annRegions.length) {
        const annots = page.node.Annots();
        if (annots) {
          for (let i = 0; i < annots.size(); i++) {
            const a = annots.lookup(i, P.PDFDict);
            const rectArr = a.lookup(P.PDFName.of('Rect'), P.PDFArray);
            if (!rectArr || !a.get(P.PDFName.of('AP'))) continue;
            const rx0 = rectArr.lookup(0, P.PDFNumber).asNumber(), ry0 = rectArr.lookup(1, P.PDFNumber).asNumber();
            const rx1 = rectArr.lookup(2, P.PDFNumber).asNumber(), ry1 = rectArr.lookup(3, P.PDFNumber).asNumber();
            const hit = annRegions.some(function (r) {
              const bx = r.region_box; if (!bx) return false;
              const cx = (bx.left + bx.w / 2) * pd.sx, cy = pd.ph - (bx.top + bx.h / 2) * pd.sy;
              return cx >= Math.min(rx0, rx1) && cx <= Math.max(rx0, rx1) && cy >= Math.min(ry0, ry1) && cy <= Math.max(ry0, ry1);
            });
            if (hit) {
              // Keep the annotation's graphics (e.g. the signature pen image) and remove only its text: the
              // translated text is drawn on the page instead. If the text cannot be removed, hide it as before.
              let stripped = false;
              try { stripped = stripAnnotationText(a); } catch (e) { stripped = false; }
              if (stripped) { strippedAnnots++; } else {
                const fl = a.get(P.PDFName.of('F'));
                const cur = (fl && fl.asNumber) ? fl.asNumber() : 0;
                a.set(P.PDFName.of('F'), P.PDFNumber.of(cur | 2));
                hiddenAnnots++;
              }
            }
          }
        }
      }

      const coverRects = [];
      // a paragraph made of several lines is covered line by line: the area beside its first line (a list number, a tick box, an indent)
      // is not text of the paragraph and stays as it is
      const lineCovers = [];
      coverBoxes.forEach(function (c) {
        const b0 = c.b;
        if (b0._lines && b0._lines.length > 1 && !c.annotation && !(c.region && c.region.rot)) {
          const ls = b0._lines.slice().sort(function (x, y) { return x.yTop - y.yTop; });
          ls.forEach(function (l, li) {
            // the space between two lines of the paragraph is covered too (accents and descenders reach into it): each line takes half of it
            const top = li === 0 ? l.yTop : Math.min(l.yTop, (ls[li - 1].yTop + ls[li - 1].height + l.yTop) / 2);
            const bottom = li === ls.length - 1 ? l.yTop + l.height : Math.max(l.yTop + l.height, (l.yTop + l.height + ls[li + 1].yTop) / 2);
            // only the space in front of the first line (a list number, a tick box, an indent) is left alone; the rest of the paragraph's block is covered
            const pl = b0.naturalLeft != null ? b0.naturalLeft : b0.left, pr = b0.naturalRight != null ? b0.naturalRight : b0.right;
            const firstL = l.naturalLeft != null ? l.naturalLeft : l.left;
            lineCovers.push({ b: Object.assign({}, b0, { yTop: top, height: bottom - top, naturalLeft: li === 0 && firstL != null ? Math.max(pl, firstL) : pl, naturalRight: pr }), annotation: c.annotation, region: c.region });
          });
        } else lineCovers.push(c);
      });
      lineCovers.forEach(function (c) {
        const b = c.b;
        // cover only the ORIGINAL text's own extent (naturalLeft/Right), not the widened box
        const nl = (b.naturalLeft != null && b.naturalRight != null && b.naturalRight > b.naturalLeft) ? b.naturalLeft : b.left;
        const nr = (b.naturalLeft != null && b.naturalRight != null && b.naturalRight > b.naturalLeft) ? b.naturalRight : b.right;
        const picPad = (b.pic || b.direction === 'rtl') ? 0.2 * (b.fontSize || 10) * pd.sy : 0;   // picture OCR boxes sit tight on the letters: dots/marks above and below stick out
        // picture OCR boxes also end a little before the last stroke of the letters (an "i", a comma, a dot at the end of a word): the
        // cover reaches out sideways by up to 0.2 of the font size, but never more than half of the free space to the next text on the row
        let padL = 0, padR = 0;
        if (b.pic && !c.annotation) {
          const want = 0.2 * (b.fontSize || 10);
          let gl = Infinity, gr = Infinity;
          lineCovers.forEach(function (o) {
            const q = o.b; if (q === b) return;
            const ov = Math.min(b.yTop + b.height, q.yTop + q.height) - Math.max(b.yTop, q.yTop);
            if (ov < 0.5 * Math.min(b.height, q.height)) return;
            const ql = (q.naturalLeft != null ? q.naturalLeft : q.left), qr = (q.naturalRight != null ? q.naturalRight : q.right);
            if (qr <= nl + 0.01) gl = Math.min(gl, nl - qr);
            else if (ql >= nr - 0.01) gr = Math.min(gr, ql - nr);
          });
          padL = Math.max(0, Math.min(want, gl / 2)); padR = Math.max(0, Math.min(want, gr / 2));
          // the cover never grows over a separate object next to the line (a tick box, a graphic): when light space lies between the box and
          // the next dark mark, the padding stops before that mark (a mark that touches the box is a stroke of the text itself)
          const inkLimit = function (dir) {
            const sc = pd.sx * SAMPLE_SCALE, maxPx = Math.ceil(want * sc) + 1, edgePx = Math.round((dir < 0 ? nl : nr) * sc);
            const y0 = Math.max(0, Math.floor((b.yTop + 0.15 * b.height) * pd.sy * SAMPLE_SCALE)), y1 = Math.min(img.height - 1, Math.ceil((b.yTop + 0.85 * b.height) * pd.sy * SAMPLE_SCALE));
            let light = 0;
            for (let k = 1; k <= maxPx; k++) {
              const px = edgePx + dir * k; if (px < 0 || px >= img.width) break;
              let dark = false;
              for (let y = y0; y <= y1 && !dark; y++) { const i = (y * img.width + px) * 4; if (0.299 * img.data[i] + 0.587 * img.data[i + 1] + 0.114 * img.data[i + 2] < 170) dark = true; }
              if (dark) { if (light >= 2) return Math.max(0, (k - 1) / sc - 1 / pd.sx); light = 0; } else light++;   // (the cover itself is 1 pt wider on every side)
            }
            return Infinity;
          };
          padL = Math.min(padL, inkLimit(-1)); padR = Math.min(padR, inkLimit(1));
        }
        // the extra above/below grows only into free space: never into the line box above/below (a banner next to a big title)
        let padT = picPad, padB = picPad;
        if (picPad > 0) {
          lineCovers.forEach(function (o) {
            const q = o.b; if (q === b) return;
            const hov = Math.min(nr, q.naturalRight != null ? q.naturalRight : q.right) - Math.max(nl, q.naturalLeft != null ? q.naturalLeft : q.left);
            if (hov <= 0.3 * Math.min(nr - nl, (q.naturalRight != null ? q.naturalRight : q.right) - (q.naturalLeft != null ? q.naturalLeft : q.left))) return;
            const above = (b.yTop - (q.yTop + q.height)) * pd.sy, below = (q.yTop - (b.yTop + b.height)) * pd.sy;
            if (above > -0.5 * q.height * pd.sy && above < 0.3 * (b.fontSize || 10) * pd.sy + 100) padT = Math.min(padT, Math.max(0, above) / 2);
            if (below > -0.5 * q.height * pd.sy && below < 0.3 * (b.fontSize || 10) * pd.sy + 100) padB = Math.min(padB, Math.max(0, below) / 2);
          });
        }
        let topCut = 0;   // overlapping line boxes of a picture: the lower cover starts where the upper text box ends
        if (b.pic) lineCovers.forEach(function (o) {
          const q = o.b; if (q === b || !q.pic || !(q.yTop < b.yTop)) return;
          const qb = q.yTop + q.height;
          const hov = Math.min(nr, q.naturalRight != null ? q.naturalRight : q.right) - Math.max(nl, q.naturalLeft != null ? q.naturalLeft : q.left);
          if (qb > b.yTop && qb < b.yTop + 0.5 * b.height && hov > 0.3 * Math.min(nr - nl, (q.naturalRight != null ? q.naturalRight : q.right) - (q.naturalLeft != null ? q.naturalLeft : q.left))) topCut = Math.max(topCut, (qb - b.yTop) * pd.sy);
        });
        const x = (nl - padL) * pd.sx - 1, w = (nr - nl + padL + padR) * pd.sx + 2, yTop = b.yTop * pd.sy - padT + topCut, h = b.height * pd.sy + padT + padB - topCut;
        const rot = c.region && c.region.rot;
        // rotated text: the background is read around the real (turned) text; the cover is drawn turned back into place
        const color = rot ? sampleBackground(img, SAMPLE_SCALE, rot.realBox.x * pd.sx, rot.realBox.yTop * pd.sy, rot.realBox.w * pd.sx, rot.realBox.h * pd.sy)
          : sampleBackground(img, SAMPLE_SCALE, x, yTop - topCut, w, h + topCut);   // the colour is read around the whole line box, also where the cover itself starts lower
        if (rot) page.pushOperators(P.pushGraphicsState(), P.concatTransformationMatrix.apply(null, rot.matrix));
        // turned text: a little extra on every side, because marks above/below the letters (Arabic hamza, dots) stand out of the line box
        const pad = rot ? 0.3 * (b.fontSize || 10) * pd.sy : 0;
        page.drawRectangle({ x: x - pad, y: pd.ph - (yTop + h) - 0.5 - pad, width: w + 2 * pad, height: h + 1 + 2 * pad, color: color, borderWidth: 0 });
        if (!rot) coverRects.push({ x: x, y: yTop, w: w, h: h });
        if (rot) page.pushOperators(P.popGraphicsState());
      });
      // A thin table rule that runs on past a cover (a cell border / row separator the cover wiped in passing) is drawn again;
      // a thin rule that is only as long as the covered text (an underline of the original) stays covered.
      (pd.rects || []).concat(pd.thinRules || []).forEach(function (q) {
        const th = Math.min(q.w, q.h), len = Math.max(q.w, q.h);
        if (th > 1.6 || len < 6 || !q.color) return;
        const qx = q.x * pd.sx, qy = q.yTop * pd.sy, qw = q.w * pd.sx, qh = q.h * pd.sy;
        const hit = coverRects.some(function (c) {
          const ox = Math.min(qx + qw, c.x + c.w) - Math.max(qx, c.x), oy = Math.min(qy + qh, c.y + c.h) - Math.max(qy, c.y);
          if (ox <= 0 || oy <= 0) return false;
          return q.w >= q.h ? (qw > ox + 3) : (qh > oy + 3);
        });
        if (hit) page.drawRectangle({ x: qx, y: pd.ph - (qy + qh), width: qw, height: qh, color: hexRgb(q.color), borderWidth: 0 });
      });
      // A paragraph that stops at the foot of this page in the middle of a sentence and goes on at the top of the next page: the words that
      // open it there are offered to this paragraph's last line (drawPlacement takes as many as fit) and are taken out of the next page's text.
      let carryGroup = null;
      (function () {
        const nextPd = pageData.get(pageNum + 1);
        if (!nextPd) return;
        let last = null;
        placements.forEach(function (q) { if (!q._rot && q._para && q.align === 'both' && q.direction !== 'rtl' && (!last || q.yTop > last.yTop)) last = q; });
        if (!last || last.yTop + last.h < 0.7 * pd.ph) return;
        let first = null;
        nextPd.pageRegions.forEach(function (rg) {
          if (rg.region_type !== 'green' || !rg.blue_boxes) return;
          const gs = responseByRegionId.get(rg.region_id) || [];
          const byId2 = new Map(rg.blue_boxes.map(function (b) { return [b.id, b]; }));
          gs.forEach(function (g) {
            if (!g || g.status === 'skip' || !String(g.translated_text || '').trim()) return;
            const bxs = (g.source_box_ids || []).map(function (id) { return byId2.get(id); }).filter(Boolean);
            if (!bxs.length) return;
            const top = Math.min.apply(null, bxs.map(function (b) { return b.yTop; }));
            if (!first || top < first.top) first = { g: g, top: top, src: bxs.slice().sort(function (a1, b1) { return a1.yTop - b1.yTop; })[0].text };
          });
        });
        // the next page opens with the tail of the sentence: its first word is lower case in the source and in the translation
        if (!first || first.top > 0.25 * (nextPd.ph / nextPd.sy) || !/^\p{Ll}/u.test(String(first.src || '').trim())) return;
        const toks = String(first.g.translated_text).trim().split(/\s+/);
        const words = [];
        for (let w = 0; w < toks.length - 1 && words.length < 12; w++) { if (/[<>]/.test(toks[w])) break; words.push(toks[w]); }
        if (!words.length || !/^\p{Ll}/u.test(words[0])) return;
        last._carry = words; carryGroup = { g: first.g, toks: toks };
      })();
      // sticky notes: the page's own picture of the note is put back (the covers of the lines under it wiped it)
      const noteList = noteRectsByPage.get(pageNum) || [];
      const noteDraws = [];
      for (let ni = 0; ni < noteList.length; ni++) {
        const nr0 = noteList[ni];
        const px0 = Math.max(0, Math.floor(nr0.x * pd.sx * SAMPLE_SCALE)), py0 = Math.max(0, Math.floor(nr0.yTop * pd.sy * SAMPLE_SCALE));
        const pw0 = Math.min(canvas.width - px0, Math.ceil(nr0.w * pd.sx * SAMPLE_SCALE)), ph0 = Math.min(canvas.height - py0, Math.ceil(nr0.h * pd.sy * SAMPLE_SCALE));
        if (pw0 < 4 || ph0 < 4) continue;
        const cc = document.createElement('canvas'); cc.width = pw0; cc.height = ph0;
        const cid = ctx.getImageData(px0, py0, pw0, ph0), cd = cid.data;
        // only the paper (and the ink on it) is put back: what is reached from the crop's edge through pixels that are not note paper is page, and stays transparent
        const isPaper = function (o) { const mx = Math.max(cd[o], cd[o + 1], cd[o + 2]), mn = Math.min(cd[o], cd[o + 1], cd[o + 2]); return mx - mn >= 70 && (0.299 * cd[o] + 0.587 * cd[o + 1] + 0.114 * cd[o + 2]) >= 150; };
        const outside = new Uint8Array(pw0 * ph0), stack = [];
        const seed = function (x, y) { const k = y * pw0 + x; if (!outside[k] && !isPaper(k * 4)) { outside[k] = 1; stack.push(k); } };
        for (let x = 0; x < pw0; x++) { seed(x, 0); seed(x, ph0 - 1); }
        for (let y = 0; y < ph0; y++) { seed(0, y); seed(pw0 - 1, y); }
        while (stack.length) {
          const k = stack.pop(), x = k % pw0, y = (k - x) / pw0;
          if (x > 0) seed(x - 1, y); if (x < pw0 - 1) seed(x + 1, y); if (y > 0) seed(x, y - 1); if (y < ph0 - 1) seed(x, y + 1);
        }
        for (let k = 0; k < outside.length; k++) if (outside[k]) cd[k * 4 + 3] = 0;
        cc.getContext('2d').putImageData(cid, 0, 0);
        const b64 = cc.toDataURL('image/png').split(',')[1];
        const bin0 = atob(b64), by0 = new Uint8Array(bin0.length);
        for (let q = 0; q < bin0.length; q++) by0[q] = bin0.charCodeAt(q);
        const emb0 = await doc.embedPng(by0);
        noteDraws.push({ emb: emb0, x: px0 / SAMPLE_SCALE, y: pd.ph - (py0 + ph0) / SAMPLE_SCALE, w: pw0 / SAMPLE_SCALE, h: ph0 / SAMPLE_SCALE, });
      }
      const drawNotes = function () { noteDraws.forEach(function (n) { page.drawImage(n.emb, { x: n.x, y: n.y, width: n.w, height: n.h }); }); };
      try { const rv = reviewPlacementOverlaps(placements, pd.ph, fonts); if (rv.found) log('Page ' + pageNum + ': review - ' + rv.found + ' overlapping text block(s) found, ' + rv.fixed + ' fixed by size / position' + (rv.left ? ', ' + rv.left + ' still touching after the final check.' : '; final check: none left.')); } catch (rvErr) { log('Page ' + pageNum + ': overlap review skipped (' + (rvErr && rvErr.message) + ')'); }
      placements.forEach(function (p) {
        if (p._rot) page.pushOperators(P.pushGraphicsState(), P.concatTransformationMatrix.apply(null, p._rot.matrix));
        drawPlacement(page, pd.ph, p, fonts);
        if (carryGroup && p._carryTaken > 0) { carryGroup.g.translated_text = carryGroup.toks.slice(p._carryTaken).join(' '); carryGroup = null; }
        if (p._rot) page.pushOperators(P.popGraphicsState());
      });
      drawNotes();   // the note lies over the printed text on the page, so it is put back on top of the translation
      log('Page ' + pageNum + ': ' + coverBoxes.length + ' original line(s) covered, ' + placements.length + ' translated block(s) written.');
    }
    emitProgress('write', pageNumbers.length, pageNumbers.length);
    if (keptAsIs) log(keptAsIs + ' group(s) were already in the output language - left untouched (not replaced).');
    if (strippedAnnots) log(strippedAnnots + ' annotation(s): original text removed, graphics kept (translated text is on the page instead).');
    if (hiddenAnnots) log(hiddenAnnots + ' annotation(s) carrying translated text were hidden (their translated text is on the page instead).');
    const bytes = await saveClean(doc);
    return new Blob([bytes], { type: 'application/pdf' });
  }

  // Targets whose text pdf-lib can draw correctly as-is (Latin script, left-to-right).
  // Output languages the PDF can be written in: Latin-1 languages (Helvetica), Arabic-script languages (Amiri),
  // and every other language whose font is listed in /fonts/manifest.json.
  const HELVETICA_TARGETS = ['English', 'French', 'Spanish', 'German'];
  const AMIRI_TARGETS = ['Arabic', 'Urdu', 'Persian (Farsi)', 'Pashto'];
  const LATIN_EXT_TARGETS = ['Italian', 'Portuguese', 'Dutch', 'Polish', 'Turkish', 'Vietnamese', 'Indonesian', 'Malay', 'Swahili', 'Uzbek', 'Russian', 'Ukrainian', 'Greek', 'Mongolian', 'Kazakh'];
  async function pdfWritable(lang) {
    if (HELVETICA_TARGETS.indexOf(lang) !== -1 || AMIRI_TARGETS.indexOf(lang) !== -1 || LATIN_EXT_TARGETS.indexOf(lang) !== -1) return true;
    try { const man = await loadFontManifest(); return !!(man.languages && man.languages[lang]); } catch (e) { return false; }
  }

  async function translateToPdf(buf, detection, opts) {
    opts = opts || {};
    const model = opts.model || '';   // empty: the server uses OPENROUTER_MODEL
    const targetLang = opts.targetLang || 'English';
    if (!opts.keepCounters) resetApiCalls();   // translateDocument has already counted the calls of the steps before this one (line wrap check)
    const allRegions = [];
    detection.pageNumbers.forEach(function (pageNum) {
      const pd = detection.pageData.get(pageNum);
      if (!pd) return;
      pd.pageRegions.forEach(function (r) { if (r.blue_boxes.length > 0) { r._pageNum = pageNum; allRegions.push(r); } });
    });
    log('Total ' + allRegions.length + ' region(s) with text.');
    if (!allRegions.length) throw new Error('No text found to translate. If this PDF is scanned, run Step 1 (OCR) first and use its output.');
    log('Translating ' + allRegions.length + ' region(s) to ' + targetLang + ' (v18 rules R1-R17 + domain glossary + reviewer agent)...');
    _newAbort();
    const responseByRegionId = await translateRegionsV18(model, allRegions, targetLang);
    splitDistantScriptBoxes(responseByRegionId, allRegions, targetLang);
    splitFarApartBoxes(responseByRegionId, allRegions);
    normalizeNumericDates(responseByRegionId, allRegions, targetLang);
    rejoinWrappedEmails(responseByRegionId, allRegions);
    const combinedResponse = { regions: Array.from(responseByRegionId.entries()).map(function (e) { return { region_id: e[0], translation_groups: e[1] }; }) };
    if (!(await pdfWritable(targetLang))) {
      log('PDF writing is not available for ' + targetLang + ' - only the translation JSON is produced.', 'warn');
      return { blob: null, combinedResponse: combinedResponse, usage: getApiCalls() };
    }
    log('Writing translated PDF...');
    const blob = await writeTranslatedPdf(buf, detection.pageData, detection.pageNumbers, responseByRegionId, detection.fontForChar, { targetLang: targetLang });
    return { blob: blob, combinedResponse: combinedResponse, usage: getApiCalls() };
  }

  // Live progress for the caller: onProgress({ stage: 'scan' | 'translate' | 'write', done, total }) while the file is processed.
  let _progressCb = null;
  function emitProgress(stage, done, total) { try { if (_progressCb) _progressCb({ stage: stage, done: done, total: total }); } catch (e) { /* the caller's display must never stop the translation */ } }

  // An e-mail address that the original printed over two lines (a narrow cell) is one address: the translation must not carry the
  // line break as a space ("name@host.c om"). Only when the source lines, written without the break, form an address.
  function rejoinWrappedEmails(responseByRegionId, allRegions) {
    const plain = function (t) { return String(t || '').replace(/<\/?[a-zA-Z][^>]*>/g, '').trim(); };
    const esc = function (t) { return t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); };
    let n = 0;
    allRegions.forEach(function (region) {
      const byId = new Map((region.blue_boxes || []).map(function (b) { return [b.id, b]; }));
      (responseByRegionId.get(region.region_id) || []).forEach(function (g) {
        if (!g || !g.translated_text) return;
        const srcs = (g.source_box_ids || []).map(function (id) { return byId.get(id); }).filter(Boolean);
        const lines = [];
        srcs.forEach(function (b) { (b._lines && b._lines.length > 1 ? b._lines.map(function (l) { return plain(l.text != null ? l.text : ''); }) : [plain(b.text)]).forEach(function (t) { if (t) lines.push(t); }); });
        for (let i = 0; i + 1 < lines.length; i++) {
          const head = /[\w.+-]+@[\w.-]*$/.exec(lines[i]);
          const tail = /^[\w.-]+/.exec(lines[i + 1]);
          if (!head || !tail || !/\.[A-Za-z]{2,}$/.test((head[0].split('@')[1] || '') + tail[0]) || !addressContinues(head[0], lines[i + 1])) continue;   // joined, the domain must end in .xx and the first line must not already be a finished address
          const re = new RegExp('(' + esc(head[0]) + ')(<\\/[a-z]+>)?\\s+(<[a-z]+>)?' + esc(tail[0]));
          const next = g.translated_text.replace(re, function (all, h, c, o) { return h + tail[0] + (c || ''); });
          if (next !== g.translated_text) {
            g.translated_text = next; n++;
            // the joined address is written again even if the group was already in the output language (it would stay wrapped otherwise)
            if (g.status === 'skip') g.status = 'translate';
            g._rejoined = true;   // the text only differs by the removed line break, which the same-text check below must not read as "unchanged"
            // a closing tag that has no opening tag before it (the second line's tag) is dropped; every other tag stays where it is
            const open = { b: 0, i: 0, u: 0 };
            g.translated_text = g.translated_text.replace(/<(\/?)([biu])>/g, function (m, slash, t) {
              if (!slash) { open[t]++; return m; }
              if (open[t] > 0) { open[t]--; return m; }
              return '';
            });
          }
        }
      });
    });
    if (n) log(n + ' e-mail address(es) that the original wrapped over two lines were joined again.');
    return n;
  }

  // A group that holds boxes of two different scripts that sit far apart from each other (e.g. an English label on the left of a table row and its Arabic
  // twin on the right, with other cells in between) is one translation written in ONE place. Its boxes that are already in the output script are not
  // part of that translation: they become their own "skip" group (left untouched), so the translated text is placed where the foreign-script text was.
  function splitDistantScriptBoxes(responseByRegionId, allRegions, targetLanguage) {
    const RTL_LETTER = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/g, LAT_LETTER = /[A-Za-z\u00C0-\u024F]/g;
    const plain = function (t) { return String(t || '').replace(/<\/?[a-zA-Z][^>]*>/g, ''); };
    let n = 0;
    allRegions.forEach(function (region) {
      const groups = responseByRegionId.get(region.region_id);
      if (!groups || !groups.length) return;
      const byId = new Map((region.blue_boxes || []).map(function (b) { return [b.id, b]; }));
      const rw = (region.region_box && region.region_box.w) || 0;
      if (!(rw > 0)) return;
      const out = [];
      groups.forEach(function (g) {
        out.push(g);
        if (!g || g.status === 'skip' || !g.source_box_ids || g.source_box_ids.length < 2) return;
        const info = g.source_box_ids.map(function (id) {
          const b = byId.get(id); if (!b) return null;
          const t = plain(b.text), rl = (t.match(RTL_LETTER) || []).length, ll = (t.match(LAT_LETTER) || []).length;
          return { id: id, b: b, kind: (rl > 0 && ll <= 3) ? 'foreign' : (ll > 3 && rl === 0 ? 'latin' : 'mixed'), left: b.left, right: b.naturalRight != null ? b.naturalRight : b.right };
        });
        if (info.some(function (x) { return !x; })) return;
        const foreign = info.filter(function (x) { return x.kind === 'foreign'; }), latin = info.filter(function (x) { return x.kind === 'latin'; });
        if (!foreign.length || !latin.length || foreign.length + latin.length !== info.length) return;
        // every Latin box must be far (more than a fifth of the region width) from every foreign-script box
        const far = latin.every(function (l) { return foreign.every(function (f) { return Math.max(l.left - f.right, f.left - l.right) > 0.2 * rw; }); });
        if (!far) return;
        g.source_box_ids = foreign.map(function (x) { return x.id; });
        out.push({ group_order: (g.group_order || 1) + 1, source_box_ids: latin.map(function (x) { return x.id; }), status: 'skip', groupstatus: g.groupstatus || '', translated_text: latin.map(function (x) { return plain(x.b.text); }).join(' ') });
        n++;
      });
      out.forEach(function (g, i) { g.group_order = i + 1; });
      responseByRegionId.set(region.region_id, out);
    });
    if (n) log(n + ' group(s) held text of two scripts far apart - the text already in the output script was split off and left in place.');
    return n;
  }

  // A group whose boxes are not connected (e.g. "Right index finger" at the right end of one row and "CC:" at the left of the row below) would be
  // written as ONE block from the top-left corner of all its boxes, on top of whatever lies there. Its boxes are split into connected clusters (a box is
  // connected to another when they are on the same or the next line and not far apart sideways) and the translated words are shared out between the
  // clusters in the order of the group, in proportion to the number of words of each cluster's original text. Each cluster is then written at its own place.
  function splitFarApartBoxes(responseByRegionId, allRegions) {
    const plain = function (t) { return String(t || '').replace(/<\/?[a-zA-Z][^>]*>/g, ''); };
    const words = function (t) { return plain(t).split(/\s+/).filter(Boolean); };
    let n = 0;
    allRegions.forEach(function (region) {
      const groups = responseByRegionId.get(region.region_id);
      if (!groups || !groups.length) return;
      const byId = new Map((region.blue_boxes || []).map(function (b) { return [b.id, b]; }));
      const rw = (region.region_box && region.region_box.w) || 0;
      if (!(rw > 0)) return;
      const out = [];
      groups.forEach(function (g) {
        if (!g || g.status === 'skip' || !g.source_box_ids || g.source_box_ids.length < 2 || !String(g.translated_text || '').trim()) { out.push(g); return; }
        const bx = g.source_box_ids.map(function (id) { return byId.get(id); });
        if (bx.some(function (b) { return !b; })) { out.push(g); return; }
        const L = function (b) { return b.naturalLeft != null ? b.naturalLeft : b.left; }, R = function (b) { return b.naturalRight != null ? b.naturalRight : b.right; };
        const parent = bx.map(function (_, i) { return i; });
        const find = function (i) { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
        for (let i = 0; i < bx.length; i++) for (let j = i + 1; j < bx.length; j++) {
          const a0 = bx[i], b0 = bx[j];
          const hgap = Math.max(L(b0) - R(a0), L(a0) - R(b0));
          const vgap = Math.max(b0.yTop - (a0.yTop + a0.height), a0.yTop - (b0.yTop + b0.height));
          const lineH = Math.max(a0.height, b0.height, 1);
          if (hgap <= 0.3 * rw && vgap <= 1.5 * lineH) parent[find(i)] = find(j);
        }
        const clusters = [];   // in the order of the group's boxes
        bx.forEach(function (b, i) { const r = find(i); let c = clusters.find(function (x) { return x.root === r; }); if (!c) { c = { root: r, ids: [], src: 0 }; clusters.push(c); } c.ids.push(g.source_box_ids[i]); c.src += words(b.text).length; });
        const tw = words(g.translated_text), totalSrc = clusters.reduce(function (t, c) { return t + c.src; }, 0);
        if (clusters.length < 2 || tw.length < clusters.length || !(totalSrc > 0)) { out.push(g); return; }
        const cut = []; let used = 0;
        for (let k = 0; k < clusters.length; k++) {
          const left = clusters.length - k - 1;
          const take = k === clusters.length - 1 ? tw.length - used : Math.min(tw.length - used - left, Math.max(1, Math.round(tw.length * clusters[k].src / totalSrc)));
          cut.push(tw.slice(used, used + take).join(' ')); used += take;
        }
        if (cut.some(function (t) { return !t; })) { out.push(g); return; }
        clusters.forEach(function (c, k) { out.push({ group_order: 0, source_box_ids: c.ids, status: 'translate', groupstatus: g.groupstatus || '', translated_text: cut[k] }); });
        n++;
      });
      out.forEach(function (g, i) { g.group_order = i + 1; });
      responseByRegionId.set(region.region_id, out);
    });
    if (n) log(n + ' group(s) held text from places far apart - it was split and each part is written at its own place.');
    return n;
  }

  // Numeric calendar dates in the final text (translated, or already in the output language) are written as "dd mmm yyyy"
  // (month = abbreviated name in the output language). Day/month/year order is read as dd/mm/yyyy; yyyy-mm-dd is read as year first.
  // Years outside 1900-2100 (e.g. Hijri 1435) are not Gregorian dates and stay as they are. Only the date characters change.
  function normalizeNumericDates(responseByRegionId, allRegions, targetLanguage) {
    const loc = LANGUAGE_TO_BCP47[targetLanguage] || 'en';
    let fmt;
    try { fmt = new Intl.DateTimeFormat(loc, { month: 'short', timeZone: 'UTC' }); } catch (e) { return 0; }
    const monthName = function (m) { return fmt.format(new Date(Date.UTC(2000, m - 1, 15))); };
    const valid = function (d, m, y) { return y >= 1900 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= new Date(Date.UTC(y, m, 0)).getUTCDate(); };
    const fix = function (txt) {
      let n = 0;
      const out = String(txt).replace(/(?<![\d\/.\-])(?:(\d{4})([\-\/.])(\d{1,2})\2(\d{1,2})|(\d{1,2})([\-\/.])(\d{1,2})\6(\d{4}))(?![\d\/.\-]*\d)/g, function (all, y1, s1, m1, d1, d2, s2, m2, y2) {
        const y = +(y1 || y2), m = +(m1 || m2), d = +(d1 || d2);
        if (!valid(d, m, y)) return all;
        n++; return String(d).padStart(2, '0') + ' ' + monthName(m) + ' ' + y;
      });
      return { out: out, n: n };
    };
    const boxText = new Map();
    allRegions.forEach(function (r) { (r.blue_boxes || []).forEach(function (b) { boxText.set(b.id, b.text); }); });
    let changed = 0;
    responseByRegionId.forEach(function (groups) {
      (groups || []).forEach(function (g) {
        if (!g) return;
        const src = String(g.translated_text || (g.source_box_ids || []).map(function (id) { return boxText.get(id) || ''; }).join(' '));
        const r = fix(src);
        if (r.n > 0 && r.out !== src) { g.translated_text = r.out; g.status = 'translate'; changed += r.n; }
      });
    });
    if (changed) log(changed + ' numeric date(s) rewritten as "dd mmm yyyy".');
    return changed;
  }

  // One call for the whole job: straighten turned pages -> OCR the scanned pages -> detect -> translate -> write the PDF.
  // detectContent, then the line wrap check on the ambiguous line pairs; when it finds separate items the layout is detected once more
  async function detectContentWithWraps(buf, model) {
    _wrapCandidates = []; _wrapDecisions = null;
    const ownCache = !_pageCache;
    if (ownCache) _pageCache = new Map();
    try {
      let detection = await detectContent(buf.slice(0));
      if (_wrapCandidates.length) {
        const decided = await decideLineWraps(model, _wrapCandidates);
        if (decided.size) {
          _wrapDecisions = decided;
          log('System > Applying line wrap decisions');
          detection = await detectContent(buf.slice(0));
        }
      }
      return detection;
    } finally {
      _wrapDecisions = null; _wrapCandidates = [];
      if (ownCache) _pageCache = null;
    }
  }

  async function translateDocument(file, opts, onLog) {
    opts = opts || {};
    _progressCb = (typeof opts.onProgress === 'function') ? opts.onProgress : null;
    if (typeof onLog === 'function') setLogHandler(onLog);
    if (typeof pdfjsLib === 'undefined') throw new Error('pdf.js failed to load');
    if (typeof PDFLib === 'undefined') throw new Error('pdf-lib failed to load');
    _newAbort();
    resetApiCalls();
    _azurePages.free = 0; _azurePages.paid = 0;
    const targetLang = opts.targetLang || 'English';
    const keepOriginal = !targetLang || String(targetLang).toLowerCase() === 'original';
    const model = opts.model || (window.COMPANY_INFO && window.COMPANY_INFO.textExtractionModel) || '';   // empty: server default
    setBackupModel('__server_backup__');   // the server swaps this for OPENROUTER_BACKUP_MODEL (if it is set)
    let work = await unlockPdfIfEncrypted(await file.arrayBuffer());
    try {
      const turned = await normalizePageRotation(work.slice(0));
      if (turned) { work = turned; log('Turned page(s) were set upright first (page rotation / sideways text baked into the page).'); }
    } catch (x) { log('Could not straighten rotated pages: ' + (x && x.message || x), 'warn'); }
    log('Checking the pages (text layer, rotation)...');
    const sc = await findScannedPages(work);
    let searchableBlob = null;   // the OCR result (only when the file had scanned pages)
    if (!sc.scanned.length) {
      log('Pages: ' + sc.numPages + ' total, ' + sc.numPages + ' digital (no OCR), 0 scanned (-).');
      log('Azure OCR > not used: every page already has a text layer.');
    }
    if (sc.scanned.length) {
      log(sc.scanned.length + ' of ' + sc.numPages + ' page(s) are scanned (no text layer) - reading them with OCR first...');
      const r = await ocrSearchablePdf(work.slice(0), { azure: true, detectLanguages: true, model: model, tessLangs: 'eng', threshold: 70 });
      if (r.blob) { searchableBlob = r.blob; work = await r.blob.arrayBuffer(); }
    }
    if (keepOriginal) return { blob: new Blob([work], { type: 'application/pdf' }), combinedResponse: null, withBoxPdfBlob: null, searchableBlob: searchableBlob, detectionReport: null, usage: getApiCalls() };
    _pageCache = new Map();
    let detection, r, withBoxFinal;
    try {
      detection = await detectContentWithWraps(work.slice(0), model);
      r = await translateToPdf(work.slice(0), detection, { model: model, targetLang: targetLang, keepCounters: true });
      withBoxFinal = detection.redrawWithBox ? await detection.redrawWithBox() : detection.withBoxBlob;
    } finally { _pageCache = null; }
    return { blob: r.blob, combinedResponse: r.combinedResponse, withBoxPdfBlob: withBoxFinal, searchableBlob: searchableBlob, detectionReport: detection.pages, usage: r.usage };
  }

  // OCR service entry point: scanned pages -> Azure (server) -> Tesseract for the pages Azure did not give.
  // Returns the searchable PDF (or the file itself when every page already has a text layer).
  async function ocrDocument(file, opts, onLog) {
    opts = opts || {};
    if (typeof onLog === 'function') setLogHandler(onLog);
    if (typeof pdfjsLib === 'undefined') throw new Error('pdf.js failed to load');
    if (typeof PDFLib === 'undefined') throw new Error('pdf-lib failed to load');
    _newAbort();
    resetApiCalls();
    setBackupModel('__server_backup__');
    const model = opts.model || (window.COMPANY_INFO && window.COMPANY_INFO.textExtractionModel) || '';
    let work = await unlockPdfIfEncrypted(await file.arrayBuffer());
    try {
      const turned = await normalizePageRotation(work.slice(0));
      if (turned) { work = turned; log('Turned page(s) were set upright first.'); }
    } catch (x) { log('Could not straighten rotated pages: ' + (x && x.message || x), 'warn'); }
    _azurePages.free = 0; _azurePages.paid = 0;
    log('Checking the pages (text layer, rotation)...');
    const sc = await findScannedPages(work);
    if (!sc.scanned.length) {
      log('All ' + sc.numPages + ' page(s) already have a text layer - nothing to OCR.');
      return { blob: new Blob([work], { type: 'application/pdf' }), scannedPages: [], numPages: sc.numPages, engines: {}, words: 0, usage: getApiCalls() };
    }
    const r = await ocrSearchablePdf(work.slice(0), { azure: true, detectLanguages: opts.detectLanguages !== false, model: model, tessLangs: 'eng', threshold: 70, textOnlyCopy: opts.textOnlyCopy !== false });
    return { blob: r.blob || new Blob([work], { type: 'application/pdf' }), textBlob: r.textBlob || null, scannedPages: sc.scanned, numPages: sc.numPages, engines: r.engines || {}, words: r.words || 0 , usage: getApiCalls() };
  }

  /*@EXPORT:translation*/
  window.__translationEngine = {
    translateDocument: translateDocument,
    setVisionAuthToken: setVisionAuthToken,
    abortVision: abortRun,
    setPaused: setPaused,
    resetPipelineApiCounters: resetApiCalls,
    getPipelineApiCounters: getApiCalls,
    // lower-level steps (used by the tests)
    _steps: { normalizePageRotation: normalizePageRotation, findScannedPages: findScannedPages, ocrSearchablePdf: ocrSearchablePdf, detectContent: detectContent, detectContentWithWraps: detectContentWithWraps, translateToPdf: translateToPdf, setLogHandler: setLogHandler, setBackupModel: setBackupModel, setRetryDelays: setRetryDelays, newAbort: _newAbort }
  };
  /*@END*/

})();
