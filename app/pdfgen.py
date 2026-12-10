"""Генерация простых PDF-заглушек для каталога КД/ТД."""

import os

from reportlab.lib.pagesizes import A4
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen import canvas

_FONT = "Helvetica"
_BOLD = "Helvetica-Bold"
_registered = False


def _register_fonts():
    """Регистрируем DejaVu (Docker) или Arial (Windows) для кириллицы."""
    global _registered, _FONT, _BOLD
    if _registered:
        return
    candidates = [
        (
            "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
            "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
        ),
        ("C:/Windows/Fonts/arial.ttf", "C:/Windows/Fonts/arialbd.ttf"),
    ]
    for regular, bold in candidates:
        if not os.path.exists(regular):
            continue
        try:
            pdfmetrics.registerFont(TTFont("MVP", regular))
            bold_path = bold if os.path.exists(bold) else regular
            pdfmetrics.registerFont(TTFont("MVP-Bold", bold_path))
            _FONT, _BOLD = "MVP", "MVP-Bold"
            break
        except Exception:
            continue
    _registered = True


def _wrap(text, font, size, max_width):
    lines, current = [], ""
    for word in str(text).split():
        trial = (current + " " + word).strip()
        if not current or pdfmetrics.stringWidth(trial, font, size) <= max_width:
            current = trial
        else:
            lines.append(current)
            current = word
    if current:
        lines.append(current)
    return lines or [""]


def generate_pdf(path, doc_id, number, name):
    """Пустая страница: крупное название во всю ширину + уникальный ID."""
    _register_fonts()
    os.makedirs(os.path.dirname(path), exist_ok=True)

    page = canvas.Canvas(path, pagesize=A4)
    width, height = A4

    page.setFillColorRGB(1, 1, 1)
    page.rect(0, 0, width, height, fill=1, stroke=0)

    lines = _wrap(name, _BOLD, 38, width - 80)
    y = height / 2 + (len(lines) - 1) * 26
    page.setFont(_BOLD, 38)
    page.setFillColorRGB(0.10, 0.15, 0.22)
    for line in lines:
        page.drawCentredString(width / 2, y, line)
        y -= 52

    page.setFont(_FONT, 16)
    page.setFillColorRGB(0.35, 0.40, 0.45)
    page.drawCentredString(width / 2, height / 2 - 80, str(number))

    page.setFont(_FONT, 11)
    page.drawCentredString(width / 2, 60, "ID документа: %s" % doc_id)

    page.showPage()
    page.save()
