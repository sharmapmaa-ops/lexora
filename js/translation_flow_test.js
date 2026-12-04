// Test for the Translation service's CURRENT real flow: every upload
// runs through the PDF-in / PDF-out engine
// (window.__translationEngine.translateDocument, defined in
// js/engine-translation.js) and the result is a translated PDF.
//
// A Word (.docx) upload is converted to a real PDF FIRST (server-side,
// LibreOffice, via the existing /api/translation/docx-to-pdf endpoint -
// the same conversion already used elsewhere in server.py), then fed
// into the pipeline exactly like a native PDF upload - there is no
// separate "Aspose branch" vs "non-Aspose branch" distinction anymore.

const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

function assert(cond, label) { if (!cond) { console.log('FAIL:', label); process.exitCode = 1; } else console.log('PASS:', label); }

// The old upfront confirmation dialog, and the old per-file
// useAsposeForThisFile decision, are both fully gone.
assert(!src.includes("showConfirm('Use Aspose?'"), 'The old upfront "Use Aspose?" confirmation dialog is completely removed');
assert(!src.includes('processState.translationUseAspose'), 'No remaining references to the old per-batch processState flag');
assert(!src.includes('useAsposeForThisFile'), 'The old per-file Aspose-vs-not decision variable is fully removed');

// No Aspose endpoints are called anywhere in the Translation flow anymore.
assert(!src.includes("fetch('/api/translation/aspose-convert'"), 'aspose-convert is never called');
assert(!src.includes("fetch('/api/translation/inject-translation'"), 'inject-translation is never called');
assert(!src.includes("fetch('/api/translation/review'"), 'the Aspose document-reviewer step is never called');
assert(!src.includes("fetch('/api/translation/detect-pdf-content'"), 'the old table/image detection routing call is removed (no branching needed - there is only one path now)');
assert(!src.includes('buildBoxBasedTranslatedDocxBlob('), 'The old, dead box-based pipeline is never called');
assert(!src.includes('buildHybridDocxBlob('), 'The old vision/OCR-based hybrid pipeline is never called');

// The new flow: a docx upload converts to PDF first, then EVERY upload
// (docx-converted or native PDF) goes through translateDocument.
const anchorIdx = src.indexOf('let reviewIssues = [];');
assert(anchorIdx !== -1, 'The new flow block exists (anchored on the reviewIssues declaration)');
const block = src.slice(anchorIdx, src.indexOf('pagesCharged = 1;', anchorIdx) + 50);

assert(block.includes('if (file.isDocxUpload) {'), 'A Word upload is detected before deciding how to obtain a PDF');
assert(block.includes("fetch('/api/translation/docx-to-pdf'"), 'A Word upload calls the docx-to-pdf conversion endpoint');
assert(block.includes('pdfFileForPipeline = new Blob(['), 'The converted PDF bytes are wrapped into a real Blob for the pipeline');
assert(block.includes('window.__translationEngine.translateDocument(pdfFileForPipeline'), 'The PDF-in / PDF-out engine is called with the (possibly converted) PDF');
assert(block.includes('setVisionAuthToken(AUTH_TOKEN'), 'The session token is handed to the engine before it calls the server');
assert(block.includes("__loadPrivateEngine('/api/translation/engine.js'"), 'The private engine is fetched (logged-in users only) before it is used');
assert(src.includes('TRANSLATION_MAX_BYTES = 10 * 1024 * 1024'), 'Client enforces the 10 MB translation source limit');
assert(block.includes("targetLang: targetLanguage"), 'The target language is passed through to the pipeline');
assert(block.includes("_downloadBlobImmediately(offlineBlob, baseName + ' ' + translationOutputLabel(targetLanguage) + '.pdf')"), 'The output PDF (named "Translation - <language> <country>") downloads immediately once the pipeline finishes');

// A native PDF upload skips the docx-to-pdf conversion entirely (it
// already IS a PDF) - pdfFileForPipeline defaults to the original blob.
assert(block.includes('let pdfFileForPipeline = blob;'), 'A native PDF upload defaults to using its own blob directly, without conversion');

// The old output-format (Word / PDF) selector and the dead server-side legacy branch are gone.
assert(!src.includes('translationOutputFormat'), 'The Word/PDF output-format selector is removed (the engine always writes a PDF)');
assert(!src.includes("'/api/translation/translate-start'"), 'The old server-side translate job is no longer called');
assert(!src.includes("'/api/translation/generate-pdf-start'"), 'The old server-side PDF generation job is no longer called');

console.log('\nNote: this file only covers app.js own routing/wiring logic.');
