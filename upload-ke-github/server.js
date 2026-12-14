// Backend deteksi usia & gender. Tanpa dependensi npm — cukup Node.js 18+.
// Jalankan:  node server.js
// Set token admin (disarankan):  set ADMIN_TOKEN=rahasia-kamu   (PowerShell: $env:ADMIN_TOKEN="rahasia-kamu")

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 8080;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || crypto.randomBytes(12).toString('hex');
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'catatan.json');
const MAX_RECORDS = 200000;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_ITEMS_PER_REQUEST = 100;
const RATE_LIMIT_PER_MIN = 120;
const PUBLIC_FILES = { '/': 'index.html', '/index.html': 'index.html', '/rekap': 'rekap.html', '/rekap.html': 'rekap.html' };

// ---------- penyimpanan (file JSON, tulis atomik) ----------
let records = loadRecords();

function loadRecords() {
  try {
    const data = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function saveRecords() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(records));
  fs.renameSync(tmp, DATA_FILE);
}

// ---------- validasi ----------
function cleanItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const gender = raw.gender === 'Laki-laki' || raw.gender === 'Perempuan' ? raw.gender : null;
  const usia = Number(raw.usia);
  const yakin = Number(raw.yakin);
  if (!gender || !Number.isFinite(usia) || usia < 0 || usia > 120) return null;
  return {
    waktu: new Date().toISOString(),
    gender,
    usia: Math.round(usia),
    yakin: Number.isFinite(yakin) ? Math.min(100, Math.max(0, Math.round(yakin))) : 0,
    perangkat: typeof raw.perangkat === 'string' ? raw.perangkat.slice(0, 40) : undefined
  };
}

// ---------- rate limit sederhana per IP ----------
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const entry = hits.get(ip) || { count: 0, reset: now + 60000 };
  if (now > entry.reset) {
    entry.count = 0;
    entry.reset = now + 60000;
  }
  entry.count++;
  hits.set(ip, entry);
  if (hits.size > 5000) hits.clear();
  return entry.count > RATE_LIMIT_PER_MIN;
}

// ---------- util HTTP ----------
function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function isAdmin(req) {
  const given = String(req.headers['x-admin-token'] || '');
  const a = Buffer.from(given);
  const b = Buffer.from(ADMIN_TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function stats() {
  const total = records.length;
  const male = records.filter(r => r.gender === 'Laki-laki').length;
  const avg = total ? records.reduce((s, r) => s + r.usia, 0) / total : 0;
  return {
    total,
    laki_laki: male,
    perempuan: total - male,
    rata_rata_usia: Number(avg.toFixed(1))
  };
}

// ---------- router ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const ip = req.socket.remoteAddress || 'unknown';

  try {
    // Simpan catatan dari halaman kamera
    if (req.method === 'POST' && url.pathname === '/api/catat') {
      if (rateLimited(ip)) return send(res, 429, { error: 'Terlalu banyak permintaan' });
      const body = JSON.parse((await readBody(req)) || '{}');
      if (!body || typeof body !== 'object') return send(res, 400, { error: 'JSON tidak valid' });
      const list = Array.isArray(body.items) ? body.items : [body];
      if (list.length > MAX_ITEMS_PER_REQUEST) return send(res, 413, { error: 'Terlalu banyak item' });
      const cleaned = list.map(cleanItem).filter(Boolean);
      if (!cleaned.length) return send(res, 400, { error: 'Data tidak valid' });
      records.push(...cleaned);
      if (records.length > MAX_RECORDS) records = records.slice(-MAX_RECORDS);
      saveRecords();
      return send(res, 201, { diterima: cleaned.length });
    }

    // Statistik publik (hanya angka agregat)
    if (req.method === 'GET' && url.pathname === '/api/statistik') {
      return send(res, 200, stats());
    }

    // Daftar catatan — butuh token admin
    if (url.pathname === '/api/catatan') {
      if (!isAdmin(req)) return send(res, 401, { error: 'Token admin salah' });

      if (req.method === 'GET') {
        const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get('limit')) || 100));
        return send(res, 200, { total: records.length, data: records.slice(-limit).reverse() });
      }
      if (req.method === 'DELETE') {
        records = [];
        saveRecords();
        return send(res, 200, { ok: true });
      }
    }

    // File statis: hanya dua halaman yang boleh dibuka
    if (req.method === 'GET' && PUBLIC_FILES[url.pathname]) {
      const file = path.join(__dirname, PUBLIC_FILES[url.pathname]);
      const html = fs.readFileSync(file, 'utf8');
      return send(res, 200, html, 'text/html; charset=utf-8');
    }

    send(res, 404, { error: 'Tidak ditemukan' });
  } catch (err) {
    if (err.message === 'TOO_LARGE') return send(res, 413, { error: 'Body terlalu besar' });
    if (err instanceof SyntaxError) return send(res, 400, { error: 'JSON tidak valid' });
    console.error(err);
    send(res, 500, { error: 'Server error' });
  }
});

server.listen(PORT, () => {
  console.log(`Server jalan di http://localhost:${PORT}`);
  console.log(`Halaman kamera : http://localhost:${PORT}/`);
  console.log(`Rekap          : http://localhost:${PORT}/rekap`);
  if (!process.env.ADMIN_TOKEN) {
    console.log(`Token admin (acak, set ADMIN_TOKEN agar tetap): ${ADMIN_TOKEN}`);
  }
});
