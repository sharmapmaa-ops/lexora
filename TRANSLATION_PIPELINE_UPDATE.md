# Translation pipeline + OCR service update

This zip is COMPLETE (every changed/new file compared with your original project). If you already applied the first zip, apply this one over it.

## 1. Environment variables (Render -> Environment)
ADD (same as before)
- `AZURE_DI_ENDPOINT` - Azure Document Intelligence endpoint, e.g. `https://<name>.cognitiveservices.azure.com`
- `AZURE_DI_KEY` - its key
- optional `AZURE_DI_FREE_ENDPOINT` / `AZURE_DI_FREE_KEY` - a second, FREE (F0) Azure resource. When set, scanned pages are sent to it two at a time (the F0 limit per file); when it refuses (monthly pages used up, too many calls) the remaining pages go in one file to the paid resource above (`AZURE_DI_ENDPOINT` / `AZURE_DI_KEY`, e.g. Standard S0). Pages neither can read go to Tesseract. If the free variables are not set, everything goes to the paid resource.
- optional `AZURE_DI_API_VERSION` (default `2024-11-30`)

NO new variable in this update. Keep `OPENROUTER_API_KEY`, `OPENROUTER_MODEL=anthropic/claude-sonnet-5.5`, `OPENROUTER_BACKUP_MODEL=anthropic/claude-sonnet-4`, SMTP, ASPOSE_* and the rest.

## 2. Files to DELETE from the project (a zip cannot delete files)
js/engine-translation.js            <- IMPORTANT: the engine is no longer a public file (it is served after login from py/private)
split_engine_per_service.py
py/translate_pipeline.py
js/translation-offline.js
js/box_translation_test.js
js/hybrid_checkpoint_test.js
js/untranslated_retry_test.js
js/justify_detection_test.js
js/translation_aspose_routing_test.js

## 3. What changed
Translation
- Source file limit 10 MB (PDF or Word): checked in the browser and again on the server (upload, Word->PDF).
- Word upload -> converted to PDF on the server first (LibreOffice) -> then the PDF translation pipeline.
- All 45 target languages write a PDF (fonts in /fonts).

OCR service (js/ocr-service.js)
- Upload PDF (up to 20 MB) or Word (.docx, up to 10 MB). Word is converted to PDF first.
- Azure OCR (server proxy) for the pages that have no text; any page Azure does not return is read by Tesseract (language chosen by OpenRouter).
- Digital pages (already have text) are not OCR'd; they stay as they are.
- Output: searchable PDF + editable Word (.docx), both downloaded.

Protection (nobody can copy how the translation / OCR works)
- All AI prompts and rules are removed from the browser code. The browser sends only references; the server (py/private/translation_prompts.json) puts the text back before calling OpenRouter. Requests with references need a login.
- The engines are obfuscated, are not public files, and are sent only to a logged-in user (GET /api/translation/engine.js, /api/ocr/azure-engine.js).
- The server now answers 404 for everything except index.html, terms.html, css/, js/, fonts/, Pictures/, favicon, manifest and the terms .docx. Before, /py/*.py, "AI Prompts/", render.yaml, Dockerfile, *.md etc. could be downloaded by URL.
- If a model answer repeats a long piece of a private prompt, the server blocks it.

Dockerfile: added libreoffice-writer + fonts (Word->PDF needs LibreOffice; it was missing in the Dockerfile).
render.yaml: OPENROUTER_BACKUP_MODEL, AZURE_DI_* listed.

## 4. Source of the engine (for you, not served)
tools/translation-engine/engine-translation.full.js = readable source. Edit this, then run
  cd tools/translation-engine && npm install && node build.js engine-translation.full.js ../../py/private
to regenerate py/private/*. Never publish engine-translation.full.js or py/private (the server already refuses them).

## 5. Honest limits
- A logged-in user who sends their own requests to /api/translation/vision-proxy can still try to make the model reveal text; the echo check reduces this but is not a guarantee. Prompts are no longer in the browser or downloadable.
- Obfuscation makes copying hard, not impossible: the engine JS runs in the user's browser.
- Real Azure, OpenRouter and Render were NOT tested here (mock Azure/OpenRouter were used; Tesseract.js was real). Test once with your real keys.
- Word files were checked with LibreOffice, not MS Word.
- Bold works for Latin, Arabic and the Indic/Thai/Khmer/Hebrew etc. script fonts; italic works for Latin and Arabic only. Bold for Chinese/Japanese/Korean and Cyrillic/Greek, and italic for every other script, are not available (regular weight is drawn). Urdu uses the Amiri font.
- Tested on the Osool layout in 44 output languages (all that can write a PDF): inline bold/italic tags, paragraph margins and wrapping. Hungarian, Romanian, Bulgarian, Finnish, Swedish, Norwegian, Danish, Somali, Hausa, Yoruba, Zulu, Afrikaans and Filipino are in the language list but the engine only returns the translation JSON for them (no PDF font list entry).
- Meaning check now works for every source/target language: the translator marks a group with "legal_force_issue" (prompt rule R22) when it could not keep an obligation / prohibition / exception / condition / reservation; only those groups (plus the Arabic->English word test) go to the reviewer, so a clean document costs no extra API call. The flag is the model's own opinion, not a proof.
- Fixed after that test: Hebrew full stops/commas were drawn as empty boxes; Chinese/Japanese text without spaces did not wrap and ran off the page.
- Word->PDF for Chinese/Japanese/Korean documents needs fonts-noto-cjk in the Dockerfile (not added: large).
