require('dotenv').config();
const crypto = require('crypto');
const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const multer = require('multer');
const path = require('path');
const Stripe = require('stripe');
const { PDFDocument } = require('pdf-lib');
const pdfParseModule = require('pdf-parse');
const { Document, Packer, Paragraph, TextRun } = require('docx');
const ExcelJS = require('exceljs');

const app = express();
app.set('trust proxy', 1);

const stripeKey = process.env.STRIPE_SECRET_KEY || process.env.STRIPE_RESTRICTED_KEY;
const stripe = stripeKey ? new Stripe(stripeKey) : null;
const COOKIE_SECRET = process.env.COOKIE_SECRET || '';

const PRICE_MAP = {
  ...(process.env.STRIPE_PRICE_24H ? { [process.env.STRIPE_PRICE_24H]: { type: '24h', durationMs: 24 * 60 * 60 * 1000 } } : {}),
  ...(process.env.STRIPE_PRICE_1W ? { [process.env.STRIPE_PRICE_1W]: { type: '1w', durationMs: 7 * 24 * 60 * 60 * 1000 } } : {}),
  ...(process.env.STRIPE_PRICE_1M ? { [process.env.STRIPE_PRICE_1M]: { type: '1m', durationMs: 30 * 24 * 60 * 60 * 1000 } } : {}),
  ...(process.env.STRIPE_PRICE_1M_PRO ? { [process.env.STRIPE_PRICE_1M_PRO]: { type: '1m_pro', durationMs: 30 * 24 * 60 * 60 * 1000 } } : {}),
};

// Stockage en mémoire RAM
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 } // 50 Mo max
});

// Configuration de la base de données SQLite
const dbFile = path.join(__dirname, 'database.sqlite');
const db = new sqlite3.Database(dbFile, (err) => {
  if (err) {
    console.error("Erreur d'ouverture de la base de données", err.message);
  } else {
    console.log('Connecté à la base de données SQLite.');
  }
});

// Création des tables nécessaires
db.serialize(() => {
  db.run(`CREATE TABLE IF NOT EXISTS trials (
    ip TEXT PRIMARY KEY,
    count INTEGER
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS reviews (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT,
    rating INTEGER,
    comment TEXT
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS passes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    pass_token TEXT NOT NULL UNIQUE,
    stripe_session_id TEXT NOT NULL UNIQUE,
    price_id TEXT,
    pass_type TEXT NOT NULL,
    customer_email TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`);

  db.run(`CREATE INDEX IF NOT EXISTS idx_passes_token_exp ON passes(pass_token, expires_at)`);
});

// Helpers cookies signés HMAC
function parseCookies(header = '') {
  const out = {};
  for (const part of String(header).split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const idx = trimmed.indexOf('=');
    if (idx === -1) continue;
    const k = trimmed.slice(0, idx);
    const v = trimmed.slice(idx + 1);
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function signToken(token) {
  const sig = crypto.createHmac('sha256', COOKIE_SECRET).update(token).digest('hex');
  return `${token}.${sig}`;
}

function verifySignedCookie(raw) {
  if (!raw || !COOKIE_SECRET || !raw.includes('.')) return null;
  const dotIdx = raw.lastIndexOf('.');
  const token = raw.slice(0, dotIdx);
  const sig = raw.slice(dotIdx + 1);
  if (!token || !sig) return null;
  const expected = crypto.createHmac('sha256', COOKIE_SECRET).update(token).digest('hex');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return token;
}

function setPassCookie(res, token, expiresAt) {
  const isProd = process.env.NODE_ENV === 'production' || Boolean(process.env.STRIPE_WEBHOOK_SECRET);
  res.cookie('pdfu_pass', signToken(token), {
    httpOnly: true,
    sameSite: 'lax',
    secure: isProd,
    path: '/',
    expires: new Date(expiresAt),
  });
}

function getActivePassFromReq(req, cb) {
  const raw = parseCookies(req.headers.cookie).pdfu_pass;
  const token = verifySignedCookie(raw);
  if (!token) return cb(null, null);

  db.get(
    `SELECT pass_type, expires_at, status FROM passes WHERE pass_token = ? AND status = 'active' AND expires_at > ?`,
    [token, Date.now()],
    (err, row) => {
      if (err) return cb(err, null);
      cb(null, row || null);
    }
  );
}

function resolvePriceConfig(priceId) {
  if (priceId && PRICE_MAP[priceId]) return PRICE_MAP[priceId];
  return { type: '24h', durationMs: 24 * 60 * 60 * 1000 };
}

function insertPassIfMissing(payload, cb) {
  db.run(
    `INSERT OR IGNORE INTO passes
      (pass_token, stripe_session_id, price_id, pass_type, customer_email, status, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`,
    [
      payload.passToken,
      payload.sessionId,
      payload.priceId || null,
      payload.passType,
      payload.customerEmail || null,
      payload.expiresAt,
      payload.createdAt,
    ],
    (err) => {
      if (err) return cb(err, null);
      db.get(
        `SELECT pass_token, pass_type, expires_at FROM passes WHERE stripe_session_id = ?`,
        [payload.sessionId],
        cb
      );
    }
  );
}

// -----------------------------------------------------------------
// WEBHOOK STRIPE (DOIT ÊTRE AVANT express.json())
// -----------------------------------------------------------------
app.post('/api/webhooks/stripe', express.raw({ type: 'application/json' }), async (req, res) => {
  if (!stripe || !process.env.STRIPE_WEBHOOK_SECRET) {
    return res.status(500).send('Stripe webhook non configuré');
  }

  const sig = req.headers['stripe-signature'];
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, sig, process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error('Webhook signature invalide:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  try {
    if (event.type === 'checkout.session.completed') {
      const session = event.data.object;
      if (session.payment_status === 'paid') {
        let priceId = null;
        try {
          const full = await stripe.checkout.sessions.retrieve(session.id, {
            expand: ['line_items.data.price'],
          });
          priceId = full.line_items?.data?.[0]?.price?.id || null;
        } catch (e) {
          console.error('Lecture line_items session impossible:', e.message);
        }

        const cfg = resolvePriceConfig(priceId);
        const now = Date.now();
        const passToken = crypto.randomBytes(32).toString('hex');

        await new Promise((resolve) => {
          insertPassIfMissing(
            {
              passToken,
              sessionId: session.id,
              priceId,
              passType: cfg.type,
              customerEmail: session.customer_details?.email || session.customer_email || null,
              expiresAt: now + cfg.durationMs,
              createdAt: now,
            },
            () => resolve()
          );
        });
      }
    }
    return res.json({ received: true });
  } catch (err) {
    console.error('Erreur traitement webhook Stripe:', err);
    return res.status(500).json({ error: 'Erreur webhook' });
  }
});

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Fichiers statiques
app.use(express.static(path.join(__dirname, 'public')));

// Récupère l'IP client réelle derrière proxy / Nginx
function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (forwarded) {
    return String(forwarded).split(',')[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

// Extraction texte compatible pdf-parse v1 et v2
async function extractTextFromPdf(pdfBuffer) {
  if (typeof pdfParseModule === 'function') {
    const res = await pdfParseModule(pdfBuffer);
    return res.text || '';
  }
  if (pdfParseModule && typeof pdfParseModule.PDFParse === 'function') {
    const parser = new pdfParseModule.PDFParse({ data: pdfBuffer });
    const res = await parser.getText();
    if (typeof parser.destroy === 'function') await parser.destroy();
    return res.text || '';
  }
  return '';
}

// -----------------------------------------------------------------
// ROUTES DES PAGES HTML
// -----------------------------------------------------------------
app.get(['/', '/etudiant', '/comptable', '/immobilier', '/en'], (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/premium', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'premium.html'));
});

app.get('/success', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'success.html'));
});

// -----------------------------------------------------------------
// ROUTES API & GESTION DES ESSAIS
// -----------------------------------------------------------------
app.get('/api/claim-session', async (req, res) => {
  const sessionId = String(req.query.session_id || '').trim();
  if (!sessionId.startsWith('cs_')) {
    return res.status(400).json({ ok: false, error: 'session_id invalide' });
  }

  db.get(
    `SELECT pass_token, pass_type, expires_at FROM passes
     WHERE stripe_session_id = ? AND status = 'active' AND expires_at > ?`,
    [sessionId, Date.now()],
    async (err, row) => {
      if (err) {
        console.error('Erreur lecture pass claim-session:', err);
        return res.status(500).json({ ok: false });
      }
      if (row) {
        setPassCookie(res, row.pass_token, row.expires_at);
        return res.json({ ok: true, passType: row.pass_type, expiresAt: row.expires_at });
      }

      if (!stripe) {
        return res.status(503).json({ ok: false, error: 'Stripe non configuré' });
      }

      try {
        const s = await stripe.checkout.sessions.retrieve(sessionId, {
          expand: ['line_items.data.price'],
        });
        if (s.payment_status !== 'paid') {
          return res.status(402).json({ ok: false, error: 'paiement non confirmé' });
        }
        const priceId = s.line_items?.data?.[0]?.price?.id || null;
        const cfg = resolvePriceConfig(priceId);
        const now = Date.now();
        const passToken = crypto.randomBytes(32).toString('hex');

        insertPassIfMissing(
          {
            passToken,
            sessionId: s.id,
            priceId,
            passType: cfg.type,
            customerEmail: s.customer_details?.email || s.customer_email || null,
            expiresAt: now + cfg.durationMs,
            createdAt: now,
          },
          (insErr, saved) => {
            if (insErr || !saved) {
              return res.status(500).json({ ok: false });
            }
            setPassCookie(res, saved.pass_token, saved.expires_at);
            return res.json({ ok: true, passType: saved.pass_type, expiresAt: saved.expires_at });
          }
        );
      } catch (e) {
        console.error('Erreur claim-session Stripe:', e.message);
        return res.status(404).json({ ok: false });
      }
    }
  );
});

function checkTrial(req, res, next) {
  getActivePassFromReq(req, (passErr, pass) => {
    if (!passErr && pass) {
      req.isPaid = true;
      req.passType = pass.pass_type;
      return next();
    }

    const ip = getClientIp(req);
    db.get(`SELECT count FROM trials WHERE ip = ?`, [ip], (err, row) => {
      if (err) {
        console.error('Erreur lecture essais', err);
        return res.status(500).json({ error: 'Erreur base de données.' });
      }

      const trialsUsed = row ? row.count : 0;
      if (trialsUsed >= 3) {
        return res.status(403).json({ error: 'Essais gratuits épuisés.' });
      }

      next();
    });
  });
}

function consumeTrial(req) {
  if (req.isPaid) return;
  const ip = getClientIp(req);
  db.run(
    `INSERT INTO trials (ip, count) VALUES (?, 1) ON CONFLICT(ip) DO UPDATE SET count = count + 1`,
    [ip],
    (err) => {
      if (err) console.error('Erreur mise à jour essais', err);
    }
  );
}

app.get('/api/status', (req, res) => {
  const ip = getClientIp(req);

  getActivePassFromReq(req, (passErr, pass) => {
    const isPaid = !passErr && Boolean(pass);

    db.get(`SELECT count FROM trials WHERE ip = ?`, [ip], (err, row) => {
      if (err) {
        console.error('Erreur /api/status:', err);
        return res.json({ isPaid, trials: 0 });
      }

      const trialsUsed = row ? row.count : 0;
      const remainingTrials = Math.max(0, 3 - trialsUsed);

      res.json({
        isPaid,
        passType: isPaid ? pass.pass_type : null,
        expiresAt: isPaid ? pass.expires_at : null,
        trials: remainingTrials
      });
    });
  });
});

app.get('/api/reviews', (req, res) => {
  db.all(`SELECT name, rating, comment FROM reviews ORDER BY id DESC LIMIT 3`, [], (err, rows) => {
    if (err) {
      console.error(err);
      return res.status(500).json({ error: 'Erreur serveur lors de la récupération des avis.' });
    }
    res.json(rows);
  });
});

// -----------------------------------------------------------------
// 1. FUSIONNER DES PDF (/api/merge)
// -----------------------------------------------------------------
app.post('/api/merge', checkTrial, upload.array('pdfs'), async (req, res) => {
  try {
    if (!req.files || req.files.length < 2) {
      return res.status(400).json({ error: 'Sélectionnez au moins 2 fichiers PDF.' });
    }

    const mergedPdf = await PDFDocument.create();

    for (const file of req.files) {
      const pdf = await PDFDocument.load(file.buffer);
      const copiedPages = await mergedPdf.copyPages(pdf, pdf.getPageIndices());
      copiedPages.forEach((page) => mergedPdf.addPage(page));
    }

    const mergedBytes = await mergedPdf.save();
    consumeTrial(req);

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="pdfultime-fusion.pdf"');
    res.send(Buffer.from(mergedBytes));
  } catch (err) {
    console.error('Erreur /api/merge:', err);
    res.status(500).json({ error: 'Impossible de fusionner ces fichiers PDF.' });
  }
});

// -----------------------------------------------------------------
// 2. COMPRESSER UN PDF (/api/compress)
// -----------------------------------------------------------------
app.post('/api/compress', checkTrial, upload.single('pdf'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'Aucun fichier PDF reçu.' });
    }

    const compressionMode = req.body.mode || 'standard';
    const pdfDoc = await PDFDocument.load(req.file.buffer);

    pdfDoc.setTitle('');
    pdfDoc.setAuthor('');
    pdfDoc.setSubject('');
    pdfDoc.setKeywords([]);
    pdfDoc.setProducer('');
    pdfDoc.setCreator('');

    const outBytes = await pdfDoc.save({ useObjectStreams: true });
    consumeTrial(req);

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="pdfultime-${compressionMode}.pdf"`);
    res.send(Buffer.from(outBytes));
  } catch (err) {
    console.error('Erreur /api/compress:', err);
    res.status(500).json({ error: 'Impossible de compresser ce fichier PDF.' });
  }
});

// -----------------------------------------------------------------
// 3. EXTRAIRE DES PAGES (/api/extract-pages)
// -----------------------------------------------------------------
app.post('/api/extract-pages', checkTrial, upload.single('pdf'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'Aucun fichier PDF reçu.' });
    }

    const srcDoc = await PDFDocument.load(req.file.buffer);
    const totalPages = srcDoc.getPageCount();
    const pagesToKeep = (req.body.pages || '').trim();
    const indices = new Set();

    if (!pagesToKeep) {
      for (let i = 0; i < totalPages; i++) indices.add(i);
    } else {
      pagesToKeep.split(',').forEach((part) => {
        const range = part.trim().split('-');
        if (range.length === 2) {
          const start = parseInt(range[0], 10);
          const end = parseInt(range[1], 10);
          if (!isNaN(start) && !isNaN(end)) {
            for (let p = Math.min(start, end); p <= Math.max(start, end); p++) {
              if (p >= 1 && p <= totalPages) indices.add(p - 1);
            }
          }
        } else {
          const p = parseInt(range[0], 10);
          if (!isNaN(p) && p >= 1 && p <= totalPages) indices.add(p - 1);
        }
      });
    }

    if (indices.size === 0) {
      return res.status(400).json({ error: `Pages invalides (document de ${totalPages} pages).` });
    }

    const newDoc = await PDFDocument.create();
    const sortedIndices = Array.from(indices).sort((a, b) => a - b);
    const copiedPages = await newDoc.copyPages(srcDoc, sortedIndices);
    copiedPages.forEach((page) => newDoc.addPage(page));

    const outBytes = await newDoc.save();
    consumeTrial(req);

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="pdfultime-pages-extraites.pdf"');
    res.send(Buffer.from(outBytes));
  } catch (err) {
    console.error('Erreur /api/extract-pages:', err);
    res.status(500).json({ error: "Impossible d'extraire ces pages." });
  }
});

// -----------------------------------------------------------------
// 4. CONVERTIR PDF EN WORD (.docx) (/api/convert)
// -----------------------------------------------------------------
app.post('/api/convert', checkTrial, upload.single('pdf'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'Aucun fichier PDF reçu.' });
    }

    const extractedText = await extractTextFromPdf(req.file.buffer);
    const lines = extractedText.split('\n').filter((line) => line.trim().length > 0);

    const doc = new Document({
      sections: [
        {
          properties: {},
          children:
            lines.length > 0
              ? lines.map((line) => new Paragraph({ children: [new TextRun(line)] }))
              : [new Paragraph({ children: [new TextRun('Aucun texte détecté dans ce PDF.')] })]
        }
      ]
    });

    const docxBuffer = await Packer.toBuffer(doc);
    consumeTrial(req);

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition', 'attachment; filename="pdfultime-converti.docx"');
    res.send(docxBuffer);
  } catch (err) {
    console.error('Erreur /api/convert:', err);
    res.status(500).json({ error: 'Erreur lors de la conversion en Word.' });
  }
});

// -----------------------------------------------------------------
// 5. CONVERTIR PDF EN EXCEL (.xlsx) (/api/convert-excel)
// -----------------------------------------------------------------
app.post('/api/convert-excel', checkTrial, upload.single('pdf'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'Aucun fichier PDF reçu.' });
    }

    const extractedText = await extractTextFromPdf(req.file.buffer);
    const rows = extractedText
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map((line) => line.split(/\s{2,}|\t/));

    const workbook = new ExcelJS.Workbook();
    const worksheet = workbook.addWorksheet('PDF');

    if (rows.length > 0) {
      rows.forEach((row) => worksheet.addRow(row));
    } else {
      worksheet.addRow(['Aucune donnée détectée']);
    }

    const xlsxBuffer = await workbook.xlsx.writeBuffer();
    consumeTrial(req);

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="pdfultime-converti.xlsx"');
    res.send(Buffer.from(xlsxBuffer));
  } catch (err) {
    console.error('Erreur /api/convert-excel:', err);
    res.status(500).json({ error: 'Erreur lors de la conversion en Excel.' });
  }
});

// -----------------------------------------------------------------
// LANCEMENT DU SERVEUR
// -----------------------------------------------------------------
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Serveur PDFUltime démarré sur le port ${PORT}`);
});
