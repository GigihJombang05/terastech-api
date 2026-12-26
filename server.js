require('dotenv').config();
const fs = require('fs');
const path = require('path');
const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');

const app = express();
app.use(cors());
app.use(express.json({ limit: '5mb' }));

const isLocalDb =
  !process.env.DATABASE_URL ||
  process.env.DATABASE_URL.includes('localhost') ||
  process.env.DATABASE_URL.includes('127.0.0.1');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: isLocalDb ? false : { rejectUnauthorized: false },
});

const PROJECT_DOCS_ROOT = path.resolve(__dirname, '..', 'ai-landing-generator');

// Cek koneksi database
app.get('/api/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true, message: 'Terhubung ke PostgreSQL terastech_db' });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// 1. Ambil Daftar Website Terbaru
app.get('/api/sites', async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT * FROM public.sites ORDER BY updated_at DESC LIMIT 40'
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 2. Simpan / Update Website (upsert by slug)
app.post('/api/sites', async (req, res) => {
  const { slug, brandName, businessFlowType, data, status = 'draft' } = req.body;
  try {
    const result = await pool.query(
      `INSERT INTO public.sites (slug, brand_name, business_flow_type, data, status)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (slug) DO UPDATE
       SET brand_name = EXCLUDED.brand_name,
           business_flow_type = EXCLUDED.business_flow_type,
           data = EXCLUDED.data,
           status = EXCLUDED.status,
           updated_at = NOW()
       RETURNING *`,
      [slug, brandName, businessFlowType || 'lead_consultation', JSON.stringify(data), status]
    );
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 3. Ambil Website berdasarkan slug
app.get('/api/sites/:slug', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM public.sites WHERE slug = $1', [req.params.slug]);
    if (result.rows.length === 0) return res.status(404).json({ error: 'Site tidak ditemukan' });
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 4. Hapus Website & Riwayat Terkait dari PostgreSQL
app.delete('/api/sites/:slug', async (req, res) => {
  const { slug } = req.params;
  try {
    // Hapus data turunan terlebih dahulu jika ada
    await pool.query('DELETE FROM public.prompt_history WHERE site_slug = $1', [slug]).catch(() => { });
    await pool.query('DELETE FROM public.business_orders WHERE site_slug = $1', [slug]).catch(() => { });
    await pool.query('DELETE FROM public.payment_proofs WHERE site_slug = $1', [slug]).catch(() => { });

    const result = await pool.query(
      'DELETE FROM public.sites WHERE slug = $1 RETURNING slug',
      [slug]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({ ok: false, error: 'Website tidak ditemukan di database' });
    }

    res.json({ ok: true, message: 'Website dan riwayat berhasil dihapus dari database', slug });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// 5. Simpan Transaksi / Booking Bisnis
app.post('/api/orders', async (req, res) => {
  const {
    siteSlug,
    slug,
    orderCode,
    bookingCode,
    flowType,
    customerName,
    customerPhone,
    bookingDate,
    orderDate,
    date,
    slotTime,
    slots,
    items,
    cartItems,
    totalAmount,
    notes,
  } = req.body;

  const resolvedSlug = siteSlug || slug;
  const resolvedCode = orderCode || bookingCode;
  const resolvedDate = bookingDate || orderDate || date || null;
  const resolvedSlotTime =
    slotTime || (Array.isArray(slots) && slots.length > 0 ? slots.join(', ') : null);
  const resolvedItems = items || cartItems || [];

  try {
    const result = await pool.query(
      `INSERT INTO public.business_orders
       (site_slug, order_code, flow_type, customer_name, customer_phone, booking_date, slot_time, items, total_amount, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       RETURNING *`,
      [
        resolvedSlug,
        resolvedCode,
        flowType,
        customerName,
        customerPhone,
        resolvedDate,
        resolvedSlotTime,
        JSON.stringify(resolvedItems),
        totalAmount || 0,
        notes || null,
      ]
    );
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 6. Ambil Daftar Transaksi per Website
app.get('/api/orders/:slug', async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT * FROM public.business_orders WHERE site_slug = $1 ORDER BY created_at DESC',
      [req.params.slug]
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 7. Simpan Bukti Pembayaran QRIS
app.post('/api/payment-proofs', async (req, res) => {
  const { siteSlug, slug, payerName, fileName, proofUrl, previewDataUrl } = req.body;
  try {
    const result = await pool.query(
      `INSERT INTO public.payment_proofs (site_slug, payer_name, file_name, proof_url)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [siteSlug || slug, payerName || null, fileName || null, proofUrl || previewDataUrl || null]
    );
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 8. Sinkronisasi Otomatis AGENTS.md (Prompt & Riwayat Revisi Klien)
app.post('/api/docs/agents', async (req, res) => {
  const { content } = req.body || {};
  if (typeof content !== 'string' || !content.trim()) {
    return res.status(400).json({ ok: false, error: 'Field content (markdown) wajib diisi.' });
  }
  try {
    const targetPath = path.join(PROJECT_DOCS_ROOT, 'AGENTS.md');
    await fs.promises.writeFile(targetPath, content, 'utf8');
    res.json({
      ok: true,
      file: 'AGENTS.md',
      path: targetPath,
      bytes: Buffer.byteLength(content, 'utf8'),
      updatedAt: new Date().toISOString(),
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// 9. Sinkronisasi Otomatis PRD.md (Spesifikasi Hasil Akhir Website)
app.post('/api/docs/prd', async (req, res) => {
  const { content } = req.body || {};
  if (typeof content !== 'string' || !content.trim()) {
    return res.status(400).json({ ok: false, error: 'Field content (markdown) wajib diisi.' });
  }
  try {
    const targetPath = path.join(PROJECT_DOCS_ROOT, 'PRD.md');
    await fs.promises.writeFile(targetPath, content, 'utf8');
    res.json({
      ok: true,
      file: 'PRD.md',
      path: targetPath,
      bytes: Buffer.byteLength(content, 'utf8'),
      updatedAt: new Date().toISOString(),
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// 10. Simpan Riwayat Prompt & Revisi Klien ke PostgreSQL (Sinkron Laptop & HP)
app.post('/api/history', async (req, res) => {
  const {
    siteSlug,
    slug,
    site_slug,
    actionType,
    action_type,
    promptText,
    prompt_text,
    agentsMd,
    agents_md,
    prdMd,
    prd_md,
  } = req.body || {};

  const resolvedSlug = String(siteSlug || slug || site_slug || '').trim();
  const resolvedActionType = String(actionType || action_type || 'generate').trim();
  const resolvedPromptText = String(promptText ?? prompt_text ?? '').trim();
  const resolvedAgentsMd = agentsMd ?? agents_md ?? null;
  const resolvedPrdMd = prdMd ?? prd_md ?? null;

  if (!resolvedSlug) {
    return res.status(400).json({ error: 'Field siteSlug wajib diisi.' });
  }

  try {
    const result = await pool.query(
      `INSERT INTO public.prompt_history (site_slug, action_type, prompt_text, agents_md, prd_md)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [
        resolvedSlug,
        resolvedActionType,
        resolvedPromptText,
        resolvedAgentsMd,
        resolvedPrdMd,
      ]
    );
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 11. Ambil Seluruh Riwayat Prompt & Revisi per Website (Terbaru ke Terlama)
app.get('/api/history/:slug', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT * FROM public.prompt_history
       WHERE site_slug = $1
       ORDER BY created_at DESC`,
      [req.params.slug]
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Export untuk Vercel Serverless
module.exports = app;

// Jalankan server lokal hanya jika dieksekusi langsung (node server.js)
if (require.main === module) {
  const port = process.env.PORT || 4000;
  app.listen(port, () => console.log(`TerasTech API berjalan di http://localhost:${port}`));
}