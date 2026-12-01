# Translation pipeline update (PDF in -> translated PDF out)

## Environment variables (Render -> Environment)
ADD
- `AZURE_DI_ENDPOINT` - Azure Document Intelligence endpoint, e.g. `https://<name>.cognitiveservices.azure.com` (no trailing path)
- `AZURE_DI_KEY` - its key
- optional `AZURE_DI_API_VERSION` (default `2024-11-30`)

ALREADY SET (keep): `OPENROUTER_API_KEY`, `OPENROUTER_MODEL=anthropic/claude-sonnet-5.5`, `OPENROUTER_BACKUP_MODEL=anthropic/claude-sonnet-4`
KEEP everything else (SMTP, ASPOSE_*, DB, ... - the OCR service still uses Aspose).
`OPENROUTER_MODEL` is shared with the other services. If `COMPANY_INFO.textExtractionModel` is set in the admin config it overrides it for translation.

## Files to DELETE from the project (not removable through a zip)
split_engine_per_service.py
py/translate_pipeline.py
js/translation-offline.js
js/box_translation_test.js
js/hybrid_checkpoint_test.js
js/untranslated_retry_test.js
js/justify_detection_test.js
js/translation_aspose_routing_test.js

## Server routes removed
/api/translation/translate-start, translate-status, generate-pdf-start, generate-pdf-status, generate-pdf, save-output, save-offline-docx, analyze-strategy, process-aspose, aspose-convert, detect-pdf-content, inject-translation, review
## Server routes added
/api/translation/azure-start, /api/translation/azure-result (login required)
vision-proxy: model word `__server_backup__` is replaced by `OPENROUTER_BACKUP_MODEL`.
