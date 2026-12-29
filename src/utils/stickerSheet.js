// Print-ready sheets of manual QR stickers, as a PDF at true physical size.
//
//   Sheet   11.5 × 17.5 in
//   Sticker 2.7 × 3.4 in, 4 across × 5 down = 20 per sheet
//   Cell    2.875 × 3.5 in, sticker centred, leaving a cutting gap of
//           0.175 in between columns and 0.1 in between rows
//
// The artwork that never changes (header, brackets, wordmark, footer) is
// embedded once and reused for every sticker. The QR code and extension
// digits differ per sticker and are drawn as vector shapes, so they print
// sharp at any resolution and a 500-sticker PDF stays small.

import QRCode from 'qrcode';
import {
  PDFDocument, rgb,
  pushGraphicsState, popGraphicsState, concatTransformationMatrix,
} from 'pdf-lib';
import {
  STICKER_LAYOUT, renderStickerTemplatePng, stickerDigitsPaths,
} from './sticker.js';

const IN = 72; // PDF points per inch

export const SHEET = {
  width: 11.5, height: 17.5,
  cols: 4, rows: 5,
  stickerWidth: 2.7, stickerHeight: 3.4,
};
export const STICKERS_PER_SHEET = SHEET.cols * SHEET.rows;

const INK = rgb(0x0f / 255, 0x11 / 255, 0x15 / 255);
const RED = rgb(0xe5 / 255, 0x1e / 255, 0x25 / 255);
const CUT_LINE = rgb(0.35, 0.35, 0.35);

// QR modules as one SVG path in sticker coordinates. Horizontal runs are
// merged; rows overlap by a hair so viewers don't show seams between them.
function qrPath(url) {
  const { size, data } = QRCode.create(url, { errorCorrectionLevel: 'Q' }).modules;
  const { qrX, qrY, qrSize } = STICKER_LAYOUT;
  const m = qrSize / size;
  const n = (v) => v.toFixed(3);
  let d = '';
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      if (!data[row * size + col]) continue;
      const start = col;
      while (col + 1 < size && data[row * size + col + 1]) col++;
      const x0 = n(qrX + start * m);
      const x1 = n(qrX + (col + 1) * m);
      const y0 = n(qrY + row * m);
      const y1 = n(qrY + (row + 1) * m + (row + 1 < size ? 0.03 : 0));
      d += `M${x0} ${y0}L${x1} ${y0}L${x1} ${y1}L${x0} ${y1}Z`;
    }
  }
  return d;
}

function drawCutLines(page) {
  const { width, height, cols, rows } = SHEET;
  const line = (x0, y0, x1, y1) => page.drawLine({
    start: { x: x0 * IN, y: y0 * IN },
    end: { x: x1 * IN, y: y1 * IN },
    thickness: 0.5,
    color: CUT_LINE,
  });
  for (let c = 1; c < cols; c++) line((c * width) / cols, 0, (c * width) / cols, height);
  for (let r = 1; r < rows; r++) line(0, (r * height) / rows, width, (r * height) / rows);
}

/**
 * @param {{alert_url: string, digits: string|number}[]} items
 *   Placed left to right, top to bottom, in the order given.
 * @returns {Promise<Buffer>} PDF bytes
 */
export async function renderStickerSheetsPdf(items) {
  const pdf = await PDFDocument.create();
  pdf.setTitle('QR 4 Emergency sticker sheets (11.5 x 17.5 in)');
  const art = await pdf.embedPng(await renderStickerTemplatePng());

  const w = SHEET.stickerWidth * IN;
  const h = SHEET.stickerHeight * IN;
  const cellW = (SHEET.width * IN) / SHEET.cols;
  const cellH = (SHEET.height * IN) / SHEET.rows;

  let page;
  items.forEach((item, i) => {
    const slot = i % STICKERS_PER_SHEET;
    if (slot === 0) {
      page = pdf.addPage([SHEET.width * IN, SHEET.height * IN]);
      drawCutLines(page);
    }
    const col = slot % SHEET.cols;
    const row = Math.floor(slot / SHEET.cols);
    const left = col * cellW + (cellW - w) / 2;
    const top = SHEET.height * IN - row * cellH - (cellH - h) / 2; // PDF y runs upwards

    page.drawImage(art, { x: left, y: top - h, width: w, height: h });

    // Map sticker coordinates onto the printed size. drawSvgPath flips y.
    page.pushOperators(
      pushGraphicsState(),
      concatTransformationMatrix(
        w / STICKER_LAYOUT.width, 0, 0, h / STICKER_LAYOUT.height, left, top
      )
    );
    page.drawSvgPath(qrPath(item.alert_url), { x: 0, y: 0, color: INK, borderWidth: 0 });
    for (const d of stickerDigitsPaths(item.digits)) {
      page.drawSvgPath(d, { x: 0, y: 0, color: RED, borderWidth: 0 });
    }
    page.pushOperators(popGraphicsState());
  });

  return Buffer.from(await pdf.save());
}
