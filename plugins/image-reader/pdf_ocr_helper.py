"""PDF helper for the image-reader OpenCode add-on. Needs: pip install pypdfium2 pypdf pillow

Two paths per requested page:
  1. Digital page: real text layer -> text returned immediately (pypdfium2, pypdf fallback). No vision call.
  2. Scanned page: rendered to an image (pypdfium2 -> PIL, 150-200 DPI, WebP/PNG) and listed for the plugin,
     which sends it to the vision models.

This helper never calls any vision service itself and has no OCR engine: it only splits and renders.
Output: exactly one JSON object on stdout. Exit code 0 on success, 2 on a handled error.

Usage:
  python -I -X utf8 pdf_ocr_helper.py --pdf FILE [--pages "1-5"] [--dpi 170] [--format webp|png]
                                       [--max-pages 10] [--out-dir DIR] [--min-chars 30]
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

MAX_PAGES_HARD = 10
DEFAULT_DPI = 170
DPI_MIN, DPI_MAX = 150, 200
DEFAULT_MIN_CHARS = 30
MAX_PDF_BYTES = 200 * 1024 * 1024
DEFAULT_OUT_DIR = os.environ.get(
    "PDF_OCR_HELPER_OUT_DIR", os.path.join(tempfile.gettempdir(), "image-reader-pages")
)
_GARBAGE_RE = re.compile(r"[\ufffd\ue000-\uf8ff]|\(cid:\d+\)")


class HelperError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def preflight(pdf_path: str) -> Path:
    """File must exist, be a regular file, be non-empty, start with %PDF- and stay under MAX_PDF_BYTES."""
    p = Path(pdf_path)
    if not pdf_path or not p.exists():
        raise HelperError("file_not_found", f"PDF not found: {pdf_path}")
    if not p.is_file():
        raise HelperError("not_a_file", f"Not a regular file: {pdf_path}")
    size = p.stat().st_size
    if size <= 0:
        raise HelperError("empty_file", f"PDF is empty (0 bytes): {pdf_path}")
    if size > MAX_PDF_BYTES:
        raise HelperError("file_too_large", f"PDF is {size} bytes (limit {MAX_PDF_BYTES}): {pdf_path}")
    with p.open("rb") as fh:
        head = fh.read(1024)
    if b"%PDF-" not in head:
        raise HelperError("not_a_pdf", f"File has no %PDF- header: {pdf_path}")
    return p


def parse_page_range(spec: Optional[str], total: int, max_pages: int = MAX_PAGES_HARD) -> Tuple[List[int], bool, Optional[str]]:
    """Return (1-based pages, truncated, next_range). Empty spec = first max_pages pages.

    Accepts "5", "1-5", "120-122", "1,3,7-9". Pages beyond the document are dropped; reversed or
    malformed ranges raise HelperError. At most max_pages (capped at MAX_PAGES_HARD) are returned.
    """
    if total <= 0:
        raise HelperError("no_pages", "PDF has no pages")
    cap = max(1, min(int(max_pages or MAX_PAGES_HARD), MAX_PAGES_HARD))
    raw = (spec or "").strip().lower()
    wanted: List[int] = []
    if raw in ("", "all"):
        wanted = list(range(1, total + 1))
    else:
        for token in raw.replace(" ", "").split(","):
            if not token:
                continue
            m = re.fullmatch(r"(\d+)(?:-(\d+))?", token)
            if not m:
                raise HelperError("bad_page_range", f"Invalid page range token: {token!r} (use e.g. 1-5 or 3,7-9)")
            a = int(m.group(1))
            b = int(m.group(2)) if m.group(2) else a
            if a < 1 or b < a:
                raise HelperError("bad_page_range", f"Invalid page range: {token!r}")
            wanted.extend(range(a, b + 1))
    seen = set()
    pages = [p for p in wanted if 1 <= p <= total and not (p in seen or seen.add(p))]
    if not pages:
        raise HelperError("page_out_of_range", f"No requested page exists (document has {total} pages)")
    truncated = len(pages) > cap
    selected = pages[:cap]
    next_range = _compress_pages(pages[cap : cap * 2]) if truncated else None
    return selected, truncated, next_range


def _compress_pages(pages: List[int]) -> str:
    """[11,12,13,20] -> "11-13,20"."""
    parts: List[str] = []
    start = prev = None
    for p in pages:
        if start is None:
            start = prev = p
        elif p == prev + 1:
            prev = p
        else:
            parts.append(f"{start}-{prev}" if prev != start else str(start))
            start = prev = p
    if start is not None:
        parts.append(f"{start}-{prev}" if prev != start else str(start))
    return ",".join(parts)


def is_meaningful_text(text: str, min_chars: int = DEFAULT_MIN_CHARS) -> bool:
    """A page counts as digital when it has >= min_chars visible chars and <10% garbage glyphs."""
    visible = re.sub(r"\s+", "", text or "")
    if len(visible) < min_chars:
        return False
    garbage = sum(len(m.group(0)) for m in _GARBAGE_RE.finditer(visible))
    return garbage / max(1, len(visible)) < 0.10


def _extract_text_pdfium(doc: Any, index: int) -> str:
    page = doc[index]
    try:
        textpage = page.get_textpage()
        try:
            return textpage.get_text_bounded() or ""
        finally:
            textpage.close()
    finally:
        page.close()


def _extract_text_pypdf(pdf_path: Path, index: int) -> str:
    try:
        from pypdf import PdfReader

        return PdfReader(str(pdf_path)).pages[index].extract_text() or ""
    except Exception:
        return ""


def _render_page(doc: Any, index: int, dpi: int, fmt: str, target: Path) -> Dict[str, Any]:
    if not (target.exists() and target.stat().st_size > 0):
        page = doc[index]
        try:
            image = page.render(scale=dpi / 72.0).to_pil()
        finally:
            page.close()
        if image.mode not in ("RGB", "L"):
            image = image.convert("RGB")
        tmp = target.with_name(f"{target.name}.tmp-{os.getpid()}")
        if fmt == "webp":
            image.save(tmp, "WEBP", quality=92, method=4)
        else:
            image.save(tmp, "PNG", optimize=True)
        os.replace(tmp, target)
        cached = False
    else:
        cached = True
    from PIL import Image

    with Image.open(target) as im:
        width, height = im.size
    return {
        "image_path": str(target),
        "image_sha256": sha256_file(target),
        "width": width,
        "height": height,
        "bytes": target.stat().st_size,
        "render_cached": cached,
    }


def read_pdf(
    pdf_path: str,
    pages: Optional[str] = None,
    dpi: int = DEFAULT_DPI,
    fmt: str = "webp",
    max_pages: int = MAX_PAGES_HARD,
    out_dir: Optional[str] = None,
    min_chars: int = DEFAULT_MIN_CHARS,
) -> Dict[str, Any]:
    import pypdfium2 as pdfium

    p = preflight(pdf_path)
    dpi = max(DPI_MIN, min(int(dpi or DEFAULT_DPI), DPI_MAX))
    fmt = "png" if str(fmt).lower() == "png" else "webp"
    pdf_sha = sha256_file(p)
    try:
        doc = pdfium.PdfDocument(str(p))
    except Exception as exc:  # encrypted / corrupt
        raise HelperError("pdf_open_failed", f"Cannot open PDF: {exc}") from exc
    try:
        total = len(doc)
        selected, truncated, next_range = parse_page_range(pages, total, max_pages)
        out = Path(out_dir or DEFAULT_OUT_DIR)
        results: List[Dict[str, Any]] = []
        for page_no in selected:
            idx = page_no - 1
            t0 = time.perf_counter()
            try:
                text = _extract_text_pdfium(doc, idx)
            except Exception:
                text = ""
            source = "pypdfium2"
            if not is_meaningful_text(text, min_chars):
                alt = _extract_text_pypdf(p, idx)
                if is_meaningful_text(alt, min_chars):
                    text, source = alt, "pypdf"
            if is_meaningful_text(text, min_chars):
                results.append({
                    "page": page_no,
                    "mode": "digital",
                    "text": text.strip(),
                    "chars": len(text.strip()),
                    "text_source": source,
                    "ms": round((time.perf_counter() - t0) * 1000.0, 1),
                })
                continue
            out.mkdir(parents=True, exist_ok=True)
            target = out / f"{pdf_sha[:32]}_p{page_no}_{dpi}.{fmt}"
            info = _render_page(doc, idx, dpi, fmt, target)
            info.update({"page": page_no, "mode": "image", "ms": round((time.perf_counter() - t0) * 1000.0, 1)})
            results.append(info)
    finally:
        doc.close()
    return {
        "ok": True,
        "pdf": str(p),
        "pdf_sha256": pdf_sha,
        "total_pages": total,
        "requested": pages or "",
        "max_pages": max(1, min(int(max_pages or MAX_PAGES_HARD), MAX_PAGES_HARD)),
        "dpi": dpi,
        "format": fmt,
        "truncated": truncated,
        "next_range": next_range,
        "digital_pages": [r["page"] for r in results if r["mode"] == "digital"],
        "image_pages": [r["page"] for r in results if r["mode"] == "image"],
        "pages": results,
    }


def main(argv: Optional[List[str]] = None) -> int:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    ap = argparse.ArgumentParser(description="Hybrid digital/scanned PDF page reader (no OCR engine).")
    ap.add_argument("--pdf", required=True)
    ap.add_argument("--pages", default="")
    ap.add_argument("--dpi", type=int, default=DEFAULT_DPI)
    ap.add_argument("--format", default="webp", choices=["webp", "png"])
    ap.add_argument("--max-pages", type=int, default=MAX_PAGES_HARD)
    ap.add_argument("--out-dir", default=None)
    ap.add_argument("--min-chars", type=int, default=DEFAULT_MIN_CHARS)
    args = ap.parse_args(argv)
    try:
        result = read_pdf(args.pdf, args.pages, args.dpi, args.format, args.max_pages, args.out_dir, args.min_chars)
    except HelperError as err:
        print(json.dumps({"ok": False, "error": err.code, "message": err.message}, ensure_ascii=False))
        return 2
    except Exception as exc:  # never crash without JSON
        print(json.dumps({"ok": False, "error": "internal_error", "message": str(exc)[:400]}, ensure_ascii=False))
        return 2
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
