// Print-ready sheets of manual QR stickers, as a PDF at true physical size.
//
//   Sheet   11.5 × 17.5 in
//   Sticker 6.7 × 8.3 cm, 4 across × 5 down = 20
//   Gap     5 mm between stickers, the same across and down.
//           The grid is centred on the sheet. Small + marks show where the
//           cuts cross, in the middle of each gap.
//
// The artwork that never changes (header, brackets, wordmark, footer) is
// embedded once and reused for every sticker. The QR code, extension
// digits and border are drawn as vector shapes, so they stay sharp at any
// zoom or resolution and a 500-sticker PDF stays small.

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
  stickerWidth: 6.7 / 2.54, stickerHeight: 8.3 / 2.54,
  gap: 0.5 / 2.54,
  markArm: 0.12, // length of each arm of a cut mark
};
export const STICKERS_PER_SHEET = SHEET.cols * SHEET.rows;

const INK = rgb(0x0f / 255, 0x11 / 255, 0x15 / 255);
const RED = rgb(0xe5 / 255, 0x1e / 255, 0x25 / 255);
const CUT_MARK = rgb(0.35, 0.35, 0.35);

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

// The sticker's rounded border as an SVG path, along the stroke's centre.
const BORDER_PATH = (() => {
  const { width, height, borderWidth, cornerRadius } = STICKER_LAYOUT;
  const a = borderWidth / 2;
  const r = cornerRadius - a;
  const x1 = width - a;
  const y1 = height - a;
  const k = r * 0.44772; // bezier circle: distance of control point from corner
  return `M${a + r} ${a}L${x1 - r} ${a}C${x1 - k} ${a} ${x1} ${a + k} ${x1} ${a + r}`
    + `L${x1} ${y1 - r}C${x1} ${y1 - k} ${x1 - k} ${y1} ${x1 - r} ${y1}`
    + `L${a + r} ${y1}C${a + k} ${y1} ${a} ${y1 - k} ${a} ${y1 - r}`
    + `L${a} ${a + r}C${a} ${a + k} ${a + k} ${a} ${a + r} ${a}Z`;
})();

// Distance from one sticker to the next, and the blank margin around the
// centred grid, in inches.
const PITCH_X = SHEET.stickerWidth + SHEET.gap;
const PITCH_Y = SHEET.stickerHeight + SHEET.gap;
const MARGIN_X = (SHEET.width - SHEET.cols * PITCH_X + SHEET.gap) / 2;
const MARGIN_Y = (SHEET.height - SHEET.rows * PITCH_Y + SHEET.gap) / 2;

// A mark at every point where two cuts cross, half a gap away from the
// stickers. Arms never point outwards from the grid, so the outer marks
// are T shapes and the four corners are L shapes.
function drawCutMarks(page) {
  const { cols, rows, gap, markArm } = SHEET;
  const line = (x0, y0, x1, y1) => page.drawLine({
    start: { x: x0 * IN, y: y0 * IN },
    end: { x: x1 * IN, y: y1 * IN },
    thickness: 0.5,
    color: CUT_MARK,
  });
  for (let c = 0; c <= cols; c++) {
    for (let r = 0; r <= rows; r++) {
      const x = MARGIN_X - gap / 2 + c * PITCH_X;
      const y = MARGIN_Y - gap / 2 + r * PITCH_Y;
      line(x - (c > 0 ? markArm : 0), y, x + (c < cols ? markArm : 0), y);
      line(x, y - (r > 0 ? markArm : 0), x, y + (r < rows ? markArm : 0));
    }
  }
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

  let page;
  items.forEach((item, i) => {
    const slot = i % STICKERS_PER_SHEET;
    if (slot === 0) {
      page = pdf.addPage([SHEET.width * IN, SHEET.height * IN]);
      drawCutMarks(page);
    }
    const col = slot % SHEET.cols;
    const row = Math.floor(slot / SHEET.cols);
    const left = (MARGIN_X + col * PITCH_X) * IN;
    const top = (SHEET.height - MARGIN_Y - row * PITCH_Y) * IN; // PDF y runs upwards

    page.drawImage(art, { x: left, y: top - h, width: w, height: h });

    // Map sticker coordinates onto the printed size. drawSvgPath flips y.
    page.pushOperators(
      pushGraphicsState(),
      concatTransformationMatrix(
        w / STICKER_LAYOUT.width, 0, 0, h / STICKER_LAYOUT.height, left, top
      )
    );
    page.drawSvgPath(BORDER_PATH, {
      x: 0, y: 0, borderColor: INK, borderWidth: STICKER_LAYOUT.borderWidth,
    });
    page.drawSvgPath(qrPath(item.alert_url), { x: 0, y: 0, color: INK, borderWidth: 0 });
    for (const d of stickerDigitsPaths(item.digits)) {
      page.drawSvgPath(d, { x: 0, y: 0, color: RED, borderWidth: 0 });
    }
    page.pushOperators(popGraphicsState());
  });

  return Buffer.from(await pdf.save());
}
