import { Router } from 'express';
import { body, validationResult } from 'express-validator';
import { randomBytes, randomUUID } from 'crypto';
import JSZip from 'jszip';
import { pool } from '../db/pool.js';
import { config } from '../config/index.js';
import { requireAdmin } from '../middleware/adminAuth.js';
import { renderStickerPng } from '../utils/sticker.js';
import { renderStickerSheetsPdf } from '../utils/stickerSheet.js';
import {
  removeObject,
  storageConfigured,
  createSignedUploadUrl,
  objectExists,
  publicUrlFor,
  ensureBucket,
} from '../services/storage.service.js';

const router = Router();

// Auto-generate an 8-character A-Z0-9 referral code. Distinct from anything
// users type by hand, easy to read off a printed sticker.
function generateReferralCode() {
  return randomBytes(4).toString('hex').toUpperCase();
}

// ─── GET /api/admin/stats ───────────────────────────────────────────────
// Overview counters for the admin dashboard.
router.get('/stats', requireAdmin, async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT
         COUNT(*)::int AS total,
         COUNT(*) FILTER (WHERE is_active = true AND used = false)::int AS awaiting,
         COUNT(*) FILTER (WHERE used = true)::int AS used,
         COUNT(*) FILTER (WHERE is_active = false AND used = false)::int AS deactivated
       FROM manual_qr`
    );
    return res.json(r.rows[0]);
  } catch (err) {
    console.error('[admin/stats] error:', err);
    return res.status(500).json({ error: err.message });
  }
});

// ─── POST /api/admin/manual-qr/mint ─────────────────────────────────────
// Mint a batch of new manual_qr rows. Each gets a fresh UUID, a digits
// value allocated from qrdata_digits_manual_seq, and either an auto-
// generated referral code or one from the caller-supplied array.
//
// Body: { count: 1..500, prefix?: "BATCH-", customCodes?: string[] }
//   customCodes.length MUST equal count when provided; overrides autogen.
router.post(
  '/manual-qr/mint',
  requireAdmin,
  body('count').isInt({ min: 1, max: 500 }),
  body('prefix').optional({ nullable: true }).isString().trim().isLength({ max: 20 }),
  body('customCodes').optional({ nullable: true }).isArray(),
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

    const count = req.body.count;
    const prefix = (req.body.prefix || '').trim();
    const customCodes = req.body.customCodes;

    if (customCodes && customCodes.length !== count) {
      return res.status(400).json({
        error: `customCodes length (${customCodes.length}) must equal count (${count})`,
      });
    }
    if (customCodes) {
      // Referral codes may be reused across batches AND within a single
      // batch — the DB has no UNIQUE constraint on referral_code and the
      // activation flow keys by (unique_id, referral_code) where
      // unique_id (UUID) is per-sticker. So a whole shipment can share
      // one code as a "campaign token" if the admin wants.
      for (const c of customCodes) {
        if (!c || typeof c !== 'string') {
          return res.status(400).json({ error: 'customCodes must be non-empty strings' });
        }
      }
    }

    // Before doing anything, defensively resync the digits sequence to
    // MAX(digits) in the table. Migration 022 does this once, but a
    // subsequent DB restore or manual data load could put us out of
    // sync again — cheaper to fix on every mint than to fail one.
    // No-op when sequence is already ahead.
    //
    // `digits::text` is required because the column type has drifted
    // between VARCHAR and INTEGER across environments — without the
    // explicit cast the regex `~` errors out on INTEGER columns with
    // `operator does not exist: integer ~ unknown`, and the whole
    // resync gets silently swallowed by the catch. See migration 023
    // for the historical write-up.
    try {
      // The sequence's MINVALUE is 10001 (see scripts/reset_fresh.sql), so
      // setval can't go below it. With no stickers yet, set it to 10001
      // with is_called=false so the first nextval returns 10001; otherwise
      // set it to the highest digits in use so nextval returns max+1.
      // Never moves the sequence backwards.
      await pool.query(`
        WITH m AS (
          SELECT GREATEST(
                   (SELECT COALESCE(MAX(CAST(digits::text AS INT)), 0)
                      FROM manual_qr WHERE digits::text ~ '^[0-9]+$'),
                   (SELECT COALESCE(MAX(CAST(digits::text AS INT)), 0)
                      FROM qrdata
                     WHERE is_manual = true AND digits::text ~ '^[0-9]+$')
                 ) AS used,
                 (SELECT last_value FROM qrdata_digits_manual_seq) AS last,
                 (SELECT is_called FROM qrdata_digits_manual_seq) AS called
        )
        SELECT CASE
                 WHEN used < 10001 THEN NULL
                 WHEN called AND last >= used THEN NULL
                 ELSE setval('qrdata_digits_manual_seq', used, true)
               END
          FROM m
      `);
    } catch (e) {
      console.warn('[admin/mint] pre-mint sequence resync skipped:', e.message);
    }

    const uniqueIds = [];
    const referralCodes = [];
    for (let i = 0; i < count; i++) {
      uniqueIds.push(randomUUID());
      referralCodes.push(
        customCodes ? String(customCodes[i]).trim() : `${prefix}${generateReferralCode()}`
      );
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // One INSERT for the whole batch. Doing two queries per sticker
      // took ~2.5 minutes for 500 over the Supabase pooler.
      // LPAD so a short sequence value (e.g. '12', '345') lands on the
      // sticker as a 5-digit code ('00012', '00345'). See the same pad
      // applied in qr.service.js for the paid-QR path.
      const insertRes = await client.query(
        `INSERT INTO manual_qr (qr_unique_id, referral_code, digits, is_active)
         SELECT t.uid::uuid, t.code,
                LPAD(nextval('qrdata_digits_manual_seq')::text, 5, '0'), true
           FROM unnest($1::text[], $2::text[]) WITH ORDINALITY AS t(uid, code, n)
          ORDER BY t.n
         RETURNING id, qr_unique_id, referral_code, digits, is_active, created_at`,
        [uniqueIds, referralCodes]
      );
      await client.query('COMMIT');
      const created = insertRes.rows.sort((a, b) => Number(a.digits) - Number(b.digits));

      const publicUrl = String(config.publicAppUrl || '').replace(/\/$/, '');
      const withUrls = created.map((row) => ({
        ...row,
        alert_url: `${publicUrl}/alert/${row.qr_unique_id}?digits=${row.digits}`,
      }));

      console.log(`[admin/mint] created ${count} manual_qr rows (prefix="${prefix}")`);
      return res.json({ ok: true, count, items: withUrls });
    } catch (err) {
      await client.query('ROLLBACK');
      // Log the specific constraint so future issues aren't a mystery.
      console.error(
        '[admin/mint] error:',
        err.code, err.constraint || '(no constraint)', err.detail || '', err.message
      );
      if (err.code === '23505') {
        const c = err.constraint || '';
        if (c === 'manual_qr_digits_unique') {
          return res.status(409).json({
            error: 'Digits sequence out of sync with existing data. The next mint will auto-resync — please retry.',
          });
        }
        if (c === 'manual_qr_qr_unique_id_key' || c.includes('unique_id')) {
          return res.status(409).json({
            error: 'Rare UUID collision — retry the mint (a new UUID will be generated).',
          });
        }
        return res.status(409).json({
          error: `Uniqueness violation on ${c || 'unknown constraint'}. Please retry.`,
        });
      }
      return res.status(500).json({ error: err.message });
    } finally {
      client.release();
    }
  }
);

// ─── POST /api/admin/manual-qr/zip ──────────────────────────────────────
// Bundle a list of just-minted (or looked-up) manual QRs into a
// downloadable ZIP: a print-ready PDF (11.5 × 17.5 in sheets, 20 stickers
// each), one PNG per row (encoding alert_url), plus a manifest.csv. Client posts the items straight back after a successful
// /mint call — no server-side batch state, no DB re-lookup.
//
// Body: { items: [{ alert_url: string, digits: string|number,
//                   referral_code: string }, ...] }
//   Rejected if items missing / empty / >500 (matches mint cap).
router.post(
  '/manual-qr/zip',
  requireAdmin,
  body('items').isArray({ min: 1, max: 500 }),
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

    const items = req.body.items;

    // Only alphanumerics, dash, underscore in filenames — everything
    // else (spaces, slashes, non-ASCII) gets collapsed to underscore so
    // Windows/macOS/Linux extraction is universally safe.
    const sanitize = (s) =>
      String(s || '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 60) || 'code';

    try {
      const zip = new JSZip();
      const csvLines = ['digits,referral_code,unique_id,alert_url'];

      for (const it of items) {
        if (!it || typeof it.alert_url !== 'string' || !it.alert_url) {
          return res.status(400).json({ error: 'Each item needs alert_url' });
        }
        // Full sticker template (red header, medical crosses, extension
        // pill, black footer) matching the mobile app's QrDetailCard —
        // isManual=true skips the vehicle number line since these are
        // pre-print stickers.
        const png = await renderStickerPng({
          alertUrl: it.alert_url,
          digits: it.digits,
          isManual: true,
        });
        const filename = `${sanitize(it.digits)}_${sanitize(it.referral_code)}.png`;
        zip.file(filename, png);
        csvLines.push(
          [it.digits, it.referral_code, it.qr_unique_id || '', it.alert_url].join(',')
        );
      }

      // Same order as manifest.csv: left to right, top to bottom.
      zip.file('print-sheets-11.5x17.5.pdf', await renderStickerSheetsPdf(items));

      // Manifest so the printer has both the visual QRs and the raw
      // metadata mapping.
      zip.file('manifest.csv', csvLines.join('\n'));

      const buf = await zip.generateAsync({ type: 'nodebuffer' });
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="manual-qrs-${Date.now()}.zip"`
      );
      res.setHeader('Content-Length', buf.length);
      return res.send(buf);
    } catch (err) {
      console.error('[admin/zip] error:', err);
      return res.status(500).json({ error: err.message });
    }
  }
);

// ─── GET /api/admin/manual-qr ───────────────────────────────────────────
// Paginated list of all manual_qr rows. LEFT JOIN qrdata + users so we
// can show who activated each one (if any).
//   Query params:
//     ?active=true|false   filter by is_active
//     ?search=CODE|10071   substring match on referral_code OR digits
//     ?limit=50 &offset=0
router.get('/manual-qr', requireAdmin, async (req, res) => {
  try {
    // Filter param: `?filter=awaiting | used | deactivated | all`
    //   awaiting    = is_active AND NOT used  (sticker in the wild, unredeemed)
    //   used        = used = true             (customer activated)
    //   deactivated = is_active = false AND NOT used  (admin recall / lost sticker)
    //   all / empty = no filter
    const filter = String(req.query.filter || req.query.active || '').trim();
    const search = String(req.query.search || '').trim();
    const limit = Math.min(parseInt(req.query.limit) || 50, 500);
    const offset = parseInt(req.query.offset) || 0;

    const clauses = [];
    const params = [];
    if (filter === 'awaiting' || filter === 'true') {
      clauses.push(`mq.is_active = true AND mq.used = false`);
    } else if (filter === 'used') {
      clauses.push(`mq.used = true`);
    } else if (filter === 'deactivated' || filter === 'false') {
      clauses.push(`mq.is_active = false AND mq.used = false`);
    }
    if (search) {
      params.push(`%${search}%`);
      clauses.push(
        `(mq.referral_code ILIKE $${params.length} OR mq.digits ILIKE $${params.length})`
      );
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';

    const countRes = await pool.query(
      `SELECT COUNT(*)::int AS total FROM manual_qr mq ${where}`,
      params
    );
    const total = countRes.rows[0].total;

    params.push(limit, offset);
    const rows = await pool.query(
      `SELECT mq.id, mq.qr_unique_id, mq.referral_code, mq.digits,
              mq.is_active, mq.used, mq.created_at,
              q.vehicle_number, q.name AS owner_name,
              u.mobile AS activated_by_mobile
         FROM manual_qr mq
         LEFT JOIN qrdata q ON q.unique_id = mq.qr_unique_id
         LEFT JOIN users u ON u.id = q.user_id
         ${where}
         ORDER BY mq.created_at DESC
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    const publicUrl = String(config.publicAppUrl || '').replace(/\/$/, '');
    const items = rows.rows.map((row) => ({
      ...row,
      alert_url: `${publicUrl}/alert/${row.qr_unique_id}?digits=${row.digits}`,
    }));

    return res.json({ items, total, limit, offset });
  } catch (err) {
    console.error('[admin/list] error:', err);
    return res.status(500).json({ error: err.message });
  }
});

// ─── POST /api/admin/manual-qr/:id/deactivate ───────────────────────────
// Soft-invalidate a specific manual_qr. Used when a sticker is lost /
// unshipped so the referral code can never be redeemed.
router.post('/manual-qr/:id/deactivate', requireAdmin, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'Invalid id' });
  try {
    const r = await pool.query(
      `UPDATE manual_qr SET is_active = false WHERE id = $1 RETURNING id`,
      [id]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Not found' });
    console.log(`[admin/deactivate] id=${id}`);
    return res.json({ ok: true });
  } catch (err) {
    console.error('[admin/deactivate] error:', err);
    return res.status(500).json({ error: err.message });
  }
});

// ─── GET /api/admin/manual-qr/export.csv ────────────────────────────────
// CSV dump for handoff to the sticker printer.
router.get('/manual-qr/export.csv', requireAdmin, async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT qr_unique_id, referral_code, digits, is_active, created_at
         FROM manual_qr
        ORDER BY created_at DESC`
    );
    const publicUrl = String(config.publicAppUrl || '').replace(/\/$/, '');
    const esc = (v) => {
      if (v == null) return '';
      const s = String(v);
      if (/[",\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
      return s;
    };
    const lines = ['unique_id,referral_code,digits,is_active,created_at,alert_url'];
    for (const row of r.rows) {
      const alertUrl = `${publicUrl}/alert/${row.qr_unique_id}?digits=${row.digits}`;
      lines.push(
        [
          esc(row.qr_unique_id),
          esc(row.referral_code),
          esc(row.digits),
          esc(row.is_active),
          esc(row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at),
          esc(alertUrl),
        ].join(',')
      );
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="manual-qrs-${Date.now()}.csv"`);
    return res.send(lines.join('\n'));
  } catch (err) {
    console.error('[admin/export] error:', err);
    return res.status(500).json({ error: err.message });
  }
});

// ─── GET /api/admin/payments/orphaned ───────────────────────────────────
// Payments stuck in 'created' status past a grace window (default 10m).
// Two causes:
//   a) User closed the Razorpay modal — no charge, safe to delete after
//      a longer grace (say 24h)
//   b) Razorpay charged but our /qr/create or /renew/verify failed before
//      markPaymentVerified — customer paid, no QR, refund required
// Admin ops should query this daily and cross-reference against the
// Razorpay dashboard to figure out which case each row is.
router.get('/payments/orphaned', requireAdmin, async (req, res) => {
  try {
    const olderThanMinutes = Math.max(
      1,
      parseInt(req.query.older_than_minutes, 10) || 10
    );
    const limit = Math.min(parseInt(req.query.limit, 10) || 200, 500);
    const { listOrphanedPayments } = await import('../services/payment.service.js');
    const items = await listOrphanedPayments({ olderThanMinutes, limit });
    return res.json({ items, older_than_minutes: olderThanMinutes, limit });
  } catch (err) {
    console.error('[admin/payments/orphaned] error:', err);
    return res.status(500).json({ error: err.message });
  }
});

// ─── GET /api/admin/payments ────────────────────────────────────────────
// Recent Razorpay orders + verifications for reconciliation against the
// Razorpay dashboard. Joins in vehicle_number + user_mobile so admin
// can eyeball who paid for what without a second query.
//   Query params:
//     ?status=created|verified|failed   filter by status
//     ?limit=100 &offset=0
router.get('/payments', requireAdmin, async (req, res) => {
  try {
    const status = String(req.query.status || '').trim();
    const limit = Math.min(parseInt(req.query.limit) || 100, 500);
    const offset = parseInt(req.query.offset) || 0;

    const clauses = [];
    const params = [];
    if (['created', 'verified', 'failed'].includes(status)) {
      params.push(status);
      clauses.push(`p.status = $${params.length}`);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';

    const countRes = await pool.query(
      `SELECT COUNT(*)::int AS total FROM payments p ${where}`,
      params
    );
    const total = countRes.rows[0].total;

    params.push(limit, offset);
    const rows = await pool.query(
      `SELECT p.id, p.user_id, p.qr_id, p.purpose,
              p.razorpay_order_id, p.razorpay_payment_id,
              p.amount_paise, p.intended_amount_paise, p.currency,
              p.status, p.error_message, p.created_at, p.verified_at,
              q.vehicle_number,
              u.mobile AS user_mobile
         FROM payments p
         LEFT JOIN qrdata q ON q.id = p.qr_id
         LEFT JOIN users u  ON u.id = p.user_id
         ${where}
         ORDER BY p.created_at DESC
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    return res.json({ items: rows.rows, total, limit, offset });
  } catch (err) {
    console.error('[admin/payments] error:', err);
    return res.status(500).json({ error: err.message });
  }
});

// ─── Promo video / home-page ad ─────────────────────────────────────────
// One active promo at a time (schema-enforced by promo_video.id CHECK).
// GET returns current state. POST accepts a multipart video upload +
// optional title/subtitle. DELETE clears the row and (best-effort) the
// underlying Supabase object.

router.get('/promo-video', requireAdmin, async (_req, res) => {
  try {
    const r = await pool.query(
      `SELECT url, title, subtitle, storage_path, updated_at
         FROM promo_video WHERE id = 1`
    );
    const row = r.rows[0] || {};

    // Verify the bucket up-front so the admin sees "bucket missing / creds
    // wrong" in the panel banner instead of finding out mid-upload. Only
    // runs when creds look plausible — otherwise we'd wait on a doomed
    // request every time the panel loads.
    let bucketOk = null;
    let bucketError = null;
    if (storageConfigured()) {
      const check = await ensureBucket();
      bucketOk = check.ok;
      bucketError = check.ok ? null : check.error;
    }

    return res.json({
      url: row.url || null,
      title: row.title || '',
      subtitle: row.subtitle || '',
      storage_path: row.storage_path || null,
      updated_at: row.updated_at || null,
      storage_configured: storageConfigured(),
      bucket: config.supabase.bucket,
      bucket_ok: bucketOk,
      bucket_error: bucketError,
    });
  } catch (err) {
    console.error('[admin/promo-video/get] error:', err);
    return res.status(500).json({ error: err.message });
  }
});

// Step 1: get a short-lived signed URL the browser can PUT the video
// directly to Supabase Storage. Backend never sees the file bytes — this
// dodges the 200MB-through-Railway-edge timeout and the container OOM
// risk from buffering in RAM.
router.post(
  '/promo-video/sign-upload',
  requireAdmin,
  body('contentType').optional({ nullable: true }).isString(),
  async (req, res) => {
    if (!storageConfigured()) {
      return res.status(503).json({
        error:
          'Supabase Storage not configured. Set SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_BUCKET in env.',
      });
    }
    const mime = (req.body.contentType || 'video/mp4').toString();
    const ext = mime.includes('webm')
      ? 'webm'
      : mime.includes('quicktime')
      ? 'mov'
      : 'mp4';
    const objectPath = `promo-videos/${randomUUID()}.${ext}`;
    const signed = await createSignedUploadUrl(objectPath);
    if (signed.error) {
      console.error('[admin/promo-video/sign-upload] failed:', signed.error);
      return res.status(502).json({ error: signed.error });
    }
    return res.json({
      signedUrl: signed.signedUrl,
      token: signed.token,
      path: signed.path,
      publicUrl: signed.publicUrl,
      bucket: signed.bucket,
    });
  }
);

// Step 2: browser tells us the direct PUT succeeded — verify the object
// really exists at that path (guards against a client that lies about the
// path or a network drop mid-upload), then persist the public URL. Old
// object is deleted best-effort so we don't leak files in the bucket.
router.post(
  '/promo-video/commit',
  requireAdmin,
  body('path').isString().trim().notEmpty(),
  body('title').optional({ nullable: true }).isString(),
  body('subtitle').optional({ nullable: true }).isString(),
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

    if (!storageConfigured()) {
      return res.status(503).json({ error: 'Supabase Storage not configured' });
    }

    const path = req.body.path;
    // Only accept paths we would have handed out — stops a caller from
    // pointing us at an arbitrary object in the bucket.
    if (!/^promo-videos\/[A-Za-z0-9\-]+\.(mp4|webm|mov)$/.test(path)) {
      return res.status(400).json({ error: 'Unexpected storage path shape' });
    }

    const exists = await objectExists(path);
    if (!exists) {
      return res.status(400).json({
        error:
          'File not found in Supabase — the direct upload may have failed. Try again.',
      });
    }

    const publicUrl = publicUrlFor(path);
    if (!publicUrl) {
      return res.status(502).json({ error: 'Could not resolve public URL for object' });
    }

    const title = (req.body.title || '').toString().trim().slice(0, 120);
    const subtitle = (req.body.subtitle || '').toString().trim().slice(0, 240);

    const prev = await pool.query(
      `SELECT storage_path FROM promo_video WHERE id = 1`
    );
    const oldPath = prev.rows[0]?.storage_path;

    await pool.query(
      `UPDATE promo_video
          SET url = $1, title = $2, subtitle = $3,
              storage_path = $4, updated_at = NOW()
        WHERE id = 1`,
      [publicUrl, title, subtitle, path]
    );

    if (oldPath && oldPath !== path) {
      removeObject(oldPath).catch((e) =>
        console.warn('[admin/promo-video/commit] old object delete failed:', e.message)
      );
    }

    return res.json({
      ok: true,
      url: publicUrl,
      title,
      subtitle,
      storage_path: path,
    });
  }
);

// Meta-only update (no file re-upload). Used for tweaking title/subtitle
// on the existing video without re-uploading megabytes.
router.put(
  '/promo-video/meta',
  requireAdmin,
  body('title').optional({ nullable: true }).isString(),
  body('subtitle').optional({ nullable: true }).isString(),
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
    const title = (req.body.title || '').toString().trim().slice(0, 120);
    const subtitle = (req.body.subtitle || '').toString().trim().slice(0, 240);
    await pool.query(
      `UPDATE promo_video
          SET title = $1, subtitle = $2, updated_at = NOW()
        WHERE id = 1`,
      [title, subtitle]
    );
    return res.json({ ok: true, title, subtitle });
  }
);

router.delete('/promo-video', requireAdmin, async (_req, res) => {
  try {
    const prev = await pool.query(
      `SELECT storage_path FROM promo_video WHERE id = 1`
    );
    const oldPath = prev.rows[0]?.storage_path;
    await pool.query(
      `UPDATE promo_video
          SET url = NULL, title = NULL, subtitle = NULL,
              storage_path = NULL, updated_at = NOW()
        WHERE id = 1`
    );
    if (oldPath) {
      removeObject(oldPath).catch((e) =>
        console.warn('[admin/promo-video/delete] object remove failed:', e.message)
      );
    }
    return res.json({ ok: true });
  } catch (err) {
    console.error('[admin/promo-video/delete] error:', err);
    return res.status(500).json({ error: err.message });
  }
});

// ─── Home-screen image slider (carousel_slides) ─────────────────────────
// Admin CRUD for the image cards shown above "Top Features" on the home
// tab. Rows are served to the mobile client by GET /api/app/carousel
// (see app.routes.js) — DB wins over the env fallback when rows exist.

router.get('/carousel', requireAdmin, async (_req, res) => {
  try {
    const r = await pool.query(
      `SELECT id, tag, title, subtitle, image_url, display_order, is_active,
              created_at, updated_at
         FROM carousel_slides
        ORDER BY display_order ASC, id ASC`
    );
    return res.json({ items: r.rows });
  } catch (err) {
    console.error('[admin/carousel/list] error:', err);
    return res.status(500).json({ error: 'List failed' });
  }
});

router.post(
  '/carousel',
  requireAdmin,
  body('tag').optional().isString().isLength({ max: 60 }),
  body('title').optional({ nullable: true }).isString().isLength({ max: 160 }),
  body('subtitle').optional().isString().isLength({ max: 400 }),
  body('image_url').trim().notEmpty().isURL({ require_protocol: true }),
  body('display_order').optional().isInt({ min: 0, max: 9999 }),
  body('is_active').optional().isBoolean(),
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
    try {
      const {
        tag = '',
        title = '',
        subtitle = '',
        image_url,
        display_order = 0,
        is_active = true,
      } = req.body;
      const r = await pool.query(
        `INSERT INTO carousel_slides
           (tag, title, subtitle, image_url, display_order, is_active)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, tag, title, subtitle, image_url, display_order,
                   is_active, created_at`,
        [tag, title, subtitle, image_url, display_order, is_active]
      );
      return res.status(201).json(r.rows[0]);
    } catch (err) {
      console.error('[admin/carousel/create] error:', err);
      return res.status(500).json({ error: 'Create failed' });
    }
  }
);

router.put(
  '/carousel/:id',
  requireAdmin,
  body('tag').optional().isString().isLength({ max: 60 }),
  body('title').optional().isString().isLength({ max: 160 }),
  body('subtitle').optional().isString().isLength({ max: 400 }),
  body('image_url').optional().isURL({ require_protocol: true }),
  body('display_order').optional().isInt({ min: 0, max: 9999 }),
  body('is_active').optional().isBoolean(),
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'Invalid id' });
    try {
      // COALESCE pattern — every field is optional on PUT, we only
      // overwrite fields the caller actually sent.
      const r = await pool.query(
        `UPDATE carousel_slides SET
           tag           = COALESCE($1, tag),
           title         = COALESCE($2, title),
           subtitle      = COALESCE($3, subtitle),
           image_url     = COALESCE($4, image_url),
           display_order = COALESCE($5, display_order),
           is_active     = COALESCE($6, is_active),
           updated_at    = NOW()
         WHERE id = $7
         RETURNING id, tag, title, subtitle, image_url, display_order,
                   is_active, updated_at`,
        [
          req.body.tag ?? null,
          req.body.title ?? null,
          req.body.subtitle ?? null,
          req.body.image_url ?? null,
          req.body.display_order ?? null,
          req.body.is_active ?? null,
          id,
        ]
      );
      if (r.rowCount === 0) return res.status(404).json({ error: 'Slide not found' });
      return res.json(r.rows[0]);
    } catch (err) {
      console.error('[admin/carousel/update] error:', err);
      return res.status(500).json({ error: 'Update failed' });
    }
  }
);

router.delete('/carousel/:id', requireAdmin, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'Invalid id' });
  try {
    const r = await pool.query(
      `DELETE FROM carousel_slides WHERE id = $1 RETURNING id`,
      [id]
    );
    if (r.rowCount === 0) return res.status(404).json({ error: 'Slide not found' });
    return res.json({ ok: true, id });
  } catch (err) {
    console.error('[admin/carousel/delete] error:', err);
    return res.status(500).json({ error: 'Delete failed' });
  }
});

// Hand the browser a signed Supabase URL + path for a direct PUT upload.
// Same two-step pattern as the promo video flow: backend never sees the
// bytes, so Railway's edge timeout and container RAM stay out of it.
// After the browser's PUT succeeds, it drops the returned `publicUrl`
// into the slide form and clicks Add Slide as normal — no commit step
// needed because the slide row isn't created until the admin submits.
router.post(
  '/carousel/sign-upload',
  requireAdmin,
  body('contentType').optional({ nullable: true }).isString(),
  async (req, res) => {
    const configured = storageConfigured();
    console.log(
      `[admin/carousel/sign-upload] enter contentType="${req.body.contentType || '<default>'}" configured=${configured}`
    );
    if (!configured) {
      console.warn('[admin/carousel/sign-upload] rejected: storage not configured');
      return res.status(503).json({
        error:
          'Supabase Storage not configured. Set SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_BUCKET in env.',
      });
    }
    const mime = (req.body.contentType || 'image/jpeg').toString();
    const ext = mime.includes('png')
      ? 'png'
      : mime.includes('webp')
      ? 'webp'
      : mime.includes('gif')
      ? 'gif'
      : 'jpg';
    const objectPath = `carousel-images/${randomUUID()}.${ext}`;
    console.log(`[admin/carousel/sign-upload] mime="${mime}" ext="${ext}" objectPath="${objectPath}"`);
    const signed = await createSignedUploadUrl(objectPath);
    if (signed.error) {
      console.error('[admin/carousel/sign-upload] failed:', signed.error);
      return res.status(502).json({ error: signed.error });
    }
    console.log(
      `[admin/carousel/sign-upload] ok path="${signed.path}" bucket="${signed.bucket}" publicUrl=${signed.publicUrl}`
    );
    return res.json({
      signedUrl: signed.signedUrl,
      token: signed.token,
      path: signed.path,
      publicUrl: signed.publicUrl,
      bucket: signed.bucket,
    });
  }
);

export default router;
