const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { PDFDocument } = require('pdf-lib');
const pdfParseModule = require('pdf-parse');
const { Document, Packer, Paragraph, TextRun } = require('docx');
const ExcelJS = require('exceljs');

const app = express();

// Création automatique du dossier uploads si inexistant
const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}
const upload = multer({ dest: uploadDir });

// Configuration de la base de données SQLite
const dbFile = path.join(__dirname, 'database.sqlite');
const db = new sqlite3.Database(dbFile, (err) => {
  if (err) {
    console.error("Erreur d'ouverture de la base de données", err.message);
  } else {
    console.log('Connecté à la base de données SQLite.');
  }
});

// Création des tables nécessaires (si elles n'existent pas)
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
});

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Fichiers statiques
app.use(express.static(path.join(__dirname, 'public')));

// Récupère la première IP client (utile derrière le reverse proxy de Render)
function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (forwarded) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket.remoteAddress;
}

// Supprime les fichiers temporaires après traitement
function cleanupFiles(files) {
  if (!files) return;
  const list = Array.isArray(files) ? files : [files];
  for (const f of list) {
    if (f && f.path && fs.existsSync(f.path)) {
      fs.unlink(f.path, () => {});
    }
  }
}

// Extraction texte compatible pdf-parse v1 et v2
async function extractTextFromPdf(pdfBytes) {
  if (typeof pdfParseModule === 'function') {
    const res = await pdfParseModule(pdfBytes);
    return res.text || '';
  }
  if (pdfParseModule && typeof pdfParseModule.PDFParse === 'function') {
    const parser = new pdfParseModule.PDFParse({ data: pdfBytes });
    const res = await parser.getText();
    if (typeof parser.destroy === 'function') await parser.destroy();
    return res.text || '';
  }
  return '';
}

// -----------------------------------------------------------------
// ROUTES DES PAGES HTML (Incluant la route /en pour l'anglais)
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

function checkTrial(req, res, next) {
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
}

function consumeTrial(req) {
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

  db.get(`SELECT count FROM trials WHERE ip = ?`, [ip], (err, row) => {
    const trialsUsed = row ? row.count : 0;
    const remainingTrials = Math.max(0, 3 - trialsUsed);

    res.json({
      isPaid: false,
      trials: remainingTrials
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
// ROUTES OUTILS PROTÉGÉES PAR LE DÉCOMPTE D'ESSAIS
// -----------------------------------------------------------------

// 1. Fusionner plusieurs PDF
app.post('/api/merge', checkTrial, upload.array('pdfs'), async (req, res) => {
  try {
    if (!req.files || req.files.length < 2) {
      return res.status(400).json({ error: 'Sélectionne au moins 2 fichiers PDF.' });
    }

    const mergedPdf = await PDFDocument.create();

    for (const file of req.files) {
      const pdfBytes = fs.readFileSync(file.path);
      const pdf = await PDFDocument.load(pdfBytes);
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
  } finally {
    cleanupFiles(req.files);
  }
});

// 2. Compresser un PDF
app.post('/api/compress', checkTrial, upload.single('pdf'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'Aucun fichier PDF reçu.' });
    }

    const compressionMode = req.body.mode || 'standard';
    const pdfBytes = fs.readFileSync(req.file.path);
    const pdfDoc = await PDFDocument.load(pdfBytes);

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
  } finally {
    cleanupFiles(req.file);
  }
});

// 3. Extraire des pages d'un PDF (ex: "1, 3, 5" ou "1-4")
app.post('/api/extract-pages', checkTrial, upload.single('pdf'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'Aucun fichier PDF reçu.' });
    }

    const pdfBytes = fs.readFileSync(req.file.path);
    const srcDoc = await PDFDocument.load(pdfBytes);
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
  } finally {
    cleanupFiles(req.file);
  }
});

// 4. Convertir PDF en Word (.docx)
app.post('/api/convert', checkTrial, upload.single('pdf'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'Aucun fichier PDF reçu.' });
    }

    const pdfBytes = fs.readFileSync(req.file.path);
    const extractedText = await extractTextFromPdf(pdfBytes);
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
  } finally {
    cleanupFiles(req.file);
  }
});

// 5. Convertir PDF en Excel (.xlsx) avec ExcelJS
app.post('/api/convert-excel', checkTrial, upload.single('pdf'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'Aucun fichier PDF reçu.' });
    }

    const pdfBytes = fs.readFileSync(req.file.path);
    const extractedText = await extractTextFromPdf(pdfBytes);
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
  } finally {
    cleanupFiles(req.file);
  }
});

// -----------------------------------------------------------------
// LANCEMENT DU SERVEUR
// -----------------------------------------------------------------
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Serveur PDFUltime démarré sur le port ${PORT}`);
});
