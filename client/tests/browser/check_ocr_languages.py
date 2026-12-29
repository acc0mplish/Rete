"""Required offline acceptance with caller-supplied Korean and English models."""
import asyncio
import os
from pathlib import Path
import shutil

from check_screen_ocr_engine import run_fixture, run_tesseract


async def check_korean_font(context, page):
    session = await context.new_cdp_session(page)
    try:
        await session.send("DOM.enable")
        await session.send("CSS.enable")
        document = await session.send("DOM.getDocument")
        probe = await session.send("DOM.querySelector", {
            "nodeId": document["root"]["nodeId"], "selector": "#korean-font-probe",
        })
        if not probe["nodeId"]:
            raise RuntimeError("Korean font probe unavailable")
        result = await session.send("CSS.getPlatformFontsForNode", probe)
        fonts = [font for font in result["fonts"] if font["glyphCount"] > 0]
        if not fonts or any(font["isCustomFont"] or not (
            font["familyName"] == "Apple SD Gothic Neo"
            or font["postScriptName"].startswith("AppleSDGothicNeo-")
        ) for font in fonts):
            raise RuntimeError("Local Apple SD Gothic Neo did not render the Korean fixture")
    finally:
        await session.detach()


async def main():
    prefix = os.environ.get("TESSDATA_PREFIX")
    if not prefix:
        raise RuntimeError("Set TESSDATA_PREFIX to the directory containing both OCR models")
    directory = Path(prefix).resolve()
    languages = ("kor", "eng")
    for language in languages:
        model = directory / f"{language}.traineddata"
        if not model.is_file() or not os.access(model, os.R_OK):
            raise RuntimeError(f"Readable {language}.traineddata required in TESSDATA_PREFIX")
    engine = shutil.which("tesseract")
    if not engine:
        raise RuntimeError("Local Tesseract required")
    model_args = ("--tessdata-dir", str(directory))
    available = run_tesseract([engine, *model_args, "--list-langs"]).splitlines()[1:]
    if not set(languages).issubset(available):
        raise RuntimeError("Local Tesseract must list both supplied OCR models")

    await run_fixture(engine, entry="screen-ocr-languages.js", model_args=model_args,
                      languages=("kor",) * 4 + ("eng",) * 4, check_font=check_korean_font)
    print("PASS: offline Korean and English OCR and policy checks")


if __name__ == "__main__":
    asyncio.run(main())
