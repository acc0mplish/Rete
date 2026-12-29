# Offline Korean and English OCR acceptance

Run from the repository root with the browser test Python environment, Chrome,
Node, the client Vite dependencies, and local Tesseract already installed.

```sh
python3 -B client/tests/browser/check_screen_ocr_engine.py
TESSDATA_PREFIX="/absolute/path/to/tessdata" python3 -B client/tests/browser/check_ocr_languages.py
```

The first command retains the optional English smoke test. The second requires
readable `kor.traineddata` and `eng.traineddata` under the supplied directory
and local Apple SD Gothic Neo in Chrome on macOS. Missing prerequisites or an
OCR mismatch exit nonzero. Chrome checks which installed font rendered the
Korean probe. Tesseract receives the supplied model directory explicitly.

Chrome renders synthetic lines and extracts a nonzero-offset canvas selection.
The product OCR binding passes its pixels to local Tesseract. Both samples must
match exactly after removing whitespace. The case, digits, and every remaining
character must match. Offline routing serves only in-memory fixture assets.

Each language checks opt-in, capture consent, the capture module, watermark
protection, invalid selection, clipboard denial, and metadata-only audit
records. Cancel and consent revocation clear completed text and suppress exact
engine results held at the adapter boundary while recognition is pending.
Only synthetic pixels reach Tesseract. The fixture uses no OS clipboard,
desktop capture, external service, or bundled models.
