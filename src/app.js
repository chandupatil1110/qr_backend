import express from 'express';
// Must stay near the top: routes async errors to the error handler
// instead of crashing the process (Express 4).
import './utils/asyncErrors.js';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import authRoutes from './routes/auth.routes.js';
import profileRoutes from './routes/profile.routes.js';
import qrRoutes from './routes/qr.routes.js';
import paymentRoutes from './routes/payment.routes.js';
import alertRoutes from './routes/alert.routes.js';
import appRoutes from './routes/app.routes.js';
import notificationRoutes from './routes/notification.routes.js';
import exotelRoutes from './routes/exotel.routes.js';
import exotelCallbackRoutes from './routes/exotelCallback.routes.js';
import razorpayWebhookRoutes from './routes/razorpayWebhook.routes.js';
import adminRoutes from './routes/admin.routes.js';
import legalRoutes from './routes/legal.routes.js';
import { requireExotelKey, redactKeyParam } from './middleware/exotelAuth.js';

const app = express();



// Trust Render's proxy so req.ip is the real client, not the LB. Required
// for express-rate-limit to key on the actual caller.
app.set('trust proxy', 1);

// Security headers. `contentSecurityPolicy: false` keeps the inline
// scripts inside alert-page.html and admin.html working — we render
// those pages ourselves so a bespoke CSP is safe to skip for now.
app.use(helmet({ contentSecurityPolicy: false }));

// CORS — permissive. Safe because auth is JWT in the Authorization
// header (not cookies), so classic CSRF doesn't apply. Callers:
//   • Flutter mobile app (no Origin header — always allowed anyway)
//   • Flutter Web at any localhost port during dev
//   • Bystander-facing alert page served from OUR own backend
//   • Admin panel also on this backend
//   • Any future web checkout / partner page
// Restricting the origin allow-list broke Flutter Web dev on
// http://localhost:<random> and some Android WebView Origin headers,
// so we're intentionally back to open CORS.
app.use(cors());

// Razorpay's webhook body must be HMAC-verified against the EXACT bytes
// Razorpay signed. If express.json() runs first it consumes the stream
// and populates req.body as a parsed object, so signature verification
// gets an empty rawBody, the response hangs, and Razorpay retries. Mount
// a path-scoped express.raw() BEFORE the global JSON parser so
// req.body is a Buffer containing the exact signed bytes.
app.use('/api/razorpay/webhook', express.raw({ type: '*/*', limit: '1mb' }));

// 1 MB (default is 100 KB): the admin "Download ZIP" posts back every
// minted sticker, and a full 500-sticker batch is ~135 KB of JSON.
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true }));

// ─── Rate limiting ──────────────────────────────────────────────────────
// Two tiers:
//   • Sensitive (auth + alert): 30/min/IP — enough for a human, tight
//     enough that OTP/scan enumeration is impractical.
//   • Global: 300/min/IP — safety net for everything else.
// The middleware runs before route handlers, so any request past the
// limit fails fast with 429.
const authAlertLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many requests — please try again in a minute' },
});
const globalLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 300,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many requests — please try again in a minute' },
});
app.use(globalLimiter);

// ─── Request / response tracer ──────────────────────────────────────────
// Prints one line per incoming request (method + path + optional body
// preview) and one per response (status + duration). Search Render logs
// with `[req]` or `[res]` to filter. Bodies are truncated to 500 chars
// and sensitive fields (otp, password, token, signatures) are redacted.
function redact(obj) {
  if (obj == null || typeof obj !== 'object') return obj;
  const clone = Array.isArray(obj) ? [...obj] : { ...obj };
  const SENSITIVE = new Set([
    'otp', 'password', 'token', 'jwt', 'authorization',
    'razorpay_signature', 'razorpay_payment_id', 'razorpay_order_id',
  ]);
  for (const k of Object.keys(clone)) {
    if (SENSITIVE.has(k.toLowerCase())) {
      clone[k] = '[REDACTED]';
    } else if (clone[k] && typeof clone[k] === 'object') {
      clone[k] = redact(clone[k]);
    }
  }
  return clone;
}

app.use((req, res, next) => {
  const start = Date.now();
  const { method } = req;
  const originalUrl = redactKeyParam(req.originalUrl);
  const hasBody = ['POST', 'PUT', 'PATCH'].includes(method);
  let bodyPreview = '';
  if (hasBody && req.body) {
    try {
      // Buffer bodies (e.g. the Razorpay webhook where we use express.raw)
      // JSON-serialise to `{"0":123,"1":34,...}` which is unreadable.
      // Decode as UTF-8 for logging instead — the payload is JSON.
      if (Buffer.isBuffer(req.body)) {
        bodyPreview = ' body=' + req.body.toString('utf8').slice(0, 500);
      } else if (Object.keys(req.body).length) {
        bodyPreview = ' body=' + JSON.stringify(redact(req.body)).slice(0, 500);
      }
    } catch { /* ignore */ }
  }
  console.log(`[req] ${method} ${originalUrl}${bodyPreview}`);
  res.on('finish', () => {
    const ms = Date.now() - start;
    console.log(`[res] ${method} ${originalUrl} → ${res.statusCode} (${ms}ms)`);
  });
  next();
});

// Legacy Railway hostname → custom domain redirect. Physical QR stickers
// printed before the custom-domain migration have `qrbackend-production-
// f691.up.railway.app` baked into the QR image forever. This middleware
// 301s browser-based hits on the old host to the same path on
// api.qr4emergency.com so users end up on the canonical URL (which their
// browser then caches thanks to the 301).
//
// SCOPED to browser-visible paths only:
//   /alert/*  — QR scan alert page (the main use case for this redirect)
//   /renew    — expiry-countdown "renew via web link" page
//   /call/*   — receiver-link page shared over SMS
//
// Programmatic endpoints (Exotel Passthru, Exotel call-completion, Razorpay
// webhook, mobile app API traffic, admin API) are DELIBERATELY NOT
// redirected. Exotel's Passthru applet does not follow HTTP redirects, so
// a 301 on /exotel/lookup would silently break every call bridge. Older
// mobile app builds may still hit the old host programmatically — Dart's
// http package follows redirects by default, but Razorpay/Exotel do not,
// so it's simplest to leave all API/callback paths untouched.
//
// This does NOT help users whose DNS resolver can't reach the old host
// at all — those users never reach this server. Only fix for them is a
// replacement sticker or a client-side DNS workaround.
const LEGACY_HOST = 'qrbackend-production-f691.up.railway.app';
const CANONICAL_HOST = 'api.qr4emergency.com';
const REDIRECT_PREFIXES = [
  '/alert/', '/renew', '/call/', '/delete-account',
  '/privacy-policy', '/terms', '/refund-policy', '/shipping-policy',
];
app.use((req, res, next) => {
  const host = String(req.headers.host || '').toLowerCase();
  if (host !== LEGACY_HOST) return next();
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const path = req.originalUrl;
  const isBrowserPath = REDIRECT_PREFIXES.some((p) => path === p || path.startsWith(p));
  if (!isBrowserPath) return next();
  return res.redirect(301, `https://${CANONICAL_HOST}${path}`);
});

app.get('/health', (req, res) => res.json({ ok: true }));

app.use('/auth', authAlertLimiter, authRoutes);
app.use('/profile', profileRoutes);
app.use('/qr', qrRoutes);
app.use('/payments', paymentRoutes);
app.use('/api/app', appRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/exotel', requireExotelKey, exotelRoutes);
app.use('/api/exotel', requireExotelKey, exotelCallbackRoutes);
// Razorpay webhook — mounted OUTSIDE any auth middleware because
// Razorpay hits it directly with HMAC-signed payloads. The route
// verifies the signature itself.
app.use('/api/razorpay', razorpayWebhookRoutes);
app.use('/api/admin', adminRoutes);

// Legal/policy pages served at top level (no /api prefix) so the URLs
// stay clean for Play Store, Razorpay compliance, and user-facing
// footer links. Content mirrors mobile/lib/core/legal_content.dart.
app.use(legalRoutes);


import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Alert web + APIs — GET page, POST verify, POST call */
app.use('/alert', authAlertLimiter, alertRoutes);

// Admin single-page UI — the /api/admin/* routes are the actual backend.
app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, 'public/admin.html'));
});

// Play Store policy (2024+) requires a publicly-accessible URL where a
// user can request account and data deletion. Google's automated crawler
// checks this URL is reachable; a 404 or auth-gated page will block the
// store listing. The page is fully static; the accompanying POST endpoint
// records submissions for the support team to action manually within the
// 30-day SLA promised on the page.
app.get('/delete-account', (req, res) => {
  res.sendFile(path.join(__dirname, 'public/delete-account.html'));
});

app.post('/delete-account/request', express.json(), async (req, res) => {
  const mobile = String(req.body?.mobile || '').replace(/\D/g, '').slice(-10);
  const email = String(req.body?.email || '').trim().slice(0, 200);
  const reason = String(req.body?.reason || '').trim().slice(0, 1000);
  if (!/^\d{10}$/.test(mobile)) {
    return res.status(400).json({ error: 'Enter a valid 10-digit mobile number' });
  }
  try {
    // Log to console at minimum so a request never gets silently lost
    // even if the DB write fails (e.g., missing table on a fresh deploy).
    console.log('[delete-account] request', { mobile, email, reason });
    // Best-effort DB persist — swallow errors so a missing table on a
    // brand-new deploy doesn't 500 to the user. The console log above
    // is the durable record.
    try {
      // eslint-disable-next-line import/no-unresolved
      const { pool } = await import('./db/pool.js');
      await pool.query(`
        CREATE TABLE IF NOT EXISTS deletion_requests (
          id         SERIAL PRIMARY KEY,
          mobile     VARCHAR(20) NOT NULL,
          email      VARCHAR(200),
          reason     TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          processed  BOOLEAN NOT NULL DEFAULT FALSE
        );
      `);
      await pool.query(
        `INSERT INTO deletion_requests (mobile, email, reason) VALUES ($1, $2, $3)`,
        [mobile, email || null, reason || null]
      );
    } catch (dbErr) {
      console.warn('[delete-account] DB persist failed (logged only):', dbErr.message);
    }
    return res.json({ ok: true });
  } catch (err) {
    console.error('[delete-account] request failed:', err);
    return res.status(500).json({ error: 'Could not submit request' });
  }
});

// Browser fallback for the expiry-countdown SMS "Renew via {web_link}" link.
// Owner enters mobile → OTP → picks a QR → Razorpay checkout → renewal.
app.get('/renew', (req, res) => {
  res.sendFile(path.join(__dirname, 'public/renew.html'));
});

app.get('/call/:callId', (req, res) => {
  res.sendFile(path.join(__dirname, 'public/receiver-link.html'));
});

app.use((err, req, res, next) => {
  console.error(`[error] ${req.method} ${redactKeyParam(req.originalUrl)}`, err);
  if (res.headersSent) return next(err);
  // Malformed JSON bodies etc. carry a 4xx status from body-parser.
  const status = err.status || err.statusCode;
  if (status >= 400 && status < 500) {
    return res.status(status).json({ error: 'Bad request' });
  }
  res.status(500).json({ error: 'Internal server error' });
});

export default app;
