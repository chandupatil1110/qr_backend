// Print-ready sticker renderer — matches the target design 1:1
// (red header, black corner brackets around the QR, symmetric BE NAYAK +
// medical cross + extension pill + medical cross + BE NAYAK row, red
// footer with two icon rows). Rendered by generating an SVG and
// rasterising via @resvg/resvg-js. All icons are drawn as inline SVG
// primitives so no Material icon font needs to ship server-side.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import QRCode from 'qrcode';
import { Resvg } from '@resvg/resvg-js';
import wawoff from 'wawoff2';
import opentype from 'opentype.js';

const RED = '#E51E25';
const INK = '#0F1115';
const WHITE = '#FFFFFF';

// Insert dashes between the segments of an Indian vehicle number to
// match the sticker artwork (MH12AE0786 → MH12-AE-0786, 22BH1234AA →
// 22-BH-1234-AA). Falls through unchanged for strings that don't match
// either format so free-form/legacy values still render.
function formatVehicleNumber(raw) {
  const s = String(raw || '').replace(/[\s-]+/g, '').toUpperCase();
  const std = s.match(/^([A-Z]{2})([0-9]{2})([A-Z]{1,2})([0-9]{4})$/);
  if (std) return `${std[1]}${std[2]}-${std[3]}-${std[4]}`;
  const bh = s.match(/^([0-9]{2})(BH)([0-9]{4})([A-Z]{1,2})$/);
  if (bh) return `${bh[1]}-${bh[2]}-${bh[3]}-${bh[4]}`;
  return s;
}

// ── Fonts ────────────────────────────────────────────────────────────
//
// resvg-js's prebuilt binary on Railway's build image was silently
// dropping every <text> node — probe PNGs came back as ~100-byte white
// blanks. We tried both WOFF and WOFF2 buffers and both failed. Whatever
// version of usvg the deployed resvg-js links against can't resolve
// text on that host.
//
// Rather than fight resvg's font engine, we PRE-RENDER every text node
// into an SVG <path> before handing the SVG to resvg. opentype.js reads
// the TTF (produced from WOFF2 via wawoff2's pure-WASM Brotli decoder),
// converts a string into glyph outlines, and emits <path d="..."/>.
// resvg then only has to render geometry, which it does perfectly on
// every platform. Zero runtime font lookups, no libc/musl edge cases,
// no reliance on defaultFontFamily fallbacks.
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const nodeModules = path.resolve(__dirname, '../../node_modules');

function loadFontBuffer(rel) {
  const abs = path.join(nodeModules, rel);
  if (!fs.existsSync(abs)) throw new Error(`font not found at ${abs}`);
  return fs.readFileSync(abs);
}

async function loadTtfFromWoff2(baseRel) {
  const woff2 = loadFontBuffer(`${baseRel}.woff2`);
  // wawoff.decompress returns a Uint8Array that is a VIEW into WASM
  // memory — a 16 MB shared pool that wawoff2 reuses across calls.
  // Later decompressions overwrite earlier views (silently: the length
  // field stays right, but the bytes get scrambled). Copy the region
  // into a fresh ArrayBuffer immediately so nothing else can touch it.
  const view = await wawoff.decompress(woff2);
  const owned = new Uint8Array(view.byteLength);
  owned.set(view);
  return owned;
}

// opentype.parse takes an ArrayBuffer of the exact font bytes. Our
// Uint8Arrays always own their whole ArrayBuffer here (see above), so
// we can hand the buffer over directly.
function parseOpentype(u8) {
  return opentype.parse(u8.buffer);
}

// Fonts are exported so marketing renderers (e.g. scripts/generate-phone-mockup.js)
// can reuse the exact same typography without independently decompressing
// WOFF2 → TTF and parsing again.
export let FONT_HEADING = null; // Poppins 900 — headings, brackets, footer badges
export let FONT_BODY = null;    // Poppins 600 — labels, website/email
export let FONT_MONO = null;    // JetBrains Mono 700 — vehicle plate + digits

// Fonts are loaded in the BACKGROUND after module import — NOT with
// a top-level await. Previously a top-level await here blocked the
// entire import chain (server.js → app.js → routes → services →
// utils/sticker.js), so the HTTP server didn't bind until ~5-15s of
// sequential WOFF2/Brotli decompression + opentype parsing finished.
// On Railway that showed up as slow deploys — the container was up
// but /health didn't respond, and Railway's wait-for-healthy phase
// stretched the deploy by minutes. Lazy loading fixes that: import
// is instant, server binds immediately, and sticker-generating
// endpoints (rare — manual QR mint only) await the promise below.
//
// Sequential (not Promise.all) because wawoff2's WASM instance holds
// a single shared memory buffer; concurrent decompresses corrupt each
// other's output even though the promises settle without error.
const _fontsPromise = (async () => {
  try {
    const ttf900 = await loadTtfFromWoff2('@fontsource/poppins/files/poppins-latin-900-normal');
    const ttf600 = await loadTtfFromWoff2('@fontsource/poppins/files/poppins-latin-600-normal');
    const ttfMono = await loadTtfFromWoff2('@fontsource/jetbrains-mono/files/jetbrains-mono-latin-700-normal');
    FONT_HEADING = parseOpentype(ttf900);
    FONT_BODY = parseOpentype(ttf600);
    FONT_MONO = parseOpentype(ttfMono);
    console.log(
      `[sticker] fonts decompressed + parsed: Poppins 900 (${ttf900.length}B), ` +
        `Poppins 600 (${ttf600.length}B), JetBrains Mono 700 (${ttfMono.length}B)`
    );
    return true;
  } catch (e) {
    console.error(
      '[sticker] FONT LOAD FAILED — stickers will render without text. ' +
        'Run `npm install` in backend/ so @fontsource/*, wawoff2, opentype.js ' +
        `land in node_modules. (${e.message})`
    );
    return false;
  }
})();

// Callers that need fonts (renderStickerPng) await this before rendering.
// Idempotent — the promise resolves once and every subsequent await gets
// the cached result immediately.
export async function ensureFontsLoaded() {
  return _fontsPromise;
}

// Measure the rendered width of a string in the given font at the given
// size, matching the exact glyph walk + kerning + letter-spacing that
// textPath() uses. Callers use this to place icons and neighbouring text
// with sub-pixel accuracy instead of relying on hardcoded estimates
// (which drift whenever fonts, sizes, or copy change).
export function measureTextWidth(text, { font, size, letterSpacing = 0 }) {
  if (!font || !text) return 0;
  const str = String(text);
  const scale = size / font.unitsPerEm;
  const glyphs = font.stringToGlyphs(str);
  let advance = 0;
  for (let i = 0; i < glyphs.length; i++) {
    advance += glyphs[i].advanceWidth * scale;
    if (i < glyphs.length - 1) {
      const kern = font.getKerningValue
        ? font.getKerningValue(glyphs[i], glyphs[i + 1]) * scale
        : 0;
      advance += kern + letterSpacing;
    }
  }
  return advance;
}

// Serialise an opentype.js Path.commands array into an SVG `d`
// attribute value. Round every coordinate to `precision` decimals.
// This is a drop-in replacement for opentype's `.toPathData()` which
// occasionally emits "NaN" for coordinates that are effectively
// integers with tiny FP drift (e.g. 386.0000000000003) — see the
// long comment in textPath() for the details.
function commandsToPathData(commands, precision) {
  const r = (n) => n.toFixed(precision);
  let d = '';
  for (const c of commands) {
    switch (c.type) {
      case 'M': d += `M${r(c.x)} ${r(c.y)}`; break;
      case 'L': d += `L${r(c.x)} ${r(c.y)}`; break;
      case 'Q': d += `Q${r(c.x1)} ${r(c.y1)} ${r(c.x)} ${r(c.y)}`; break;
      case 'C': d += `C${r(c.x1)} ${r(c.y1)} ${r(c.x2)} ${r(c.y2)} ${r(c.x)} ${r(c.y)}`; break;
      case 'Z': d += 'Z'; break;
    }
    d += ' ';
  }
  return d.trim();
}

// ── Text → SVG <path> ─────────────────────────────────────────────────
//
// opentype.js's font.getPath(text, x, y, size) draws text at the given
// left-baseline anchor without kerning-adjusted letter tracking, so we
// walk glyph-by-glyph to support letter-spacing (needed for the tracked
// "SCAN TO CALL OWNER" subhead and the mono digits inside the pill).
//
// Exported so marketing renderers can compose their own SVGs with the
// exact same typography — see scripts/generate-phone-mockup.js.
//
// - anchor: 'start' | 'middle' | 'end' — matches SVG text-anchor
// - letterSpacing: extra pixels between glyphs (SVG spec's default is 0)
// - y is the BASELINE, exactly as in <text y="…">
export function textPath(text, x, y, {
  font, size, fill = INK, anchor = 'start', letterSpacing = 0,
}) {
  if (!font) return ''; // Fonts failed to load — degrade silently.
  const str = String(text ?? '');
  if (!str) return '';

  const scale = size / font.unitsPerEm;

  // Total advance width across every glyph (opentype exposes advance
  // in font units; multiply by scale for px). Kerning between adjacent
  // pairs is added to the running total so anchored placement is
  // pixel-accurate.
  const glyphs = font.stringToGlyphs(str);
  let advance = 0;
  for (let i = 0; i < glyphs.length; i++) {
    advance += glyphs[i].advanceWidth * scale;
    if (i < glyphs.length - 1) {
      const kern = font.getKerningValue
        ? font.getKerningValue(glyphs[i], glyphs[i + 1]) * scale
        : 0;
      advance += kern + letterSpacing;
    }
  }

  let cursor = x;
  if (anchor === 'middle') cursor = x - advance / 2;
  else if (anchor === 'end') cursor = x - advance;

  // Emit ONE <path> per glyph rather than concatenating every glyph's
  // path commands into a single huge `d` attribute. resvg-js silently
  // truncates path data past a length threshold (~10K chars) — long
  // strings like "support@qr4emergency.com" produced ~13K-char paths
  // that rendered only their first ~16 glyphs, so the ".com" tail
  // disappeared. Individual glyph paths stay under 1K chars each and
  // render identically to one big path.
  //
  // We serialise the path COMMANDS ourselves rather than calling
  // opentype's `.toPathData(precision)` because that method has an
  // edge-case bug: when a glyph's transformed coordinate lands on
  // something like 386.0000000000003 (FP drift from accumulated cursor
  // scaling), it can emit "NaN" into the string even though the
  // commands array holds the correct number. That happened
  // reproducibly on the third 'e' in "emergency" — resvg then dropped
  // that glyph, leaving a visible gap. Our serializer just does
  // `n.toFixed(2)` per number and never introduces NaN.
  let out = '';
  for (let i = 0; i < glyphs.length; i++) {
    const g = glyphs[i];
    const d = commandsToPathData(g.getPath(cursor, y, size).commands, 2);
    if (d) out += `<path d="${d}" fill="${fill}"/>`;
    cursor += g.advanceWidth * scale;
    if (i < glyphs.length - 1) {
      const kern = font.getKerningValue
        ? font.getKerningValue(glyphs[i], glyphs[i + 1]) * scale
        : 0;
      cursor += kern + letterSpacing;
    }
  }
  return out;
}

// Base coordinate space. Width is sized so "QR 4 EMERGENCY" at Poppins
// Black 40pt fits with ~15px of horizontal breathing room. resvg
// rasterises at 3× (width * 3 on the outer svg) for print-crisp PNGs.
const W = 460;

// Vertical layout — matches the PDF reference:
//   1. Red header: QR 4 EMERGENCY + SCAN TO CALL OWNER
//   2. QR frame with corner brackets.
//      Top bracket line:    vehicle number (where auto QR)
//      Bottom bracket line: actual extension digits (NOT the
//                           "Extension Number" placeholder label — the
//                           real printed digits sit on this line, same
//                           red mono treatment as the vehicle number)
//      Red medical crosses flanking the frame OUTSIDE on left + right
//   3. Centered large "BE NAYAK" wordmark
//   4. Small "qr4emergency.com" line
//   5. Red footer: ⚠ ACCIDENT | 📍 TRACKING | ℗ NO PARKING
const HEADER_H = 80;
const HEADER_TO_FRAME_GAP = 20; // clearance above vehicle text (text extends above frame top)

const QR_SIZE = 260;
const QR_MARGIN_TOP = 18;    // gap between QR top and top bracket line
const QR_MARGIN_BOTTOM = 18; // gap between QR bottom and bottom bracket line
const QR_FRAME_H = QR_SIZE + QR_MARGIN_TOP + QR_MARGIN_BOTTOM;
const QR_FRAME_W = 300;
const QR_FRAME_TOP = HEADER_H + HEADER_TO_FRAME_GAP;
const QR_FRAME_X = (W - QR_FRAME_W) / 2;
const QR_X = (W - QR_SIZE) / 2;
const QR_Y = QR_FRAME_TOP + QR_MARGIN_TOP;

// Text baselines centred vertically on the bracket lines. The 10 / 7
// offsets are ~35% of the font sizes used (vehicle = mono 28, ext
// label = heading 20).
const VEHICLE_BASELINE_Y = QR_FRAME_TOP + 10;              // sits ON top bracket line
const EXT_LABEL_BASELINE_Y = QR_FRAME_TOP + QR_FRAME_H + 7; // "EXTENSION NO." on bottom bracket line

// Block below the QR frame, in order:
//   1. Big red mono extension digits (own dedicated row, clean space)
//   2. Large "BE NAYAK" wordmark
//   3. Small "qr4emergency.com" line
// The digits used to sit on the bottom bracket line with a small
// caption trying to label them; that caption overlapped the QR
// bottom modules and read as noise. Giving the digits their own row
// under the frame fixes that: the bracket line carries the human
// label ("EXTENSION NO.") and the actual digits sit below in a
// clean white strip where nothing can obscure them.
const AFTER_FRAME_GAP = 14;  // gap between bottom bracket and digits row
const DIGITS_SIZE = 34;
const DIGITS_BASELINE_Y = QR_FRAME_TOP + QR_FRAME_H + AFTER_FRAME_GAP + DIGITS_SIZE * 0.78;
const DIGITS_TO_BENAYAK_GAP = 20;
const BENAYAK_SIZE = 46;
const BENAYAK_BASELINE_Y = DIGITS_BASELINE_Y + DIGITS_TO_BENAYAK_GAP + BENAYAK_SIZE * 0.78;
const WEBSITE_SIZE = 14;
const WEBSITE_GAP = 10;
const WEBSITE_BASELINE_Y = BENAYAK_BASELINE_Y + WEBSITE_GAP + WEBSITE_SIZE;

const FOOTER_TOP = WEBSITE_BASELINE_Y + 10;
const FOOTER_H = 44;
const H = FOOTER_TOP + FOOTER_H; // W:H matches the printed 6.7 × 8.3 cm

// Outer border ring — thin black stroke around the entire sticker.
const BORDER_W = 3;
const CORNER_R = 32;

// Geometry the print-sheet renderer (stickerSheet.js) needs to place the
// QR and digits on top of the shared artwork.
export const STICKER_LAYOUT = {
  width: W, height: H, qrX: QR_X, qrY: QR_Y, qrSize: QR_SIZE,
  borderWidth: BORDER_W, cornerRadius: CORNER_R,
};

/**
 * Build the SVG for one sticker.
 *
 * @param {object} opts
 * @param {string|null} opts.qrPngB64 — base64 of the QR PNG (no data:
 *   prefix); null leaves the QR, digits and border out (shared sheet
 *   artwork; stickerSheet.js draws those as vectors)
 * @param {string} opts.digits — extension number shown in the pill
 * @param {boolean} [opts.showVehicle] — auto-QR case, prints vehicle number
 * @param {string} [opts.vehicleNumber] — used only when showVehicle
 * @returns {string} SVG document
 */
function buildStickerSvg({ qrPngB64, digits, showVehicle, vehicleNumber }) {
  // Bracket arm length — long enough to reach almost to each text label.
  // The white bg rect painted behind each text hides the bracket segment
  // underneath so the line visually "breaks" around the data.
  const ARM = 70;
  const BRACKET_W = 8;

  // Medical cross — flat solid red plus sign. Two overlapping rects
  // (vertical bar + horizontal bar), same red as the header + footer.
  const cross = (cx, cy, size) => {
    const bar = size * 0.32;
    return `
      <rect x="${cx - bar / 2}" y="${cy - size / 2}" width="${bar}" height="${size}" fill="${RED}"/>
      <rect x="${cx - size / 2}" y="${cy - bar / 2}" width="${size}" height="${bar}" fill="${RED}"/>
    `;
  };

  // Side crosses flanking the QR frame. Centered vertically with the QR
  // and anchored close to the sticker edges — matches the PDF where
  // the two red crosses sit in the white margins beside the scanner
  // frame.
  const SIDE_CROSS_SIZE = 56;
  const SIDE_CROSS_EDGE_PAD = 10;
  const sideCrossCy = QR_FRAME_TOP + QR_FRAME_H / 2;
  const leftSideCrossCx = SIDE_CROSS_EDGE_PAD + SIDE_CROSS_SIZE / 2;
  const rightSideCrossCx = W - SIDE_CROSS_EDGE_PAD - SIDE_CROSS_SIZE / 2;

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W * 3}" height="${H * 3}">
  <defs>
    <clipPath id="card">
      <!-- Ends under the middle of the border, so no red shows outside it. -->
      <rect x="${BORDER_W / 2}" y="${BORDER_W / 2}"
            width="${W - BORDER_W}" height="${H - BORDER_W}"
            rx="${CORNER_R - BORDER_W / 2}" ry="${CORNER_R - BORDER_W / 2}"/>
    </clipPath>

    <!-- Gradients — subtle top-to-bottom variation gives the red bands
         a curved-plastic-badge feel instead of looking like a flat fill.
         The header runs light→red→deep, the footer stays a touch darker
         so the eye reads header as elevated, footer as base. -->
    <linearGradient id="headerGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%"   stop-color="#F26066"/>
      <stop offset="45%"  stop-color="#E51E25"/>
      <stop offset="100%" stop-color="#B71218"/>
    </linearGradient>
    <linearGradient id="footerGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%"   stop-color="#E51E25"/>
      <stop offset="100%" stop-color="#A61016"/>
    </linearGradient>
    <linearGradient id="pillGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%"   stop-color="#F04347"/>
      <stop offset="55%"  stop-color="#E51E25"/>
      <stop offset="100%" stop-color="#C11821"/>
    </linearGradient>

    <!-- Soft drop shadow used on lifted elements (crosses, brackets,
         pill). Kept subtle — anything stronger fights the sticker's
         printed-vinyl feel. -->
    <filter id="lift" x="-20%" y="-20%" width="140%" height="140%">
      <feGaussianBlur in="SourceAlpha" stdDeviation="1.4"/>
      <feOffset dx="0" dy="1.2" result="blur"/>
      <feComponentTransfer><feFuncA type="linear" slope="0.35"/></feComponentTransfer>
      <feMerge>
        <feMergeNode/>
        <feMergeNode in="SourceGraphic"/>
      </feMerge>
    </filter>
  </defs>

  <g clip-path="url(#card)">
    <!-- White base -->
    <rect x="0" y="0" width="${W}" height="${H}" fill="${WHITE}"/>

    <!-- ── Red header band ─────────────────────────────────── -->
    <rect x="0" y="0" width="${W}" height="${HEADER_H}" fill="url(#headerGrad)"/>
    <!-- Thin glossy highlight just below the top edge — sells the
         curved-plastic look without needing a full inner-shadow filter. -->
    <rect x="0" y="0" width="${W}" height="3" fill="#FFFFFF" opacity="0.22"/>
    <!-- "QR 4 EMERGENCY" wordmark — sized to fill ~90% of the sticker
         width. Sized down further to fit the compressed 80px header. -->
    ${textPath('QR 4 EMERGENCY', W / 2, 47, {
      font: FONT_HEADING, size: 40, fill: WHITE, anchor: 'middle', letterSpacing: -1.0,
    })}
    ${textPath('SCAN TO CALL OWNER', W / 2, 70, {
      font: FONT_BODY, size: 15, fill: WHITE, anchor: 'middle', letterSpacing: 2.2,
    })}

    <!-- ── QR image ─────────────────────────────────────────── -->
    ${qrPngB64 ? `<image href="data:image/png;base64,${qrPngB64}"
           x="${QR_X}" y="${QR_Y}"
           width="${QR_SIZE}" height="${QR_SIZE}"
           preserveAspectRatio="none"/>` : ''}

    <!-- ── Bold black corner brackets around the QR ─────────── -->
    <!-- Each bracket is drawn as a single stroked path with rounded
         line caps + join, so the outer bend curves and the arm tips
         are semicircular rather than sharp squares. Matches the
         reference art's soft-cornered scanner frame. -->
    ${(() => {
      const t = BRACKET_W / 2;
      const x0 = QR_FRAME_X;
      const y0 = QR_FRAME_TOP;
      const x1 = QR_FRAME_X + QR_FRAME_W;
      const y1 = QR_FRAME_TOP + QR_FRAME_H;
      return `
    <g stroke="${INK}" stroke-width="${BRACKET_W}" stroke-linecap="round" stroke-linejoin="round" fill="none">
      <!-- top-left: horizontal arm tip → bend → vertical arm tip -->
      <path d="M ${x0 + ARM} ${y0 + t} L ${x0 + t} ${y0 + t} L ${x0 + t} ${y0 + ARM}"/>
      <!-- top-right -->
      <path d="M ${x1 - ARM} ${y0 + t} L ${x1 - t} ${y0 + t} L ${x1 - t} ${y0 + ARM}"/>
      <!-- bottom-left -->
      <path d="M ${x0 + ARM} ${y1 - t} L ${x0 + t} ${y1 - t} L ${x0 + t} ${y1 - ARM}"/>
      <!-- bottom-right -->
      <path d="M ${x1 - ARM} ${y1 - t} L ${x1 - t} ${y1 - t} L ${x1 - t} ${y1 - ARM}"/>
    </g>`;
    })()}

    <!-- ── Vehicle number ON the top bracket line ─────────────────
         Baseline lands so the text's vertical midline sits on the top
         bracket edge. The white rect painted first hides the bracket
         segment behind the text so the line visually "breaks" around
         the label — matches the reference art. ─────────────────── -->
    ${(() => {
      if (!showVehicle) return '';
      const label = formatVehicleNumber(vehicleNumber);
      const textW = measureTextWidth(label, {
        font: FONT_MONO, size: 28, letterSpacing: 1.5,
      });
      const padX = 10; // horizontal breathing room in the white gap
      const padY = 4;
      const bgX = W / 2 - textW / 2 - padX;
      const bgY = QR_FRAME_TOP - 14 - padY;
      const bgW = textW + padX * 2;
      const bgH = 28 + padY * 2;
      return `
    <rect x="${bgX}" y="${bgY}" width="${bgW}" height="${bgH}" fill="${WHITE}"/>
    ${textPath(label, W / 2, VEHICLE_BASELINE_Y, {
      font: FONT_MONO, size: 28, fill: RED, anchor: 'middle', letterSpacing: 1.5,
    })}`;
    })()}

    <!-- ── "EXTENSION NO." label ON the bottom bracket line ──────
         Same "text on line" treatment as the vehicle number — black
         Poppins Black 20pt with a white background rect behind it so
         the bracket line visually breaks around the label. Just the
         label; the actual digits live below the frame on their own
         clean row (see next block). ──────────────────────────────── -->
    ${(() => {
      const label = 'EXTENSION NO.';
      const textW = measureTextWidth(label, {
        font: FONT_HEADING, size: 20, letterSpacing: 0.3,
      });
      const padX = 10;
      const padY = 4;
      const bgX = W / 2 - textW / 2 - padX;
      const bgY = QR_FRAME_TOP + QR_FRAME_H - 10 - padY;
      const bgW = textW + padX * 2;
      const bgH = 20 + padY * 2;
      return `
    <rect x="${bgX}" y="${bgY}" width="${bgW}" height="${bgH}" fill="${WHITE}"/>
    ${textPath(label, W / 2, EXT_LABEL_BASELINE_Y, {
      font: FONT_HEADING, size: 20, fill: INK, anchor: 'middle', letterSpacing: 0.3,
    })}`;
    })()}

    <!-- ── Red medical crosses flanking the QR frame ──────────────
         Sit in the white margins outside the scanner box, vertically
         centered with the QR itself. ──────────────────────────────── -->
    ${cross(leftSideCrossCx, sideCrossCy, SIDE_CROSS_SIZE)}
    ${cross(rightSideCrossCx, sideCrossCy, SIDE_CROSS_SIZE)}

    <!-- ── Actual extension digits — own clean row under the frame ─
         Big red mono on plain white. No QR / bracket / caption
         overlap anywhere near it, so bystanders see the IVR extension
         clearly. Matches the "EXTENSION NO." label above it. ─────── -->
    ${qrPngB64 ? digitsSvg(digits) : ''}

    <!-- ── BE NAYAK wordmark — large, centered ──────────────────── -->
    ${textPath('BE NAYAK', W / 2, BENAYAK_BASELINE_Y, {
      font: FONT_HEADING, size: BENAYAK_SIZE, fill: INK, anchor: 'middle', letterSpacing: 2,
    })}

    <!-- ── qr4emergency.com line under BE NAYAK ─────────────────── -->
    ${textPath('qr4emergency.com', W / 2, WEBSITE_BASELINE_Y, {
      font: FONT_BODY, size: WEBSITE_SIZE, fill: INK, anchor: 'middle', letterSpacing: 0.3,
    })}

    <!-- ── Red footer: ACCIDENT | TRACKING | NO PARKING ─────────── -->
    <rect x="0" y="${FOOTER_TOP}" width="${W}" height="${FOOTER_H}" fill="url(#footerGrad)"/>
    <!-- Subtle top-edge shadow so the footer sits below the white body. -->
    <rect x="0" y="${FOOTER_TOP}" width="${W}" height="1.5" fill="#000000" opacity="0.25"/>
    ${footerRow2(FOOTER_TOP + FOOTER_H / 2 + 4)}
  </g>

  <!-- ── Outer black border ring ──────────────────────────────
       Thin black stroke around the whole sticker. Painted OUTSIDE the
       clipPath so the rounded-rectangle stroke isn't cropped by the
       clip. Matches the reference art's printed edge trim. -->
  ${qrPngB64 ? `<rect x="${BORDER_W / 2}" y="${BORDER_W / 2}"
        width="${W - BORDER_W}" height="${H - BORDER_W}"
        rx="${CORNER_R - BORDER_W / 2}" ry="${CORNER_R - BORDER_W / 2}"
        fill="none" stroke="${INK}" stroke-width="${BORDER_W}"/>` : ''}
</svg>`;
}

function digitsSvg(digits) {
  return textPath(String(digits || '—'), W / 2, DIGITS_BASELINE_Y, {
    font: FONT_MONO, size: DIGITS_SIZE, fill: RED, anchor: 'middle', letterSpacing: 2,
  });
}

/** Extension digits as SVG path data, in sticker coordinates. */
export function stickerDigitsPaths(digits) {
  return [...digitsSvg(digits).matchAll(/ d="([^"]+)"/g)].map((m) => m[1]);
}

/**
 * The sticker artwork without QR, digits or border. 4× the base size is ~680 DPI
 * at the 6.7 cm printed width.
 */
export async function renderStickerTemplatePng() {
  if (!(await ensureFontsLoaded())) throw new Error('Sticker fonts failed to load');
  const svg = buildStickerSvg({ qrPngB64: null, digits: '', showVehicle: false });
  return new Resvg(svg, { background: WHITE, fitTo: { mode: 'width', value: W * 4 } })
    .render().asPng();
}

// ── Footer helpers ────────────────────────────────────────────────

// Three feature badges with thin white dividers between them. Badge
// widths are measured, then spread so both ends keep the same distance
// from the sticker edge and both gaps between badges are equal.
function footerRow2(y) {
  const EDGE_PAD = 18; // clears the rounded corners
  const ICON_SIZE = 21;
  const ICON_TEXT_GAP = 6;
  const FONT_SIZE = 17;
  const LETTER_SPACING = 0.4;
  const font = FONT_HEADING;
  const opts = { font, size: FONT_SIZE, letterSpacing: LETTER_SPACING };

  const cols = [
    { icon: iconWarning, label: 'ACCIDENT' },
    { icon: iconPin,     label: 'TRACKING' },
    { icon: iconParking, label: 'NO PARKING' },
  ];

  let out = '';
  const widths = cols.map((c) => ICON_SIZE + ICON_TEXT_GAP + measureTextWidth(c.label, opts));
  const gap = (W - EDGE_PAD * 2 - widths.reduce((a, b) => a + b, 0)) / (cols.length - 1);
  let x = EDGE_PAD;
  const boxes = cols.map((c, i) => {
    const box = { c, iconX: x, textX: x + ICON_SIZE + ICON_TEXT_GAP, leftEdge: x, rightEdge: x + widths[i] };
    x += widths[i] + gap;
    return box;
  });
  for (const b of boxes) {
    out += `
      ${b.c.icon(b.iconX, y - 15, ICON_SIZE, WHITE)}
      ${textPath(b.c.label, b.textX, y + 4, {
        font, size: FONT_SIZE, fill: WHITE, anchor: 'start', letterSpacing: LETTER_SPACING,
      })}
    `;
  }
  // Dividers land at the midpoint of the actual gap between adjacent
  // badge boxes → guaranteed equal breathing room on both sides.
  const divs = [
    (boxes[0].rightEdge + boxes[1].leftEdge) / 2,
    (boxes[1].rightEdge + boxes[2].leftEdge) / 2,
  ];
  for (const dx of divs) {
    out += `<line x1="${dx}" y1="${y - 18}" x2="${dx}" y2="${y + 12}"
                   stroke="${WHITE}" stroke-opacity="0.55" stroke-width="1"/>`;
  }
  return out;
}

// ── Inline icons (Material-style, drawn as SVG primitives) ────────
// All take (x, y, size, color) and render inside a size×size box.

function iconWarning(x, y, s, c) {
  // Filled red-orange triangle with a yellow interior "!".
  const midX = x + s / 2;
  const top = y + 1;
  const bot = y + s - 1;
  const left = x + 1;
  const right = x + s - 1;
  return `
    <g>
      <path d="M${midX} ${top} L${right} ${bot} L${left} ${bot} Z"
            fill="#F4B400" stroke="${c}" stroke-width="1"/>
      <rect x="${midX - 0.7}" y="${top + s * 0.28}" width="1.4" height="${s * 0.32}" fill="${c}"/>
      <rect x="${midX - 0.7}" y="${top + s * 0.68}" width="1.4" height="1.4" fill="${c}"/>
    </g>
  `;
}

function iconPin(x, y, s, c) {
  // Location pin: teardrop-ish shape.
  const cx = x + s / 2;
  const top = y + 1;
  const bot = y + s - 0.5;
  const r = s * 0.32;
  return `
    <g fill="${c}" stroke="${c}" stroke-width="0.8" stroke-linejoin="round">
      <path d="M${cx} ${top}
               C ${cx + r * 1.6} ${top} ${cx + r * 1.6} ${top + r * 2.1} ${cx} ${bot}
               C ${cx - r * 1.6} ${top + r * 2.1} ${cx - r * 1.6} ${top} ${cx} ${top} Z"/>
      <circle cx="${cx}" cy="${top + r * 0.9}" r="${r * 0.4}" fill="${RED}"/>
    </g>
  `;
}

function iconParking(x, y, s, c) {
  // Circle with the letter "P" inside — matches the "no parking" hint
  // in the reference without the diagonal slash (which would clash with
  // the actual value of the badge).
  const r = s / 2 - 0.6;
  const cx = x + s / 2;
  const cy = y + s / 2;
  return `
    <g>
      <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${c}" stroke-width="1.4"/>
      ${textPath('P', cx, cy + r * 0.7, {
        font: FONT_HEADING, size: s * 0.75, fill: c, anchor: 'middle',
      })}
    </g>
  `;
}

// XML escape for text nodes.
function escapeXml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Rasterise one printable sticker to a PNG buffer.
 *
 * @param {object} opts
 * @param {string} opts.alertUrl — URL encoded into the QR
 * @param {string|number} opts.digits — extension number shown in the pill
 * @param {boolean} [opts.isManual=true] — kept for backwards compat only;
 *   layout no longer switches on it. Vehicle number is shown whenever
 *   supplied and skipped when empty (which is the mint-time state for
 *   pre-activation manual stickers).
 * @param {string} [opts.vehicleNumber] — Indian vehicle plate, any format
 * @returns {Promise<Buffer>} PNG bytes
 */
export async function renderStickerPng({
  alertUrl,
  digits,
  isManual = true, // eslint-disable-line no-unused-vars
  vehicleNumber = '',
}) {
  // Wait for the background font load to finish before rendering.
  // First sticker render pays the ~5-15s cost once; subsequent renders
  // (and any renders after boot has been running for a few seconds)
  // hit the resolved promise immediately.
  await ensureFontsLoaded();

  // Error correction Q → ~25% redundancy, so a scratched sticker still
  // scans. QR has no logo overlay here, so we could get away with M,
  // but the sticker gets stuck on windshields — dust and abrasion
  // justify the extra safety.
  const qrBuffer = await QRCode.toBuffer(alertUrl, {
    type: 'png',
    width: 560,
    margin: 0,
    errorCorrectionLevel: 'Q',
    color: { dark: INK, light: WHITE },
  });

  const showVehicle = Boolean(vehicleNumber && vehicleNumber.trim().length > 0);

  const svg = buildStickerSvg({
    qrPngB64: qrBuffer.toString('base64'),
    digits: String(digits ?? ''),
    showVehicle,
    vehicleNumber,
  });

  // resvg only sees geometry now — every text node was already
  // converted to <path> via opentype.js in buildStickerSvg(). No font
  // config needed; resvg's font engine isn't involved. This is what
  // makes the sticker render identically on Windows, glibc, and musl.
  const resvg = new Resvg(svg, { background: WHITE });
  return resvg.render().asPng();
}

// Self-test — pre-renders the letter "A" via opentype.js (same path
// text takes on real stickers) and rasterises it. Confirms both the
// font parsed AND resvg can paint the resulting geometry. Runs AFTER
// fonts finish loading in the background, so it doesn't block boot.
// Logs LOUDLY so Railway logs still show whether stickers will render.
_fontsPromise.then((ok) => {
  if (!ok) return; // font load already logged its failure
  try {
    const probePath = textPath('A', 0, 16, {
      font: FONT_HEADING, size: 16, fill: '#000000', anchor: 'start',
    });
    const probeSvg = `<?xml version="1.0"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 20" width="40" height="20">
  <rect width="40" height="20" fill="#ffffff"/>
  ${probePath}
</svg>`;
    const probe = new Resvg(probeSvg, { background: WHITE }).render().asPng();
    // A blank 40×20 white PNG is ~150 bytes; an 'A' glyph pushes it
    // well past 300. Not a bulletproof check but catches "no font
    // loaded at all" without needing pixel-level inspection.
    const hasText = probe.length > 300;
    if (hasText) {
      console.log(`[sticker] font self-test PASSED — probe png=${probe.length}B (opentype path rendered)`);
    } else {
      console.error(
        `[sticker] FONT SELF-TEST FAILED — probe png=${probe.length}B ` +
          `is suspiciously small, text likely won't render on stickers. ` +
          `Check @fontsource/* is installed and this resvg-js binary ` +
          `supports the font format we're passing.`
      );
    }
  } catch (probeErr) {
    console.error('[sticker] font self-test threw:', probeErr.message);
  }
});
