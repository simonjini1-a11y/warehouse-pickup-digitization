/**
 * generate-pdf.js
 *
 * Drop-in replacement for the Chrome/Puppeteer-based PDF generation step.
 * Produces a signed pickup-confirmation PDF WITHOUT launching any browser
 * process — this removes the EDR's reason to block the pipeline (there is
 * no more headless Chrome process to flag), and removes the "garbled
 * Hebrew" issue because the Hebrew font is embedded directly into the PDF
 * as real glyphs instead of relying on Chrome's system font resolution +
 * page rendering pipeline.
 */

const fs = require('fs');
const path = require('path');
const { PDFDocument, rgb } = require('pdf-lib');
const fontkit = require('@pdf-lib/fontkit');

const FONT_PATH = path.join(__dirname, 'NotoSansHebrew.ttf');
const FONT_REGULAR_PATH = path.join(__dirname, 'NotoSansHebrew-Regular.ttf');
const FONT_BOLD_PATH = path.join(__dirname, 'NotoSansHebrew-Bold.ttf');
const LOGOS_DIR = path.join(__dirname, 'logos');
const COMPANY_LOGO_PATH = path.join(LOGOS_DIR, 'company_logo.png');
// Maps a courier company name (exactly as chosen on the tablet) to its logo
// file under logos/. Keep this in sync with COURIER_COMPANIES in tablet.html:
// adding a company there but not here just means no logo card is shown for
// it (falls back gracefully to plain text), nothing breaks.
const COURIER_LOGO_FILES = {
  'שליחי הדרום': 'courier_a_logo.png',
  'אקספרס צפון': 'courier_b_logo.png',
  'מהיר ליין': 'courier_c_logo.png',
};

// --- RTL handling ---------------------------------------------------------
// Empirically verified against this exact pdf-lib + @pdf-lib/fontkit +
// NotoSansHebrew combination:
//   - A drawText() call containing ONLY Hebrew letters/punctuation/spaces/
//     colons/quotes renders with CORRECT reading order automatically —
//     no manual character reversal needed, pdf-lib/fontkit handles it.
//   - A drawText() call that mixes Hebrew characters with a run of ASCII
//     DIGITS in the same call scrambles the digit run's internal order
//     (e.g. "500123" comes out as "321005") even though the surrounding
//     Hebrew renders fine. This reproduces regardless of whether the
//     digits touch the Hebrew directly or are separated by ": ".
// Fix: never pass Hebrew and digits to the same drawText() call. Split the
// line into tokens at digit-run boundaries, draw each token with its own
// drawText() call, and place tokens right-to-left in their ORIGINAL
// logical order.
function splitForRTLDrawing(text) {
  return (
    text.match(/[A-Za-z0-9]+(?:[.,:/\- ]+[A-Za-z0-9]+)*|[^A-Za-z0-9]+/g) || [
      text,
    ]
  );
}

function drawRTLLine(page, font, text, { xRight, y, size, color }) {
  const tokens = splitForRTLDrawing(text);
  let cursorX = xRight;
  for (const token of tokens) {
    const w = font.widthOfTextAtSize(token, size);
    cursorX -= w;
    page.drawText(token, { x: cursorX, y, size, font, color });
  }
  return cursorX;
}

async function generatePickupPdf({
  invoiceNumber,
  customerName,
  driverName,
  date = new Date(),
  signatureImageBase64 = null,
} = {}) {
  const pdfDoc = await PDFDocument.create();
  pdfDoc.registerFontkit(fontkit);

  const fontBytes = fs.readFileSync(FONT_PATH);
  const hebrewFont = await pdfDoc.embedFont(fontBytes, { subset: true });

  const page = pdfDoc.addPage([595.28, 841.89]); // A4
  const { width, height } = page.getSize();
  const marginRight = width - 50;
  let y = height - 70;

  const drawRTL = (text, size = 12, color = rgb(0, 0, 0)) => {
    drawRTLLine(page, hebrewFont, text, { xRight: marginRight, y, size, color });
    y -= size + 14;
  };

  drawRTL('אישור איסוף דיגיטלי', 20, rgb(0.1, 0.1, 0.1));
  y -= 10;
  drawRTL(`מספר חשבונית: ${invoiceNumber || ''}`, 13);
  drawRTL(`שם לקוח: ${customerName || ''}`, 13);
  drawRTL(`שם נהג: ${driverName || ''}`, 13);
  drawRTL(
    `תאריך: ${date.toLocaleDateString('he-IL')} ${date.toLocaleTimeString('he-IL')}`,
    13
  );

  y -= 20;
  drawRTL('חתימת הנהג:', 13);

  if (signatureImageBase64) {
    const base64Data = signatureImageBase64.replace(/^data:image\/\w+;base64,/, '');
    const imgBytes = Buffer.from(base64Data, 'base64');
    const isPng = signatureImageBase64.includes('image/png');
    const img = isPng
      ? await pdfDoc.embedPng(imgBytes)
      : await pdfDoc.embedJpg(imgBytes);
    const sigWidth = 200;
    const sigHeight = (img.height / img.width) * sigWidth;
    page.drawImage(img, {
      x: marginRight - sigWidth,
      y: y - sigHeight,
      width: sigWidth,
      height: sigHeight,
    });
    y -= sigHeight + 10;
  } else {
    y -= 40;
    page.drawLine({
      start: { x: marginRight - 200, y },
      end: { x: marginRight, y },
      thickness: 1,
      color: rgb(0.5, 0.5, 0.5),
    });
  }

  return pdfDoc.save();
}

// --- Standalone self-test -------------------------------------------------
if (require.main === module) {
  (async () => {
    const pdfBytes = await generatePickupPdf({
      invoiceNumber: '500123',
      customerName: 'חברת בדיקה בע"מ',
      driverName: 'ישראל ישראלי',
      date: new Date(),
    });
    const outPath = path.join(__dirname, 'test-output.pdf');
    fs.writeFileSync(outPath, pdfBytes);
    console.log('PDF written to', outPath);
  })().catch((err) => {
    console.error('FAILED:', err);
    process.exit(1);
  });
}

// ============================================================================
// generateConfirmationPdf — drop-in replacement for buildConfirmationHtml()
// + generatePdf() in the real server.js. Takes the SAME data shape
// ({ doc, pickup, timestamp, signatureDataUrl }) plus the project's own
// constants/helpers as `deps` (so this module never hardcodes Hebrew
// strings itself — it only lays out whatever text server.js gives it).
// ============================================================================

const { StandardFonts } = require('pdf-lib');

function mmToPt(mm) {
  return (mm * 72) / 25.4;
}

// Word-wrap a Hebrew/mixed line to fit maxWidth, breaking on spaces.
function wrapLine(text, font, size, maxWidth) {
  const words = text.split(' ');
  const lines = [];
  let current = '';
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (font.widthOfTextAtSize(candidate, size) > maxWidth && current) {
      lines.push(current);
      current = word;
    } else {
      current = candidate;
    }
  }
  if (current) lines.push(current);
  return lines;
}

// Draws a Code 39 barcode directly as black rectangles (port of the
// project's own code39Svg() bar-pattern logic) — no SVG rasterization,
// no browser, so nothing for an EDR to flag.
function drawCode39Barcode(page, CODE39, text, { xCenter, yBottom, moduleMm = 0.33, heightMm = 14 }) {
  const chars = `*${String(text).toUpperCase()}*`.split('');
  if (chars.some((c) => !CODE39[c])) {
    throw new Error(`Unsupported barcode character in: ${text}`);
  }
  const NARROW = 1;
  const WIDE = 3;
  const QUIET = 10;
  let x = QUIET;
  const bars = [];
  chars.forEach((c, ci) => {
    CODE39[c].split('').forEach((bit, i) => {
      const w = bit === '1' ? WIDE : NARROW;
      if (i % 2 === 0) bars.push({ x, width: w });
      x += w;
    });
    if (ci < chars.length - 1) x += NARROW;
  });
  const totalUnits = x + QUIET;
  const moduleWidthPt = mmToPt(moduleMm);
  const totalWidthPt = totalUnits * moduleWidthPt;
  const heightPt = mmToPt(heightMm);
  const xStart = xCenter - totalWidthPt / 2;
  for (const bar of bars) {
    page.drawRectangle({
      x: xStart + bar.x * moduleWidthPt,
      y: yBottom,
      width: bar.width * moduleWidthPt,
      height: heightPt,
      color: rgb(0, 0, 0),
    });
  }
  return { totalWidthPt, heightPt };
}

async function generateConfirmationPdf({ doc, pickup, timestamp, signatureDataUrl }, outputPdfPath, deps) {
  const { DOC_TYPES, PICKUP_TYPE_LABELS, DECLARATION_TEXT, CODE39, barcodeText, docKey, formatDateTime } = deps;

  const pdfDoc = await PDFDocument.create();
  pdfDoc.registerFontkit(fontkit);
  const regularPath = fs.existsSync(FONT_REGULAR_PATH) ? FONT_REGULAR_PATH : FONT_PATH;
  const boldPath = fs.existsSync(FONT_BOLD_PATH) ? FONT_BOLD_PATH : FONT_PATH;
  const font = await pdfDoc.embedFont(fs.readFileSync(regularPath), { subset: true });
  const fontBold = await pdfDoc.embedFont(fs.readFileSync(boldPath), { subset: true });
  const monoFont = await pdfDoc.embedFont(StandardFonts.Courier);

  const page = pdfDoc.addPage([595.28, 841.89]); // A4
  const { width, height } = page.getSize();
  const marginMm = 16;
  const margin = mmToPt(marginMm);
  const xRight = width - margin;
  const xLeft = margin;
  const contentWidth = width - 2 * margin;

  // ---- Palette ----
  const TEAL = rgb(0x0e / 255, 0x7c / 255, 0x7b / 255);
  const TEAL_DARK = rgb(0x08 / 255, 0x4a / 255, 0x49 / 255);
  const GRAY = rgb(0x5c / 255, 0x6b / 255, 0x6a / 255);
  const DARK = rgb(0x12 / 255, 0x18 / 255, 0x1c / 255);
  const WHITE = rgb(1, 1, 1);
  const LINE_GRAY = rgb(0xe1 / 255, 0xe6 / 255, 0xe6 / 255);
  const BOX_GRAY = rgb(0xb9 / 255, 0xc5 / 255, 0xc4 / 255);
  const PANEL_BG = rgb(0xf3 / 255, 0xf7 / 255, 0xf6 / 255);

  // ============================================================
  // Header: big company logo, centered at the top of the page
  // ============================================================
  let y = height - margin;
  if (fs.existsSync(COMPANY_LOGO_PATH)) {
    const companyLogoImg = await pdfDoc.embedPng(fs.readFileSync(COMPANY_LOGO_PATH));
    const logoSize = mmToPt(26);
    page.drawImage(companyLogoImg, {
      x: width / 2 - logoSize / 2,
      y: y - logoSize,
      width: logoSize,
      height: logoSize,
    });
    y -= logoSize + 8;
  } else {
    const brandSize = 22;
    const brandWidth = fontBold.widthOfTextAtSize('DemoLab', brandSize);
    page.drawText('DemoLab', { x: width / 2 - brandWidth / 2, y: y - brandSize, size: brandSize, font: fontBold, color: TEAL_DARK });
    y -= brandSize + 8;
  }
  const docTitleSize = 12;
  const docTitleText = 'אישור איסוף סחורה';
  const docTitleWidth = font.widthOfTextAtSize(docTitleText, docTitleSize);
  drawRTLLine(page, font, docTitleText, { xRight: width / 2 + docTitleWidth / 2, y: y - docTitleSize, size: docTitleSize, color: GRAY });
  y -= docTitleSize + 16;
  page.drawLine({ start: { x: xLeft, y }, end: { x: xRight, y }, thickness: 2, color: TEAL });
  y -= 30;

  // ---- H1: "{label} {docNum}" with a short teal accent bar beside it ----
  const label = DOC_TYPES[doc.table].label;
  const h1Size = 19;
  const h1Text = `${label} ${doc.docNum}`;
  // h1Text is drawn with fontBold below, so its width must be measured with
  // fontBold too - measuring with the regular font (as before) under-counts
  // the width (bold glyphs are wider), which pushed the accent bar too close
  // to / overlapping the text.
  const h1Width = (() => {
    let w = 0;
    for (const t of splitForRTLDrawing(h1Text)) w += fontBold.widthOfTextAtSize(t, h1Size);
    return w;
  })();
  const h1BarGap = 10;
  const h1BarWidth = 4;
  drawRTLLine(page, fontBold, h1Text, { xRight, y, size: h1Size, color: TEAL_DARK });
  page.drawRectangle({
    x: xRight - h1Width - h1BarGap - h1BarWidth,
    y: y - h1Size + 2,
    width: h1BarWidth,
    height: h1Size + 4,
    color: TEAL,
  });
  y -= h1Size + 22;

  // ============================================================
  // Rows panel: light background card, bold labels, clear rhythm
  // ============================================================
  const rows = [
    ['לקוח', doc.customerName],
    ['שם האוסף', pickup.signerName],
    ['טלפון', pickup.signerPhone],
    ['חברת שליחויות', pickup.pickupType === 'courier' ? pickup.company : ''],
    ['סוג איסוף', PICKUP_TYPE_LABELS[pickup.pickupType]],
    ['תאריך ושעת האיסוף', formatDateTime(timestamp)],
  ].filter((r) => r[1]);

  const rowFontSize = 12;
  const rowPaddingV = 11;
  const panelPaddingV = 14;
  const panelPaddingH = 18;
  const panelTop = y;
  const panelHeight = panelPaddingV * 2 + rows.length * (rowFontSize + rowPaddingV) - rowPaddingV + 2;
  page.drawRectangle({
    x: xLeft,
    y: panelTop - panelHeight,
    width: contentWidth,
    height: panelHeight,
    color: PANEL_BG,
  });
  y -= panelPaddingV + rowFontSize * 0.8;

  const labelColWidth = 130;
  rows.forEach(([rowLabel, rowValue], i) => {
    drawRTLLine(page, fontBold, `${rowLabel}:`, {
      xRight: xRight - panelPaddingH,
      y,
      size: rowFontSize,
      color: TEAL_DARK,
    });
    drawRTLLine(page, font, String(rowValue), {
      xRight: xRight - panelPaddingH - labelColWidth,
      y,
      size: rowFontSize,
      color: DARK,
    });
    if (i < rows.length - 1) {
      const lineY = y - rowPaddingV * 0.55;
      page.drawLine({
        start: { x: xLeft + panelPaddingH, y: lineY },
        end: { x: xRight - panelPaddingH, y: lineY },
        thickness: 0.75,
        color: LINE_GRAY,
      });
    }
    y -= rowFontSize + rowPaddingV;
  });
  y = panelTop - panelHeight - 22;

  // ---- Courier logo card: "נאסף ע״י: [logo]", only when we have a logo
  // for this exact company name ----
  const courierLogoFile = pickup.pickupType === 'courier' ? COURIER_LOGO_FILES[pickup.company] : null;
  if (courierLogoFile && fs.existsSync(path.join(LOGOS_DIR, courierLogoFile))) {
    const courierImg = await pdfDoc.embedPng(fs.readFileSync(path.join(LOGOS_DIR, courierLogoFile)));
    const cardH = mmToPt(22);
    page.drawRectangle({ x: xLeft, y: y - cardH, width: contentWidth, height: cardH, borderColor: BOX_GRAY, borderWidth: 1.25, color: WHITE });
    const label = 'נאסף ע״י:';
    const labelSize = 11;
    drawRTLLine(page, fontBold, label, { xRight: xRight - 16, y: y - cardH / 2 - labelSize * 0.35, size: labelSize, color: GRAY });
    const labelWidth = fontBold.widthOfTextAtSize(label, labelSize);
    const logoPadding = 4;
    const logoBoxH = cardH - 16;
    const logoBoxW = Math.min(logoBoxH * (courierImg.width / courierImg.height) * 1.1, contentWidth * 0.5);
    const scale = Math.min((logoBoxW - logoPadding * 2) / courierImg.width, (logoBoxH - logoPadding * 2) / courierImg.height);
    const logoW = courierImg.width * scale, logoH = courierImg.height * scale;
    const logoBoxX = xRight - 16 - labelWidth - 14 - logoBoxW;
    page.drawImage(courierImg, {
      x: logoBoxX + (logoBoxW - logoW) / 2,
      y: y - cardH / 2 - logoH / 2,
      width: logoW,
      height: logoH,
    });
    y -= cardH + 24;
  }

  // ---- Others line ----
  const others = pickup.docs.filter((d) => docKey(d.table, d.docNum) !== docKey(doc.table, doc.docNum));
  if (others.length) {
    const othersText = `באותו איסוף נאספו גם: ${others.map((o) => `${DOC_TYPES[o.table].label} ${o.docNum}`).join(', ')}`;
    for (const line of wrapLine(othersText, font, 10.5, contentWidth - 16)) {
      drawRTLLine(page, font, line, { xRight: xRight - 16, y, size: 10.5, color: GRAY });
      y -= 14;
    }
    y -= 8;
  }

  // ============================================================
  // Declaration: bold, boxed callout so it reads as a legal statement
  // ============================================================
  const declSize = 11.5;
  const declLines = wrapLine(DECLARATION_TEXT, fontBold, declSize, contentWidth - 32);
  const declPaddingV = 12;
  const declBoxHeight = declLines.length * (declSize + 6) - 6 + declPaddingV * 2;
  page.drawRectangle({ x: xLeft, y: y - declBoxHeight, width: 4, height: declBoxHeight, color: TEAL });
  page.drawRectangle({
    x: xLeft + 4,
    y: y - declBoxHeight,
    width: contentWidth - 4,
    height: declBoxHeight,
    color: PANEL_BG,
  });
  let declY = y - declPaddingV - declSize * 0.85;
  for (const line of declLines) {
    drawRTLLine(page, fontBold, line, { xRight: xRight - 16, y: declY, size: declSize, color: TEAL_DARK });
    declY -= declSize + 6;
  }
  y -= declBoxHeight + 24;

  // ============================================================
  // Signature box: titled card with the signature image centered
  // ============================================================
  const sigBoxWidth = contentWidth;
  const sigImgMaxWidth = Math.min(mmToPt((380 / 96) * 25.4), sigBoxWidth - 28);
  const base64 = String(signatureDataUrl || '').replace(/^data:image\/png;base64,/, '');
  let sigImg = null;
  let sigDrawWidth = 0;
  let sigDrawHeight = 0;
  if (base64) {
    sigImg = await pdfDoc.embedPng(Buffer.from(base64, 'base64'));
    const maxH = mmToPt((160 / 96) * 25.4);
    const scale = Math.min(sigImgMaxWidth / sigImg.width, maxH / sigImg.height, 1);
    sigDrawWidth = sigImg.width * scale;
    sigDrawHeight = sigImg.height * scale;
  }
  const sigTitleSize = 10.5;
  const captionSize = 9;
  const boxPadding = 16;
  const boxHeight = sigTitleSize + 10 + (sigDrawHeight || 60) + boxPadding * 1.4 + captionSize + 10;
  const boxTop = y;
  const boxBottom = boxTop - boxHeight;
  page.drawRectangle({
    x: xLeft,
    y: boxBottom,
    width: sigBoxWidth,
    height: boxHeight,
    borderColor: BOX_GRAY,
    borderWidth: 1.25,
  });
  const sigTitleText = 'חתימה';
  drawRTLLine(page, fontBold, sigTitleText, {
    xRight: xRight - boxPadding,
    y: boxTop - boxPadding - sigTitleSize * 0.8,
    size: sigTitleSize,
    color: TEAL_DARK,
  });
  page.drawLine({
    start: { x: xLeft + boxPadding, y: boxTop - boxPadding - sigTitleSize - 6 },
    end: { x: xRight - boxPadding, y: boxTop - boxPadding - sigTitleSize - 6 },
    thickness: 0.75,
    color: LINE_GRAY,
  });
  if (sigImg) {
    page.drawImage(sigImg, {
      x: xLeft + (sigBoxWidth - sigDrawWidth) / 2,
      y: boxBottom + boxPadding + captionSize + 10,
      width: sigDrawWidth,
      height: sigDrawHeight,
    });
  }
  const captionText = 'חתימת האוסף, נחתמה על מסך מגע בחלון השירות';
  const captionWidth = font.widthOfTextAtSize(captionText, captionSize);
  drawRTLLine(page, font, captionText, {
    xRight: xLeft + sigBoxWidth / 2 + captionWidth / 2,
    y: boxBottom + boxPadding - 2,
    size: captionSize,
    color: GRAY,
  });

  // ============================================================
  // Barcode, fixed at the bottom of the page
  // ============================================================
  const bc = barcodeText(doc.table, doc.docNum);
  const barcodeBottomMargin = 16;
  page.drawLine({
    start: { x: xLeft, y: barcodeBottomMargin + 40 },
    end: { x: xRight, y: barcodeBottomMargin + 40 },
    thickness: 0.75,
    color: LINE_GRAY,
  });
  drawCode39Barcode(page, CODE39, bc, {
    xCenter: width / 2,
    yBottom: barcodeBottomMargin + 14,
    moduleMm: 0.33,
    heightMm: 14,
  });
  const bcTextWidth = monoFont.widthOfTextAtSize(bc, 9);
  page.drawText(bc, {
    x: width / 2 - bcTextWidth / 2,
    y: barcodeBottomMargin,
    size: 9,
    font: monoFont,
    color: rgb(0, 0, 0),
  });

  const pdfBytes = await pdfDoc.save();
  fs.writeFileSync(outputPdfPath, pdfBytes);
  if (!fs.existsSync(outputPdfPath)) throw new Error('PDF file was not created');
  return outputPdfPath;
}

module.exports = {
  generatePickupPdf,
  splitForRTLDrawing,
  generateConfirmationPdf,
  drawCode39Barcode,
};
