// Local demo backend for AI Voice & Video Studio — Audio Enhancement.
// Real processing with FFmpeg. Local demo only, NOT for production.
// No API keys, no secrets. Nothing is faked: if FFmpeg fails, the
// request fails with a clear error and no dummy file is returned.

require('dotenv').config();
const express = require('express');
const multer = require('multer');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const app = express();
const PORT = Number(process.env.PORT || 3001);
const MAX_FILE_MB = Number(process.env.MAX_FILE_MB || 25);
const MAX_BYTES = MAX_FILE_MB * 1024 * 1024;

const UPLOAD_DIR = path.join(__dirname, 'uploads');
const OUTPUT_DIR = path.join(__dirname, 'outputs');
for (const dir of [UPLOAD_DIR, OUTPUT_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

// Local demo: allow the Studio page (any origin) to reach this server
// running on the same machine. Do NOT use this open CORS setup in production.
app.use(cors());
app.use(express.json({ limit: '1mb' }));

// Simple rate limit so the public online backend cannot be abused:
// max 10 enhance requests per IP every 10 minutes.
const rateHits = new Map();
app.use('/api/audio/enhance', (req, res, next) => {
  const now = Date.now();
  const key = req.ip || 'unknown';
  const hits = (rateHits.get(key) || []).filter((t) => now - t < 10 * 60 * 1000);
  if (hits.length >= 10) {
    return res.status(429).json({ error: 'Too many requests. Please wait a few minutes and try again.' });
  }
  hits.push(now);
  rateHits.set(key, hits);
  next();
});

const ALLOWED_EXT = new Set(['.mp3', '.wav', '.m4a', '.flac']);

const upload = multer({
  dest: UPLOAD_DIR,
  limits: { fileSize: MAX_BYTES },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (ALLOWED_EXT.has(ext)) return cb(null, true);
    cb(new Error('UNSUPPORTED_TYPE'));
  },
});

function parseOptions(raw) {
  const defaults = {
    noiseReduction: 75,
    clarityBoostDb: 1.1,
    compressionRatio: 2,
    volumeNormalization: true,
    hissHumRemoval: true,
    eq: [],
  };
  if (raw === undefined || raw === null || raw === '') return defaults;
  let parsed = raw;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return defaults;
    }
  }
  if (typeof parsed !== 'object' || Array.isArray(parsed)) return defaults;
  const clamp = (value, min, max, fallback) => {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  };
  const bool = (value, fallback) =>
    typeof value === 'boolean' ? value : fallback;
  // Backwards compatible: the old frontend sent booleans.
  let noiseReduction = defaults.noiseReduction;
  if (typeof parsed.noiseReduction === 'boolean') {
    noiseReduction = parsed.noiseReduction ? 75 : 0;
  } else if (parsed.noiseReduction !== undefined) {
    noiseReduction = clamp(parsed.noiseReduction, 0, 100, defaults.noiseReduction);
  }
  let clarityBoostDb = defaults.clarityBoostDb;
  if (typeof parsed.voiceClarity === 'boolean') {
    clarityBoostDb = parsed.voiceClarity ? 1.1 : 0;
  } else if (parsed.voiceClarity !== undefined) {
    clarityBoostDb = clamp(parsed.voiceClarity, -12, 12, defaults.clarityBoostDb);
  }
  if (parsed.clarityBoostDb !== undefined) {
    clarityBoostDb = clamp(parsed.clarityBoostDb, -12, 12, defaults.clarityBoostDb);
  }
  let eq = [];
  if (Array.isArray(parsed.eq)) {
    eq = parsed.eq
      .slice(0, 8)
      .map((band) => ({
        f: clamp(band && band.f, 20, 20000, 1000),
        g: clamp(band && band.g, -12, 12, 0),
      }))
      .filter((band) => band.g !== 0);
  }
  return {
    noiseReduction,
    clarityBoostDb,
    compressionRatio: clamp(
      parsed.compressionRatio,
      1,
      10,
      defaults.compressionRatio
    ),
    volumeNormalization: bool(
      parsed.volumeNormalization,
      defaults.volumeNormalization
    ),
    hissHumRemoval: bool(parsed.hissHumRemoval, defaults.hissHumRemoval),
    eq,
  };
}

// Build a real FFmpeg audio-filter chain from the user's slider/toggle values.
function buildFilter(options, useFallbackNormalizer) {
  const filters = [];
  if (options.hissHumRemoval) {
    filters.push('highpass=f=75');
    filters.push('lowpass=f=12000');
  }
  if (options.noiseReduction > 0) {
    const nr = ((options.noiseReduction / 100) * 20).toFixed(1);
    filters.push(`afftdn=nr=${nr}:nf=-50`);
  }
  if (options.clarityBoostDb !== 0) {
    filters.push(
      `equalizer=f=3000:width_type=o:width=2:g=${options.clarityBoostDb}`
    );
  }
  if (Array.isArray(options.eq)) {
    for (const band of options.eq) {
      if (band.g !== 0) {
        filters.push(
          `equalizer=f=${band.f}:width_type=o:width=1:g=${band.g}`
        );
      }
    }
  }
  if (options.compressionRatio > 1) {
    filters.push(
      `acompressor=threshold=-18dB:ratio=${options.compressionRatio}:attack=20:release=250:makeup=2dB`
    );
  }
  if (options.volumeNormalization) {
    if (useFallbackNormalizer) {
      filters.push('dynaudnorm=p=0.9:s=5');
    } else {
      filters.push('loudnorm=I=-16:TP=-1.5:LRA=11');
    }
  }
  filters.push('aresample=44100');
  return filters.join(',');
}

function runFfmpeg(inputPath, outputPath, filter) {
  return new Promise((resolve, reject) => {
    const args = [
      '-y',
      '-i',
      inputPath,
      '-af',
      filter,
      '-vn',
      '-c:a',
      'pcm_s16le',
      outputPath,
    ];
    const proc = spawn('ffmpeg', args);
    let stderr = '';
    const timeout = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error('FFmpeg timed out'));
    }, 120000);
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    proc.on('error', (err) => {
      clearTimeout(timeout);
      reject(err);
    });
    proc.on('close', (code) => {
      clearTimeout(timeout);
      if (code === 0) return resolve();
      reject(new Error(`FFmpeg exited with code ${code}: ${stderr.slice(-500)}`));
    });
  });
}

function safeUnlink(filePath) {
  fs.unlink(filePath, () => {});
}

app.get('/', (_req, res) => {
  res.json({
    service: 'audio-enhancement-demo-backend',
    status: 'ok',
    enhanceEndpoint: 'POST /api/audio/enhance (multipart: audio file + options JSON)',
    healthEndpoint: 'GET /api/health',
  });
});

app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', service: 'audio-enhancement-demo-backend' });
});

// --- Real authentication (register / login) ---
// Passwords are hashed with scrypt + per-user salt; never stored plain.
// Tokens are HMAC-signed. Users persist in users.json next to server.js.
// NOTE: on free hosting without a volume this file resets on redeploy.
const crypto = require('crypto');
const USERS_FILE = path.join(__dirname, 'users.json');
const AUTH_SECRET = process.env.AUTH_SECRET || crypto.randomBytes(32).toString('hex');
function loadUsers() {
  try { return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8')); } catch { return []; }
}
function saveUsers(users) { fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2)); }
function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}
function makeToken(user) {
  const payload = Buffer.from(JSON.stringify({ sub: user.id, email: user.email, name: user.name, exp: Date.now() + 7 * 24 * 3600 * 1000 })).toString('base64url');
  const sig = crypto.createHmac('sha256', AUTH_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}
const authHits = new Map();
function authRateLimit(req, res, next) {
  const now = Date.now(); const key = req.ip || 'unknown';
  const hits = (authHits.get(key) || []).filter((t) => now - t < 10 * 60 * 1000);
  if (hits.length >= 20) return res.status(429).json({ error: 'Too many attempts. Please wait a few minutes.' });
  hits.push(now); authHits.set(key, hits); next();
}
app.post('/api/auth/register', authRateLimit, (req, res) => {
  const { name, email, password } = req.body || {};
  if (!name || !email || !password) return res.status(400).json({ error: 'Name, email and password are required.' });
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Please enter a valid email address.' });
  if (String(password).length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });
  const users = loadUsers();
  const normEmail = String(email).trim().toLowerCase();
  if (users.some((u) => u.email === normEmail)) return res.status(409).json({ error: 'An account with this email already exists. Please log in.' });
  const salt = crypto.randomBytes(16).toString('hex');
  const user = { id: crypto.randomUUID(), name: String(name).trim(), email: normEmail, salt, hash: hashPassword(String(password), salt), createdAt: new Date().toISOString() };
  users.push(user); saveUsers(users);
  res.status(201).json({ token: makeToken(user), user: { name: user.name, email: user.email } });
});
app.post('/api/auth/login', authRateLimit, (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password) return res.status(400).json({ error: 'Email and password are required.' });
  const users = loadUsers();
  const user = users.find((u) => u.email === String(email).trim().toLowerCase());
  if (!user || hashPassword(String(password), user.salt) !== user.hash) {
    return res.status(401).json({ error: 'Incorrect email or password.' });
  }
  res.json({ token: makeToken(user), user: { name: user.name, email: user.email } });
});

// Contract used by the Studio Audio Enhancement page:
// Request:  multipart/form-data, field "audio" = file,
//           field "options" = JSON string of the four toggles.
// Response: the enhanced audio file (WAV) on success,
//           a JSON error on failure. No dummy output, ever.
app.post('/api/audio/enhance', upload.single('audio'), async (req, res) => {
  const inputPath = req.file ? req.file.path : null;
  let outputPath = null;
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No audio file uploaded.' });
    }
    const options = parseOptions(req.body ? req.body.options : undefined);
    const baseName = path.parse(req.file.originalname || 'audio').name || 'audio';
    const safeBase = baseName.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 60) || 'audio';
    const outName = `enhanced-${safeBase}-${Date.now()}.wav`;
    outputPath = path.join(OUTPUT_DIR, outName);

    const primaryFilter = buildFilter(options, false);
    try {
      await runFfmpeg(inputPath, outputPath, primaryFilter);
    } catch (primaryError) {
      // Retry once without loudnorm (it can fail on very short clips);
      // dynaudnorm still performs real loudness leveling.
      if (!options.volumeNormalization) throw primaryError;
      const fallbackFilter = buildFilter(options, true);
      await runFfmpeg(inputPath, outputPath, fallbackFilter);
    }

    res.download(outputPath, outName, (err) => {
      safeUnlink(inputPath);
      safeUnlink(outputPath);
      if (err && !res.headersSent) {
        res.status(500).json({ error: 'Failed to send enhanced audio.' });
      }
    });
  } catch (err) {
    if (inputPath) safeUnlink(inputPath);
    if (outputPath) safeUnlink(outputPath);
    console.error('Enhancement failed:', err.message);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Audio enhancement failed. Please try another file.' });
    }
  }
});

// Multer / validation errors -> clear JSON errors.
app.use((err, _req, res, _next) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(400).json({ error: `File is too large. Max size is ${MAX_FILE_MB} MB.` });
  }
  if (err && err.message === 'UNSUPPORTED_TYPE') {
    return res.status(400).json({ error: 'Unsupported file type. Use MP3, WAV, M4A or FLAC.' });
  }
  console.error('Request error:', err && err.message);
  return res.status(400).json({ error: 'Invalid upload request.' });
});

app.listen(PORT, () => {
  console.log(`Audio Enhancement demo backend listening on http://localhost:${PORT}`);
  console.log(`Enhance endpoint: POST http://localhost:${PORT}/api/audio/enhance`);
});
