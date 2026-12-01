# Fonts for the PDF translation engine

Used by `js/engine-translation.js` when a translated PDF needs characters Helvetica cannot write.

- `manifest.json` - which font file covers which Unicode ranges, and which fonts a language needs.
- `noto/` - Noto Sans script fonts (Indic, Thai, Lao, Khmer, Myanmar, Ethiopic, Hebrew as whole TTF files; Chinese / Japanese / Korean as numbered WOFF slices). Source: the `@fontsource/noto-sans-*` npm packages.
- `latinx/NotoSans-Regular.ttf` - Latin Extended, Greek, Cyrillic and Vietnamese (cut down from `py/fonts/NotoSans-Regular.ttf`).
- `amiri/` - Amiri (Arabic, Persian, Urdu, Pashto).

All fonts are licensed under the SIL Open Font License 1.1 (Noto Sans: Google / Noto Project Authors; Amiri: Khaled Hosny).
They are fetched by the browser only when a translation really needs them.
