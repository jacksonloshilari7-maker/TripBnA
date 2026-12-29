import express from 'express';
import path from 'path';
import fs from 'fs';
import { promises as fsp } from 'fs';
import { fileURLToPath } from 'url';
import multer from 'multer';
import sharp from 'sharp';
import { exec } from 'child_process';
import util from 'util';
import crypto from 'crypto';
import { GoogleGenAI } from '@google/genai';

const execAsync = util.promisify(exec);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = 3000;

// Ensure uploads/tripline folder exists for persistent permanent media storage
const uploadsDir = path.join(__dirname, 'uploads', 'tripline');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

// Extract exact video cover/poster frame using ffmpeg
async function generateVideoCover(videoFilePath, videoFilename) {
  try {
    const ext = path.extname(videoFilename);
    const baseName = path.basename(videoFilename, ext);
    const coverFilename = `cover_${baseName}.jpg`;
    const coverPath = path.join(uploadsDir, coverFilename);

    // Try extracting frame using multiple seek strategies for maximum compatibility (mp4, mov, webm, mkv)
    try {
      await execAsync(`ffmpeg -y -ss 00:00:00.500 -i "${videoFilePath}" -vframes 1 -q:v 2 "${coverPath}"`, { timeout: 3000 });
    } catch (e1) {
      try {
        await execAsync(`ffmpeg -y -i "${videoFilePath}" -ss 00:00:00.500 -vframes 1 -q:v 2 "${coverPath}"`, { timeout: 3000 });
      } catch (e2) {
        try {
          await execAsync(`ffmpeg -y -i "${videoFilePath}" -vframes 1 -q:v 2 "${coverPath}"`, { timeout: 3000 });
        } catch (e3) {
          // Last resort: extract at 0s with fast seek
          await execAsync(`ffmpeg -y -ss 0 -i "${videoFilePath}" -frames:v 1 -q:v 2 "${coverPath}"`, { timeout: 3000 });
        }
      }
    }

    if (fs.existsSync(coverPath) && fs.statSync(coverPath).size > 0) {
      return `/uploads/tripline/${coverFilename}`;
    }
  } catch (err) {
    console.warn('Video cover generation notice:', err.message);
  }
  return '';
}

// On-the-fly cover retriever/generator if requested
app.get('/api/video-cover', async (req, res) => {
  try {
    const videoUrl = req.query.url;
    if (!videoUrl) return res.status(400).json({ success: false, error: 'No URL provided' });
    const filename = path.basename(videoUrl.split('?')[0]);
    const ext = path.extname(filename);
    const baseName = path.basename(filename, ext);
    const coverFilename = `cover_${baseName}.jpg`;
    const coverPath = path.join(uploadsDir, coverFilename);
    const videoPath = path.join(uploadsDir, filename);

    if (fs.existsSync(coverPath) && fs.statSync(coverPath).size > 0) {
      return res.json({ success: true, coverUrl: `/uploads/tripline/${coverFilename}` });
    }
    if (fs.existsSync(videoPath)) {
      const coverUrl = await generateVideoCover(videoPath, filename);
      if (coverUrl) return res.json({ success: true, coverUrl });
    }
    return res.status(404).json({ success: false, error: 'Cover not found' });
  } catch (e) {
    return res.status(500).json({ success: false, error: e.message });
  }
});

// Multer in-memory storage for high-speed streaming and transcoding of photos and videos
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 250 * 1024 * 1024 } // 250 MB max per file
});

// Increase limit to 150mb to support large photos, 4K images, and playable videos
app.use(express.json({ limit: '150mb' }));
app.use(express.urlencoded({ extended: true, limit: '150mb' }));

// Serve /uploads statically with range requests enabled for instant video seeking and playback
app.use('/uploads', express.static(path.join(__dirname, 'uploads'), {
  maxAge: '7d',
  setHeaders: (res, filePath) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Accept-Ranges', 'bytes');
  }
}));

// Direct binary multipart upload endpoint (faster, no Base64 bloat)
app.post('/api/upload-file', upload.single('file'), async (req, res) => {
  try {
    if (!req.file || !req.file.buffer) {
      return res.status(400).json({ success: false, error: 'No file received' });
    }

    const originalName = req.file.originalname || 'media';
    const mime = (req.file.mimetype || '').toLowerCase();
    const isVideo = mime.startsWith('video') || /\.(mp4|webm|mov|ogg|mkv|avi|3gp|m4v)$/i.test(originalName);

    let finalBuffer = req.file.buffer;
    let ext = path.extname(originalName).toLowerCase();

    if (!isVideo) {
      const isStandardWebImage = (ext === '.jpg' || ext === '.jpeg' || ext === '.png' || ext === '.webp') && req.file.buffer.length <= 3 * 1024 * 1024;
      if (!isStandardWebImage) {
        // Process large or non-web images (HEIC/HEIF/TIFF/oversized) through sharp
        try {
          const image = sharp(req.file.buffer).rotate(); // auto-orient by EXIF
          const metadata = await image.metadata();
          
          // If iPhone HEIC/HEIF, TIFF, or non-web format, transcode to clean WebP
          if (metadata.format === 'heif' || metadata.format === 'heic' || metadata.format === 'tiff' || !ext || ext === '.heic' || ext === '.heif') {
            finalBuffer = await image.webp({ quality: 85 }).toBuffer();
            ext = '.webp';
          } else if (metadata.width && metadata.width > 2400) {
            // Resize gigantic images down to 2400px max width/height for fast loading
            finalBuffer = await image.resize({ width: 2400, height: 2400, fit: 'inside', withoutEnlargement: true }).toBuffer();
          }
        } catch (sharpErr) {
          console.warn('Sharp image processing notice (using original buffer):', sharpErr.message);
        }
      }
      if (!ext) ext = '.jpg';
    } else {
      if (!ext) ext = mime.includes('webm') ? '.webm' : (mime.includes('mov') || mime.includes('quicktime') ? '.mov' : '.mp4');
    }

    const safeBaseName = path.basename(originalName, path.extname(originalName)).replace(/[^a-zA-Z0-9_-]/g, '_').substring(0, 40) || 'media';
    const uniqueFilename = `${Date.now()}_${Math.random().toString(36).substring(2, 8)}_${safeBaseName}${ext}`;
    const targetPath = path.join(uploadsDir, uniqueFilename);

    await fsp.writeFile(targetPath, finalBuffer);

    let coverUrl = '';
    if (isVideo) {
      coverUrl = await generateVideoCover(targetPath, uniqueFilename);
    }

    const publicUrl = `/uploads/tripline/${uniqueFilename}`;
    return res.json({
      success: true,
      url: publicUrl,
      coverUrl: coverUrl,
      poster: coverUrl,
      filename: uniqueFilename,
      type: isVideo ? 'video' : 'image',
      mimeType: isVideo ? (mime || 'video/mp4') : (ext === '.webp' ? 'image/webp' : (ext === '.png' ? 'image/png' : 'image/jpeg')),
      size: finalBuffer.length
    });
  } catch (err) {
    console.error('Binary upload error:', err);
    return res.status(500).json({ success: false, error: err.message || 'Failed to upload file' });
  }
});

// High-speed multi-file batch upload endpoint
app.post('/api/upload-files', upload.array('files', 20), async (req, res) => {
  try {
    const files = req.files || [];
    if (!files.length) {
      return res.status(400).json({ success: false, error: 'No files received' });
    }

    const results = await Promise.all(files.map(async (f) => {
      const originalName = f.originalname || 'media';
      const mime = (f.mimetype || '').toLowerCase();
      const isVideo = mime.startsWith('video') || /\.(mp4|webm|mov|ogg|mkv|avi|3gp|m4v)$/i.test(originalName);

      let finalBuffer = f.buffer;
      let ext = path.extname(originalName).toLowerCase();

      if (!isVideo) {
        const isStandardWebImage = (ext === '.jpg' || ext === '.jpeg' || ext === '.png' || ext === '.webp') && f.buffer.length <= 3 * 1024 * 1024;
        if (!isStandardWebImage) {
          try {
            const image = sharp(f.buffer).rotate();
            const metadata = await image.metadata();
            if (metadata.format === 'heif' || metadata.format === 'heic' || metadata.format === 'tiff' || !ext || ext === '.heic' || ext === '.heif') {
              finalBuffer = await image.webp({ quality: 85 }).toBuffer();
              ext = '.webp';
            } else if (metadata.width && metadata.width > 2000) {
              finalBuffer = await image.resize({ width: 2000, height: 2000, fit: 'inside', withoutEnlargement: true }).toBuffer();
            }
          } catch(e) {}
        }
        if (!ext) ext = '.jpg';
      } else {
        if (!ext) ext = mime.includes('webm') ? '.webm' : (mime.includes('mov') || mime.includes('quicktime') ? '.mov' : '.mp4');
      }

      const safeBaseName = path.basename(originalName, path.extname(originalName)).replace(/[^a-zA-Z0-9_-]/g, '_').substring(0, 40) || 'media';
      const uniqueFilename = `${Date.now()}_${Math.random().toString(36).substring(2, 8)}_${safeBaseName}${ext}`;
      const targetPath = path.join(uploadsDir, uniqueFilename);
      await fsp.writeFile(targetPath, finalBuffer);

      let coverUrl = '';
      if (isVideo) {
        coverUrl = await generateVideoCover(targetPath, uniqueFilename);
      }

      return {
        success: true,
        url: `/uploads/tripline/${uniqueFilename}`,
        coverUrl: coverUrl,
        poster: coverUrl,
        filename: uniqueFilename,
        type: isVideo ? 'video' : 'image',
        size: finalBuffer.length
      };
    }));

    return res.json({ success: true, files: results });
  } catch(err) {
    console.error('Batch upload error:', err);
    return res.status(500).json({ success: false, error: err.message || 'Failed to upload files' });
  }
});

// Robust endpoint to handle upload of any photo and playable video
app.post('/api/upload', async (req, res) => {
  try {
    const { filename = 'media', mimeType = '', data = '', mediaType = '' } = req.body || {};
    if (!data) {
      return res.status(400).json({ success: false, error: 'No media data provided' });
    }

    let cleanBase64 = data;
    let detectedMime = mimeType;
    if (typeof data === 'string' && data.includes(';base64,')) {
      const parts = data.split(';base64,');
      cleanBase64 = parts[1];
      if (!detectedMime) {
        detectedMime = parts[0].replace('data:', '');
      }
    }

    const buffer = Buffer.from(cleanBase64, 'base64');
    const isVideo = (mediaType === 'video') ||
                    (detectedMime && detectedMime.startsWith('video')) ||
                    /\.(mp4|webm|mov|ogg|mkv|avi|3gp|m4v)$/i.test(filename);

    let ext = path.extname(filename).toLowerCase();
    if (!ext) {
      if (isVideo) {
        if (detectedMime.includes('webm')) ext = '.webm';
        else if (detectedMime.includes('quicktime') || detectedMime.includes('mov')) ext = '.mov';
        else ext = '.mp4';
      } else {
        if (detectedMime.includes('png')) ext = '.png';
        else if (detectedMime.includes('webp')) ext = '.webp';
        else if (detectedMime.includes('gif')) ext = '.gif';
        else if (detectedMime.includes('svg')) ext = '.svg';
        else ext = '.jpg';
      }
    }

    const safeBaseName = path.basename(filename, ext).replace(/[^a-zA-Z0-9_-]/g, '_').substring(0, 40) || 'media';
    const uniqueFilename = `${Date.now()}_${Math.random().toString(36).substring(2, 8)}_${safeBaseName}${ext}`;
    const targetPath = path.join(uploadsDir, uniqueFilename);

    await fsp.writeFile(targetPath, buffer);

    let coverUrl = '';
    if (isVideo) {
      coverUrl = await generateVideoCover(targetPath, uniqueFilename);
    }

    const publicUrl = `/uploads/tripline/${uniqueFilename}`;
    return res.json({
      success: true,
      url: publicUrl,
      coverUrl: coverUrl,
      poster: coverUrl,
      filename: uniqueFilename,
      type: isVideo ? 'video' : 'image',
      mimeType: detectedMime || (isVideo ? 'video/mp4' : 'image/jpeg'),
      size: buffer.length
    });
  } catch (err) {
    console.error('Upload error:', err);
    return res.status(500).json({ success: false, error: err.message || 'Failed to upload file' });
  }
});

// Batch media upload endpoint for multi-media tripline experiences
app.post('/api/upload-batch', async (req, res) => {
  try {
    const { items = [] } = req.body || {};
    if (!Array.isArray(items) || !items.length) {
      return res.status(400).json({ success: false, error: 'No items provided' });
    }

    const results = [];
    for (const item of items) {
      const { filename = 'media', mimeType = '', data = '', mediaType = '' } = item;
      if (!data) continue;

      let cleanBase64 = data;
      let detectedMime = mimeType;
      if (typeof data === 'string' && data.includes(';base64,')) {
        const parts = data.split(';base64,');
        cleanBase64 = parts[1];
        if (!detectedMime) detectedMime = parts[0].replace('data:', '');
      }

      const buffer = Buffer.from(cleanBase64, 'base64');
      const isVideo = (mediaType === 'video') ||
                      (detectedMime && detectedMime.startsWith('video')) ||
                      /\.(mp4|webm|mov|ogg|mkv|avi|3gp|m4v)$/i.test(filename);

      let ext = path.extname(filename).toLowerCase();
      if (!ext) {
        if (isVideo) {
          if (detectedMime.includes('webm')) ext = '.webm';
          else if (detectedMime.includes('quicktime') || detectedMime.includes('mov')) ext = '.mov';
          else ext = '.mp4';
        } else {
          if (detectedMime.includes('png')) ext = '.png';
          else if (detectedMime.includes('webp')) ext = '.webp';
          else if (detectedMime.includes('gif')) ext = '.gif';
          else if (detectedMime.includes('svg')) ext = '.svg';
          else ext = '.jpg';
        }
      }

      const safeBaseName = path.basename(filename, ext).replace(/[^a-zA-Z0-9_-]/g, '_').substring(0, 40) || 'media';
      const uniqueFilename = `${Date.now()}_${Math.random().toString(36).substring(2, 8)}_${safeBaseName}${ext}`;
      const targetPath = path.join(uploadsDir, uniqueFilename);

      await fsp.writeFile(targetPath, buffer);

      results.push({
        success: true,
        url: `/uploads/tripline/${uniqueFilename}`,
        filename: uniqueFilename,
        type: isVideo ? 'video' : 'image',
        mimeType: detectedMime || (isVideo ? 'video/mp4' : 'image/jpeg'),
        size: buffer.length
      });
    }

    return res.json({ success: true, results });
  } catch (err) {
    console.error('Batch upload error:', err);
    return res.status(500).json({ success: false, error: err.message || 'Batch upload failed' });
  }
});

// ============================================================================
// PROVIDER-OWNED SERVICES & DAILY AVAILABILITY RBAC ENGINE
// Enforces strict backend authorization:
// - Provider A can NEVER see or modify Provider B's services or menus
// - Only Admin (jacksonloshilari7@gmail.com) can review/approve services
// - Daily Menu & Availability updates are date-aware and preserve Approved status
// ============================================================================
const servicesFilePath = path.join(__dirname, 'data', 'services.json');
let cachedServicesList = null;
let servicesWriteChain = Promise.resolve();
let servicesHydratedFromFirestore = false;
let servicesHydrationPromise = null;
const deletedServiceIds = new Set();
let lastServicesHydratedAt = 0;

function normalizeTimestampLikeValue(val) {
  if (val === null || val === undefined) return val;
  if (Array.isArray(val)) {
    return val.map(item => normalizeTimestampLikeValue(item));
  }
  if (typeof val === 'object') {
    if (val._methodName === 'serverTimestamp') return new Date().toISOString();
    if (typeof val.seconds === 'number' && Object.keys(val).length <= 3) {
      return new Date(val.seconds * 1000).toISOString();
    }
    const nested = {};
    for (const [nk, nv] of Object.entries(val)) {
      if (nv === undefined || typeof nv === 'function') continue;
      nested[nk] = normalizeTimestampLikeValue(nv);
    }
    return nested;
  }
  return val;
}

function cleanMediaArray(arr) {
  if (!Array.isArray(arr)) return [];
  return arr.filter(u => typeof u === 'string' && u.trim() && !u.trim().startsWith('blob:'));
}

function sanitizeServiceObject(svc) {
  if (!svc || typeof svc !== 'object') return {};
  const clean = {};
  for (const [k, v] of Object.entries(svc)) {
    if (k === 'firestoreSynced' || k === '_uploadPromise' || k === '_inFlightUploadPromise' || v === undefined || typeof v === 'function') continue;
    if (k === 'images' || k === 'videos') {
      clean[k] = cleanMediaArray(v);
      continue;
    }
    clean[k] = normalizeTimestampLikeValue(v);
  }
  if (clean.id !== undefined) clean.id = String(clean.id);
  return clean;
}

function getSvcTimeMs(svc) {
  if (!svc) return 0;
  const raw = svc.updatedAt || svc.approvedAt || svc.createdAt;
  if (!raw) return 0;
  if (typeof raw === 'object' && typeof raw.seconds === 'number') return raw.seconds * 1000;
  const ms = new Date(raw).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

function isCompleteServiceRecord(s) {
  return Boolean(s && typeof s === 'object' && String(s.name || '').trim() && String(s.type || '').trim());
}

function mergeServicePreservingCoreFields(older, newer, idStr) {
  const merged = { ...(older || {}), ...(newer || {}), id: String(idStr) };
  const textCoreFields = ['name', 'type', 'place', 'providerId', 'providerEmail', 'phone'];
  for (const field of textCoreFields) {
    const newVal = newer && newer[field];
    const oldVal = older && older[field];
    if ((!newVal || !String(newVal).trim()) && oldVal && String(oldVal).trim()) {
      merged[field] = oldVal;
    }
  }
  if ((merged.price === undefined || merged.price === null || merged.price === '') &&
      older && older.price !== undefined && older.price !== null && older.price !== '') {
    merged.price = older.price;
  }
  for (const arrField of ['images', 'videos']) {
    const newArr = Array.isArray(newer?.[arrField]) ? newer[arrField].filter(Boolean) : [];
    const oldArr = Array.isArray(older?.[arrField]) ? older[arrField].filter(Boolean) : [];
    if (newArr.length === 0 && oldArr.length > 0) {
      merged[arrField] = oldArr;
    }
  }
  return merged;
}

function mergeHydratedServices(localList = [], cloudList = []) {
  const map = new Map();
  for (const item of localList) {
    if (!item || !item.id) continue;
    const idStr = String(item.id);
    if (deletedServiceIds.has(idStr)) continue;
    const clean = sanitizeServiceObject({ ...item, id: idStr });
    if (!isCompleteServiceRecord(clean)) continue;
    map.set(idStr, clean);
  }
  for (const item of cloudList) {
    if (!item || !item.id) continue;
    const idStr = String(item.id);
    if (deletedServiceIds.has(idStr)) continue;
    const clean = sanitizeServiceObject({ ...item, id: idStr });
    const existing = map.get(idStr);
    if (!existing) {
      if (!isCompleteServiceRecord(clean)) continue;
      map.set(idStr, clean);
    } else if (getSvcTimeMs(clean) >= getSvcTimeMs(existing)) {
      map.set(idStr, mergeServicePreservingCoreFields(existing, clean, idStr));
    } else {
      map.set(idStr, mergeServicePreservingCoreFields(clean, existing, idStr));
    }
  }
  return Array.from(map.values());
}

async function hydrateServicesFromFirestoreRest(force = false) {
  if (servicesHydrationPromise && !force) return servicesHydrationPromise;
  servicesHydrationPromise = (async () => {
    try {
      const docs = [];
      let pageToken = '';
      let pages = 0;
      do {
        const url = `https://firestore.googleapis.com/v1/projects/tripbna/databases/(default)/documents/services?pageSize=100${pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : ''}`;
        const resp = await fetch(url, { signal: AbortSignal.timeout(12000) });
        if (!resp.ok) {
          console.warn(`Firestore REST list notice (${resp.status})`);
          break;
        }
        const data = await resp.json();
        if (Array.isArray(data.documents)) {
          for (const d of data.documents) {
            const parsed = parseFirestoreDoc(d);
            if (parsed && parsed.id) docs.push(parsed);
          }
        }
        pageToken = data.nextPageToken || '';
        pages++;
      } while (pageToken && pages < 10);

      if (docs.length > 0) {
        const currentLocal = Array.isArray(cachedServicesList) ? cachedServicesList : [];
        const merged = mergeHydratedServices(currentLocal, docs);
        servicesHydratedFromFirestore = true;
        lastServicesHydratedAt = Date.now();
        await saveServicesData(merged);
        return merged;
      }
    } catch (err) {
      console.warn('Firestore REST hydration notice:', err?.message || err);
    } finally {
      servicesHydrationPromise = null;
    }
    return cachedServicesList || [];
  })();
  return servicesHydrationPromise;
}

async function loadServicesData() {
  if (!Array.isArray(cachedServicesList)) {
    try {
      if (fs.existsSync(servicesFilePath)) {
        const raw = await fsp.readFile(servicesFilePath, 'utf8');
        const parsed = JSON.parse(raw);
        cachedServicesList = Array.isArray(parsed) ? parsed : [];
      } else {
        cachedServicesList = [];
      }
    } catch (e) {
      console.warn('Error reading data/services.json:', e.message);
      cachedServicesList = [];
    }
  }
  const staleMs = Date.now() - lastServicesHydratedAt;
  if (!servicesHydratedFromFirestore) {
    // Wait up to 4.5s for initial Firestore hydration when local cache is empty so /api/services/public returns real services immediately
    if (cachedServicesList.length === 0) {
      await raceWithTimeout(hydrateServicesFromFirestoreRest(), 4500);
    } else {
      hydrateServicesFromFirestoreRest().catch(() => {});
      servicesHydratedFromFirestore = true;
      lastServicesHydratedAt = Date.now();
    }
  } else if (staleMs > 60 * 1000) {
    // Keep server cache fresh with Firestore without blocking the request
    lastServicesHydratedAt = Date.now();
    hydrateServicesFromFirestoreRest().catch(() => {});
  }
  return cachedServicesList;
}

async function saveServicesData(list) {
  cachedServicesList = Array.isArray(list) ? list : [];
  const payload = JSON.stringify(cachedServicesList);
  servicesWriteChain = servicesWriteChain.then(async () => {
    try {
      const dir = path.dirname(servicesFilePath);
      if (!fs.existsSync(dir)) {
        await fsp.mkdir(dir, { recursive: true });
      }
      await fsp.writeFile(servicesFilePath, payload, 'utf8');
      return true;
    } catch (e) {
      console.error('Error saving data/services.json:', e);
      return false;
    }
  });
  return servicesWriteChain;
}

function raceWithTimeout(promise, ms = 1000) {
  return Promise.race([
    promise.catch(() => false),
    new Promise((resolve) => setTimeout(() => resolve('timeout'), ms))
  ]);
}

const verifiedTokenCache = new Map();

function getBearerToken(req) {
  const authHeader = req.headers.authorization || req.headers.Authorization || '';
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  return '';
}

async function verifyFirebaseToken(req) {
  const token = getBearerToken(req);
  if (!token || token.startsWith('token_')) return null;

  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const cached = verifiedTokenCache.get(tokenHash);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.user;
  }

  try {
    const resp = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${FIREBASE_API_KEY}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: token }),
      signal: AbortSignal.timeout(6000)
    });
    const data = await resp.json();
    const u = data?.users?.[0];
    if (!resp.ok || !u || !u.localId || !u.email) {
      console.warn('Firebase token lookup rejected:', data?.error?.message || `HTTP ${resp.status}`);
      return null;
    }
    const cleanEmail = String(u.email).toLowerCase().trim();
    const verifiedUser = {
      userId: String(u.localId).trim(),
      userEmail: cleanEmail,
      displayName: u.displayName || cleanEmail.split('@')[0],
      isAdmin: cleanEmail === 'jacksonloshilari7@gmail.com'
    };
    verifiedTokenCache.set(tokenHash, {
      user: verifiedUser,
      expiresAt: Date.now() + 5 * 60 * 1000
    });
    return verifiedUser;
  } catch (err) {
    console.warn('Token verification error:', err?.message || err);
    return null;
  }
}

function isServiceOwnedByUser(svc, authUser) {
  if (!svc || !authUser) return false;
  if (authUser.isAdmin) return true;
  const sOwnerId = String(svc.providerId || svc.ownerId || svc.userId || '').trim();
  const sEmail = String(svc.providerEmail || svc.ownerEmail || svc.email || '').toLowerCase().trim();
  return (authUser.userId && sOwnerId === authUser.userId) ||
         (authUser.userEmail && sEmail === authUser.userEmail);
}

// 1. GET /api/provider/services — Returns ONLY services owned by the authenticated provider (or all for Admin)
app.get('/api/provider/services', async (req, res) => {
  try {
    const authUser = await verifyFirebaseToken(req);
    if (!authUser) {
      return res.status(401).json({ success: false, error: 'Authentication required. Please log in with your email and password.' });
    }

    const { status, type, pillar } = req.query;
    const services = await loadServicesData();

    let filtered = (authUser.isAdmin
      ? services
      : services.filter(s => isServiceOwnedByUser(s, authUser)))
      .filter(isCompleteServiceRecord);

    if (status) {
      filtered = filtered.filter(s => String(s.status).toLowerCase() === String(status).toLowerCase());
    }

    const checkType = type || pillar;
    if (checkType && checkType !== 'all') {
      filtered = filtered.filter(s => String(s.type).toLowerCase() === String(checkType).toLowerCase());
    }

    return res.json({ success: true, count: filtered.length, services: filtered });
  } catch (err) {
    console.error('GET /api/provider/services error:', err);
    return res.status(500).json({ success: false, error: 'Failed to retrieve provider services' });
  }
});

// 2. GET /api/services/public — Returns only Approved services with date-aware availability for travelers
app.get('/api/services/public', async (req, res) => {
  try {
    const { type, place } = req.query;
    const services = await loadServicesData();
    let approved = services.filter(s => isCompleteServiceRecord(s) && String(s.status).toLowerCase() === 'approved');

    if (type && type !== 'all') {
      approved = approved.filter(s => String(s.type).toLowerCase() === String(type).toLowerCase());
    }
    if (place) {
      approved = approved.filter(s => (s.place || '').toLowerCase().includes(place.toLowerCase()));
    }

    return res.json({ success: true, services: approved });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Failed to load public services' });
  }
});

function toFirestoreValue(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return { doubleValue: 0 };
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (typeof val === 'string') return { stringValue: val };
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map(v => toFirestoreValue(v)) } };
  }
  if (typeof val === 'object') {
    const fields = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) fields[k] = toFirestoreValue(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

function fromFirestoreValue(v) {
  if (!v || typeof v !== 'object') return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('booleanValue' in v) return Boolean(v.booleanValue);
  if ('timestampValue' in v) return v.timestampValue;
  if ('nullValue' in v) return null;
  if ('arrayValue' in v) return Array.isArray(v.arrayValue?.values) ? v.arrayValue.values.map(fromFirestoreValue) : [];
  if ('mapValue' in v) {
    const obj = {};
    const fields = v.mapValue?.fields || {};
    for (const [k, fv] of Object.entries(fields)) {
      obj[k] = fromFirestoreValue(fv);
    }
    return obj;
  }
  return null;
}

function parseFirestoreDoc(fsDoc, fallbackId) {
  const fields = fsDoc && fsDoc.fields ? fsDoc.fields : {};
  const parsed = {};
  for (const [k, fv] of Object.entries(fields)) {
    parsed[k] = fromFirestoreValue(fv);
  }
  const pathDocId = fsDoc?.name ? fsDoc.name.split('/').pop() : '';
  parsed.id = pathDocId || (parsed.id ? String(parsed.id) : String(fallbackId || ''));
  return parsed;
}

async function syncServiceToFirestoreRest(serviceObj, bearerToken, fieldPaths = null) {
  if (!serviceObj || !serviceObj.id || !bearerToken) return false;
  const docId = String(serviceObj.id);
  const sanitized = sanitizeServiceObject(serviceObj);
  if (!isCompleteServiceRecord(sanitized)) {
    console.warn(`Firestore REST sync skipped for incomplete service stub ${docId}`);
    return false;
  }

  const baseUrl = `https://firestore.googleapis.com/v1/projects/tripbna/databases/(default)/documents/services/${encodeURIComponent(docId)}`;

  const sendPatch = async (useMask) => {
    const fields = {};
    if (useMask) {
      for (const fp of fieldPaths) {
        if (!fp || fp === 'id') continue;
        if (Object.prototype.hasOwnProperty.call(sanitized, fp) && sanitized[fp] !== undefined) {
          fields[fp] = toFirestoreValue(sanitized[fp]);
        } else {
          fields[fp] = { nullValue: null };
        }
      }
    } else {
      for (const [k, v] of Object.entries(sanitized)) {
        if (k === 'id' || v === undefined) continue;
        fields[k] = toFirestoreValue(v);
      }
    }

    const maskParams = useMask
      ? fieldPaths.filter(fp => fp && fp !== 'id').map(fp => `updateMask.fieldPaths=${encodeURIComponent(fp)}`)
      : [];
    // Never let a masked PATCH create an empty stub document in Firestore
    if (useMask) maskParams.push('currentDocument.exists=true');
    const url = baseUrl + (maskParams.length ? '?' + maskParams.join('&') : '');
    const bodyStr = JSON.stringify({ fields });
    const timeoutMs = useMask ? 8000 : 12000;

    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const resp = await fetch(url, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${bearerToken}`
          },
          body: bodyStr,
          signal: AbortSignal.timeout(timeoutMs)
        });
        if (resp.ok) return { ok: true, missingDoc: false };
        if ((resp.status === 429 || resp.status >= 500) && attempt < 2) {
          await new Promise(r => setTimeout(r, 350));
          continue;
        }
        const errText = await resp.text().catch(() => '');
        const isMissingDoc = useMask && (
          resp.status === 404 ||
          (resp.status === 400 && /NOT_FOUND|FAILED_PRECONDITION|No document to update|currentDocument/i.test(errText))
        );
        if (isMissingDoc) {
          return { ok: false, missingDoc: true };
        }
        console.warn(`Firestore REST PATCH notice (${resp.status}) for ${docId}:`, errText.slice(0, 300));
        return { ok: false, missingDoc: false };
      } catch (err) {
        const isTimeoutOrAbort = err?.name === 'TimeoutError' || err?.name === 'AbortError' || /timeout|aborted/i.test(String(err?.message || ''));
        if (isTimeoutOrAbort && attempt < 2) {
          await new Promise(r => setTimeout(r, 350));
          continue;
        }
        console.warn(`Firestore REST sync notice for ${docId} (${isTimeoutOrAbort ? 'timeout after retry' : (err?.message || err)})`);
        return { ok: false, missingDoc: false };
      }
    }
    return { ok: false, missingDoc: false };
  };

  const useMask = Array.isArray(fieldPaths) && fieldPaths.length > 0;
  const result = await sendPatch(useMask);
  if (result.ok) return true;
  if (useMask && result.missingDoc) {
    // Document does not exist in Firestore yet — safely write the full complete document instead of a stub
    const fullResult = await sendPatch(false);
    return fullResult.ok;
  }
  return false;
}

async function deleteServiceFromFirestoreRest(docId, bearerToken) {
  if (!docId || !bearerToken) return false;
  try {
    const url = `https://firestore.googleapis.com/v1/projects/tripbna/databases/(default)/documents/services/${encodeURIComponent(String(docId))}`;
    const resp = await fetch(url, {
      method: 'DELETE',
      headers: { 'Authorization': `Bearer ${bearerToken}` },
      signal: AbortSignal.timeout(4000)
    });
    return resp.ok || resp.status === 404;
  } catch (err) {
    return false;
  }
}

// 3. POST /api/provider/services — Submit a new service (initially Pending admin approval unless Admin)
app.post('/api/provider/services', async (req, res) => {
  try {
    const authUser = await verifyFirebaseToken(req);
    if (!authUser) {
      return res.status(401).json({ success: false, error: 'Authentication required to submit a service.' });
    }

    const payload = sanitizeServiceObject({ ...(req.body || {}) });
    const firestoreSynced = Boolean(req.body?.firestoreSynced);

    if (!payload.name || !payload.type) {
      return res.status(400).json({ success: false, error: 'Service name and type are required.' });
    }

    const services = await loadServicesData();
    const svcId = String(payload.id || `svc_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`);
    deletedServiceIds.delete(svcId);
    const resolvedProviderId = authUser.isAdmin ? (payload.providerId || authUser.userId) : authUser.userId;
    const resolvedProviderEmail = authUser.isAdmin ? (payload.providerEmail || authUser.userEmail) : authUser.userEmail;
    const nowIso = new Date().toISOString();
    const newService = {
      ...payload,
      currency: payload.currency || (payload.type === 'Accommodation' ? 'USD' : 'TZS'),
      id: svcId,
      providerId: resolvedProviderId,
      ownerId: resolvedProviderId,
      providerEmail: resolvedProviderEmail,
      ownerEmail: resolvedProviderEmail,
      providerName: payload.providerName || payload.companyName || authUser.displayName || 'Verified Provider',
      // Always Pending on submission unless created by Platform Admin
      status: authUser.isAdmin ? (payload.status || 'Approved') : 'Pending',
      createdAt: (typeof payload.createdAt === 'string' && payload.createdAt) ? payload.createdAt : nowIso,
      updatedAt: nowIso
    };

    if (newService.status === 'Approved' && !newService.approvedAt) {
      newService.approvedAt = nowIso;
    }

    const existingIdx = services.findIndex(s => String(s.id) === svcId);
    if (existingIdx !== -1) {
      services[existingIdx] = { ...services[existingIdx], ...newService };
    } else {
      services.unshift(newService);
    }
    await saveServicesData(services);

    const bearerToken = getBearerToken(req);
    let cloudSynced = firestoreSynced;
    if (!firestoreSynced && bearerToken) {
      const syncRes = await raceWithTimeout(syncServiceToFirestoreRest(newService, bearerToken), 3500);
      cloudSynced = syncRes === true;
    }

    return res.json({ success: true, service: newService, cloudSynced });
  } catch (err) {
    console.error('POST /api/provider/services error:', err);
    return res.status(500).json({ success: false, error: 'Failed to create service' });
  }
});

// 3b. PUT /api/provider/services/:id — Update service details
// Vital/big things (business name, location, category/type, company) require Admin approval first!
app.put('/api/provider/services/:id', async (req, res) => {
  try {
    const authUser = await verifyFirebaseToken(req);
    if (!authUser) {
      return res.status(401).json({ success: false, error: 'Authentication required to update a service.' });
    }

    const { id } = req.params;
    const updates = sanitizeServiceObject({ ...(req.body || {}) });
    const firestoreSynced = Boolean(req.body?.firestoreSynced);
    delete updates.id;
    delete updates.providerId;
    delete updates.providerEmail;
    delete updates.ownerId;
    delete updates.ownerEmail;
    if (!authUser.isAdmin) {
      delete updates.status;
    }

    const services = await loadServicesData();
    let idx = services.findIndex(s => String(s.id) === String(id));
    if (idx === -1) {
      // Hydrate from Firestore REST if service exists only in Firestore
      try {
        const bearerToken = getBearerToken(req);
        const fsResp = await fetch(`https://firestore.googleapis.com/v1/projects/tripbna/databases/(default)/documents/services/${encodeURIComponent(id)}`, {
          headers: bearerToken ? { 'Authorization': `Bearer ${bearerToken}` } : {},
          signal: AbortSignal.timeout(8000)
        });
        if (fsResp.ok) {
          const fsDoc = await fsResp.json();
          const fsSvc = parseFirestoreDoc(fsDoc, id);
          if (!isServiceOwnedByUser(fsSvc, authUser)) {
            return res.status(403).json({ success: false, error: 'Access Denied: You do not own this service listing.' });
          }
          services.unshift(fsSvc);
          idx = 0;
        }
      } catch (fsErr) {}
    }

    if (idx === -1) {
      return res.status(404).json({ success: false, error: 'Service not found.' });
    }

    const svc = services[idx];
    if (!isServiceOwnedByUser(svc, authUser)) {
      return res.status(403).json({ success: false, error: 'Access Denied: You do not own this service listing.' });
    }

    // Detect vital changes to big things (business name, location, category/type, company)
    const nameChanged = updates.name && updates.name.trim().toLowerCase() !== (svc.name || '').trim().toLowerCase();
    const placeChanged = updates.place && updates.place.trim().toLowerCase() !== (svc.place || '').trim().toLowerCase();
    const typeChanged = updates.type && updates.type.trim().toLowerCase() !== (svc.type || '').trim().toLowerCase();
    const companyChanged = updates.companyName && updates.companyName.trim().toLowerCase() !== (svc.companyName || svc.providerBusinessName || '').trim().toLowerCase();

    const isVitalChange = Boolean(nameChanged || placeChanged || typeChanged || companyChanged);

    Object.assign(svc, updates);
    svc.updatedAt = new Date().toISOString();

    if (!authUser.isAdmin && isVitalChange) {
      // Vital/big things require Platform Admin approval first!
      svc.status = 'Pending';
      svc.requiresAdminApproval = true;
      const changedList = [
        nameChanged ? 'Business Name' : '',
        placeChanged ? 'Location' : '',
        typeChanged ? 'Service Category' : '',
        companyChanged ? 'Company' : ''
      ].filter(Boolean).join(', ');
      svc.adminNotes = `Vital details updated by owner (${changedList}). Awaiting Platform Admin Jackson Loshilari approval.`;
    }

    services[idx] = svc;
    await saveServicesData(services);

    if (!firestoreSynced) {
      const bearerToken = getBearerToken(req);
      await raceWithTimeout(syncServiceToFirestoreRest(svc, bearerToken), 3000);
    }

    return res.json({
      success: true,
      service: svc,
      isPendingApproval: svc.status === 'Pending',
      message: svc.status === 'Pending'
        ? 'Vital details modified. Your listing has been submitted for Platform Admin review before going live.'
        : 'Service updated successfully!'
    });
  } catch (err) {
    console.error('PUT /api/provider/services/:id error:', err);
    return res.status(500).json({ success: false, error: 'Failed to update service' });
  }
});

// 3c. DELETE /api/provider/services/:id — Delete owned or admin-managed service
app.delete('/api/provider/services/:id', async (req, res) => {
  try {
    const authUser = await verifyFirebaseToken(req);
    if (!authUser) {
      return res.status(401).json({ success: false, error: 'Authentication required to delete a service.' });
    }

    const { id } = req.params;
    deletedServiceIds.add(String(id));
    const services = await loadServicesData();
    const idx = services.findIndex(s => String(s.id) === String(id));
    if (idx !== -1) {
      if (!isServiceOwnedByUser(services[idx], authUser)) {
        deletedServiceIds.delete(String(id));
        return res.status(403).json({ success: false, error: 'Access Denied: You do not own this service listing.' });
      }
      services.splice(idx, 1);
      await saveServicesData(services);
    }

    const bearerToken = getBearerToken(req);
    await raceWithTimeout(deleteServiceFromFirestoreRest(id, bearerToken), 800);

    return res.json({ success: true, id: String(id) });
  } catch (err) {
    console.error('DELETE /api/provider/services/:id error:', err);
    return res.status(500).json({ success: false, error: 'Failed to delete service' });
  }
});

// 4. PUT /api/provider/services/:id/menu — Food Provider Daily Menu Management (DATE-AWARE & STRICT OWNERSHIP)
app.put('/api/provider/services/:id/menu', async (req, res) => {
  try {
    const authUser = await verifyFirebaseToken(req);
    if (!authUser) {
      return res.status(401).json({ success: false, error: 'Authentication required to manage restaurant menus.' });
    }

    const { id } = req.params;
    const { menu, date, serviceSnapshot } = req.body || {};

    if (!menu || typeof menu !== 'object') {
      return res.status(400).json({ success: false, error: 'Invalid menu data provided.' });
    }

    const services = await loadServicesData();
    let idx = services.findIndex(s => String(s.id) === String(id));
    if (idx === -1) {
      // Verify against Cloud Firestore first so no attacker can spoof serviceSnapshot for an existing Firestore service
      let firestoreOwnedSvc = null;
      try {
        const bearerToken = getBearerToken(req);
        const fsResp = await fetch(`https://firestore.googleapis.com/v1/projects/tripbna/databases/(default)/documents/services/${encodeURIComponent(id)}`, {
          headers: bearerToken ? { 'Authorization': `Bearer ${bearerToken}` } : {}
        });
        if (fsResp.ok) {
          const fsDoc = await fsResp.json();
          const fields = fsDoc && fsDoc.fields ? fsDoc.fields : {};
          const strVal = (f) => (f && f.stringValue !== undefined ? f.stringValue : '');
          const numVal = (f) => (f && (f.doubleValue !== undefined ? Number(f.doubleValue) : (f.integerValue !== undefined ? Number(f.integerValue) : 0)));
          const fsSvc = {
            id: String(id),
            name: strVal(fields.name),
            type: strVal(fields.type) || 'Food',
            place: strVal(fields.place),
            price: numVal(fields.price),
            currency: strVal(fields.currency) || 'TZS',
            providerId: strVal(fields.providerId),
            ownerId: strVal(fields.ownerId),
            userId: strVal(fields.userId),
            providerEmail: strVal(fields.providerEmail),
            ownerEmail: strVal(fields.ownerEmail),
            providerName: strVal(fields.providerName),
            status: strVal(fields.status) || 'Pending'
          };
          if (!isServiceOwnedByUser(fsSvc, authUser)) {
            console.warn(`[SECURITY 403] Blocked spoofed menu edit attempt by ${authUser.userEmail} on Firestore service ${id}`);
            return res.status(403).json({ success: false, error: 'Access Denied: Only the Master Admin or exact owning Service Provider can edit this menu.' });
          }
          firestoreOwnedSvc = fsSvc;
        }
      } catch (fsLookupErr) {
        console.warn('Firestore REST ownership check notice:', fsLookupErr?.message || fsLookupErr);
      }

      if (firestoreOwnedSvc) {
        services.unshift(firestoreOwnedSvc);
        idx = 0;
      } else if (serviceSnapshot && typeof serviceSnapshot === 'object' && isServiceOwnedByUser(serviceSnapshot, authUser)) {
        const syncedSvc = {
          ...serviceSnapshot,
          id: String(id),
          currency: serviceSnapshot.currency || 'TZS',
          providerId: authUser.isAdmin ? (serviceSnapshot.providerId || authUser.userId) : authUser.userId,
          providerEmail: authUser.isAdmin ? (serviceSnapshot.providerEmail || authUser.userEmail) : authUser.userEmail,
          status: authUser.isAdmin ? (serviceSnapshot.status || 'Approved') : 'Pending'
        };
        services.unshift(syncedSvc);
        idx = 0;
      } else {
        return res.status(404).json({ success: false, error: 'Food service not found.' });
      }
    }

    const svc = services[idx];
    if (!isServiceOwnedByUser(svc, authUser)) {
      console.warn(`[SECURITY 403] Unauthorized menu edit attempt by ${authUser.userEmail} on service ${id}`);
      return res.status(403).json({ success: false, error: 'Access Denied: You do not own this food service. You can only manage your own restaurant menu.' });
    }

    const targetDate = (date || new Date().toISOString().split('T')[0]).trim();
    const normalizedMenu = {};
    Object.keys(menu).forEach(cat => {
      const arr = Array.isArray(menu[cat]) ? menu[cat] : [];
      normalizedMenu[cat] = arr.map(dish => ({
        ...dish,
        currency: dish?.currency || svc.currency || 'TZS',
        status: dish?.status || 'Approved',
        active: dish?.active !== false,
        isAvailable: dish?.isAvailable !== false && dish?.availability !== 'unavailable'
      }));
    });

    svc.dailyMenu = svc.dailyMenu || {};
    svc.dailyMenu[targetDate] = normalizedMenu;
    svc.todayMenu = normalizedMenu;
    svc.menu = normalizedMenu;
    svc.currency = svc.currency || serviceSnapshot?.currency || 'TZS';
    svc.currentMenuDate = targetDate;
    svc.menuUpdatedAt = new Date().toISOString();
    // Preserve existing approval status (Approved stays Approved without re-approval; Pending stays Pending until Admin approves)
    svc.status = svc.status || 'Pending';

    services[idx] = svc;
    await saveServicesData(services);
    const bearerToken = getBearerToken(req);
    await raceWithTimeout(
      syncServiceToFirestoreRest(svc, bearerToken, ['dailyMenu', 'todayMenu', 'menu', 'currency', 'currentMenuDate', 'menuUpdatedAt', 'status']),
      2500
    );

    return res.json({
      success: true,
      message: `Menu for ${targetDate} updated successfully!`,
      service: svc
    });
  } catch (err) {
    console.error('PUT /api/provider/services/:id/menu error:', err);
    return res.status(500).json({ success: false, error: 'Failed to update daily menu' });
  }
});

// Helper to verify or hydrate a service from Cloud Firestore / snapshot when missing from local cache
async function resolveOrVerifyProviderService(req, res, id, authUser, services, fallbackType, serviceSnapshot) {
  let idx = services.findIndex(s => String(s.id) === String(id));
  if (idx === -1) {
    let firestoreOwnedSvc = null;
    try {
      const bearerToken = getBearerToken(req);
      const fsResp = await fetch(`https://firestore.googleapis.com/v1/projects/tripbna/databases/(default)/documents/services/${encodeURIComponent(id)}`, {
        headers: bearerToken ? { 'Authorization': `Bearer ${bearerToken}` } : {}
      });
      if (fsResp.ok) {
        const fsDoc = await fsResp.json();
        const fields = fsDoc && fsDoc.fields ? fsDoc.fields : {};
        const strVal = (f) => (f && f.stringValue !== undefined ? f.stringValue : '');
        const numVal = (f) => (f && (f.doubleValue !== undefined ? Number(f.doubleValue) : (f.integerValue !== undefined ? Number(f.integerValue) : 0)));
        const fsSvc = {
          id: String(id),
          name: strVal(fields.name),
          type: strVal(fields.type) || fallbackType,
          place: strVal(fields.place),
          price: numVal(fields.price),
          currency: strVal(fields.currency) || 'TZS',
          providerId: strVal(fields.providerId),
          ownerId: strVal(fields.ownerId),
          userId: strVal(fields.userId),
          providerEmail: strVal(fields.providerEmail),
          ownerEmail: strVal(fields.ownerEmail),
          providerName: strVal(fields.providerName),
          status: strVal(fields.status) || 'Pending'
        };
        if (!isServiceOwnedByUser(fsSvc, authUser)) {
          res.status(403).json({ success: false, error: 'Access Denied: Only the Platform Admin or exact owning Service Provider can edit this service.' });
          return { handled: true };
        }
        firestoreOwnedSvc = fsSvc;
      }
    } catch (fsLookupErr) {
      console.warn('Firestore REST ownership check notice:', fsLookupErr?.message || fsLookupErr);
    }

    if (firestoreOwnedSvc) {
      services.unshift(firestoreOwnedSvc);
      idx = 0;
    } else if (serviceSnapshot && typeof serviceSnapshot === 'object' && isServiceOwnedByUser(serviceSnapshot, authUser)) {
      const syncedSvc = {
        ...serviceSnapshot,
        id: String(id),
        type: serviceSnapshot.type || fallbackType,
        currency: serviceSnapshot.currency || 'USD',
        providerId: authUser.isAdmin ? (serviceSnapshot.providerId || authUser.userId) : authUser.userId,
        providerEmail: authUser.isAdmin ? (serviceSnapshot.providerEmail || authUser.userEmail) : authUser.userEmail,
        status: authUser.isAdmin ? (serviceSnapshot.status || 'Approved') : 'Pending'
      };
      services.unshift(syncedSvc);
      idx = 0;
    } else {
      res.status(404).json({ success: false, error: `${fallbackType} service not found.` });
      return { handled: true };
    }
  }
  return { handled: false, idx };
}

// 5. PUT /api/provider/services/:id/accommodation-availability — Accommodation Provider Room Availability Management
app.put('/api/provider/services/:id/accommodation-availability', async (req, res) => {
  try {
    const authUser = await verifyFirebaseToken(req);
    if (!authUser) {
      return res.status(401).json({ success: false, error: 'Authentication required.' });
    }

    const { id } = req.params;
    const { availableRooms, date, isAvailable, vacancyReason, serviceSnapshot } = req.body || {};

    const services = await loadServicesData();
    const resolved = await resolveOrVerifyProviderService(req, res, id, authUser, services, 'Accommodation', serviceSnapshot);
    if (resolved.handled) return;
    const idx = resolved.idx;

    const svc = services[idx];
    if (!isServiceOwnedByUser(svc, authUser)) {
      return res.status(403).json({ success: false, error: 'Access Denied: You do not own this accommodation service.' });
    }

    const targetDate = (date || new Date().toISOString().split('T')[0]).trim();
    const svcCurrency = svc.currency || serviceSnapshot?.currency || 'USD';

    if (Array.isArray(availableRooms)) {
      svc.availableRooms = availableRooms.map(rm => ({
        ...rm,
        currency: rm?.currency || svcCurrency
      }));
    }
    if (typeof isAvailable === 'boolean') {
      svc.isAvailable = isAvailable;
    }
    if (vacancyReason) {
      svc.vacancyReason = vacancyReason;
    }
    svc.currency = svcCurrency;
    svc.availabilityDate = targetDate;
    svc.availabilityUpdatedAt = new Date().toISOString();
    svc.status = svc.status || 'Pending';

    services[idx] = svc;
    await saveServicesData(services);
    const bearerToken = getBearerToken(req);
    await raceWithTimeout(
      syncServiceToFirestoreRest(svc, bearerToken, ['availableRooms', 'isAvailable', 'vacancyReason', 'currency', 'availabilityDate', 'availabilityUpdatedAt', 'status']),
      2500
    );

    return res.json({
      success: true,
      message: `Accommodation availability for ${targetDate} updated successfully!`,
      service: svc
    });
  } catch (err) {
    console.error('PUT /api/provider/services/:id/accommodation-availability error:', err);
    return res.status(500).json({ success: false, error: 'Failed to update accommodation availability' });
  }
});

// 6. PUT /api/provider/services/:id/transport-availability — Transport Provider Fleet Availability Management
app.put('/api/provider/services/:id/transport-availability', async (req, res) => {
  try {
    const authUser = await verifyFirebaseToken(req);
    if (!authUser) {
      return res.status(401).json({ success: false, error: 'Authentication required.' });
    }

    const { id } = req.params;
    const { availableFleet, date, isAvailable, serviceSnapshot } = req.body || {};

    const services = await loadServicesData();
    const resolved = await resolveOrVerifyProviderService(req, res, id, authUser, services, 'Transport', serviceSnapshot);
    if (resolved.handled) return;
    const idx = resolved.idx;

    const svc = services[idx];
    if (!isServiceOwnedByUser(svc, authUser)) {
      return res.status(403).json({ success: false, error: 'Access Denied: You do not own this transport service.' });
    }

    const targetDate = (date || new Date().toISOString().split('T')[0]).trim();
    const svcCurrency = svc.currency || serviceSnapshot?.currency || 'USD';

    if (Array.isArray(availableFleet)) {
      svc.availableFleet = availableFleet.map(v => ({
        ...v,
        currency: v?.currency || svcCurrency
      }));
    }
    if (typeof isAvailable === 'boolean') {
      svc.isAvailable = isAvailable;
    }
    svc.currency = svcCurrency;
    svc.availabilityDate = targetDate;
    svc.availabilityUpdatedAt = new Date().toISOString();
    svc.status = svc.status || 'Pending';

    services[idx] = svc;
    await saveServicesData(services);
    const bearerToken = getBearerToken(req);
    await raceWithTimeout(
      syncServiceToFirestoreRest(svc, bearerToken, ['availableFleet', 'isAvailable', 'currency', 'availabilityDate', 'availabilityUpdatedAt', 'status']),
      2500
    );

    return res.json({
      success: true,
      message: `Transport fleet availability updated successfully!`,
      service: svc
    });
  } catch (err) {
    console.error('PUT /api/provider/services/:id/transport-availability error:', err);
    return res.status(500).json({ success: false, error: 'Failed to update transport availability' });
  }
});

// 7. POST /api/admin/services/:id/approve — Platform Admin Service Approval
app.post('/api/admin/services/:id/approve', async (req, res) => {
  try {
    const authUser = await verifyFirebaseToken(req);
    if (!authUser) {
      return res.status(401).json({ success: false, error: 'Authentication expired or missing. Please sign in again.', code: 'AUTH_REQUIRED' });
    }
    if (!authUser.isAdmin) {
      return res.status(403).json({ success: false, error: 'Access Denied: Only Platform Admin Jackson Loshilari can approve services.' });
    }

    const { id } = req.params;
    deletedServiceIds.delete(String(id));
    const { firestoreSynced = false, serviceSnapshot = null } = req.body || {};
    const services = await loadServicesData();
    let idx = services.findIndex(s => String(s.id) === String(id));
    if (idx === -1 && serviceSnapshot && typeof serviceSnapshot === 'object') {
      services.unshift(sanitizeServiceObject({ ...serviceSnapshot, id: String(id) }));
      idx = 0;
    }
    if (idx === -1) {
      try {
        const bearerToken = getBearerToken(req);
        const fsResp = await fetch(`https://firestore.googleapis.com/v1/projects/tripbna/databases/(default)/documents/services/${encodeURIComponent(id)}`, {
          headers: bearerToken ? { 'Authorization': `Bearer ${bearerToken}` } : {},
          signal: AbortSignal.timeout(8000)
        });
        if (fsResp.ok) {
          const fsDoc = await fsResp.json();
          services.unshift(sanitizeServiceObject(parseFirestoreDoc(fsDoc, id)));
          idx = 0;
        }
      } catch (e) {}
    }
    if (idx === -1) {
      return res.status(404).json({ success: false, error: 'Service not found.' });
    }

    if (serviceSnapshot && typeof serviceSnapshot === 'object') {
      services[idx] = sanitizeServiceObject(mergeServicePreservingCoreFields(services[idx], serviceSnapshot, String(id)));
    } else {
      services[idx] = sanitizeServiceObject(services[idx]);
    }
    if (!isCompleteServiceRecord(services[idx])) {
      return res.status(400).json({ success: false, error: 'Service details (name and type) are incomplete. Please re-submit this listing before approving.' });
    }
    services[idx].status = 'Approved';
    services[idx].approvedAt = new Date().toISOString();
    services[idx].updatedAt = services[idx].approvedAt;
    services[idx].approvedBy = authUser.userEmail;
    services[idx].createdByAdminExplicitly = true;
    delete services[idx].rejectionReason;

    await saveServicesData(services);
    if (!firestoreSynced) {
      const bearerToken = getBearerToken(req);
      await raceWithTimeout(
        syncServiceToFirestoreRest(services[idx], bearerToken, ['status', 'approvedAt', 'updatedAt', 'approvedBy', 'createdByAdminExplicitly', 'rejectionReason']),
        2500
      );
    }

    return res.json({ success: true, message: `Service "${services[idx].name}" is now Approved and live!`, service: services[idx] });
  } catch (err) {
    console.error('POST /api/admin/services/:id/approve error:', err);
    return res.status(500).json({ success: false, error: 'Failed to approve service' });
  }
});

// 8. POST /api/admin/services/:id/reject — Platform Admin Service Rejection with notes
app.post('/api/admin/services/:id/reject', async (req, res) => {
  try {
    const authUser = await verifyFirebaseToken(req);
    if (!authUser) {
      return res.status(401).json({ success: false, error: 'Authentication expired or missing. Please sign in again.', code: 'AUTH_REQUIRED' });
    }
    if (!authUser.isAdmin) {
      return res.status(403).json({ success: false, error: 'Access Denied: Only Platform Admin Jackson Loshilari can reject services.' });
    }

    const { id } = req.params;
    const { reason = 'Needs Revision', status = 'Needs Revision', firestoreSynced = false, serviceSnapshot = null } = req.body || {};
    const services = await loadServicesData();
    let idx = services.findIndex(s => String(s.id) === String(id));
    if (idx === -1 && serviceSnapshot && typeof serviceSnapshot === 'object') {
      services.unshift(sanitizeServiceObject({ ...serviceSnapshot, id: String(id) }));
      idx = 0;
    }
    if (idx === -1) {
      try {
        const bearerToken = getBearerToken(req);
        const fsResp = await fetch(`https://firestore.googleapis.com/v1/projects/tripbna/databases/(default)/documents/services/${encodeURIComponent(id)}`, {
          headers: bearerToken ? { 'Authorization': `Bearer ${bearerToken}` } : {},
          signal: AbortSignal.timeout(8000)
        });
        if (fsResp.ok) {
          const fsDoc = await fsResp.json();
          services.unshift(sanitizeServiceObject(parseFirestoreDoc(fsDoc, id)));
          idx = 0;
        }
      } catch (e) {}
    }
    if (idx === -1) {
      return res.status(404).json({ success: false, error: 'Service not found.' });
    }

    if (serviceSnapshot && typeof serviceSnapshot === 'object') {
      services[idx] = sanitizeServiceObject(mergeServicePreservingCoreFields(services[idx], serviceSnapshot, String(id)));
    } else {
      services[idx] = sanitizeServiceObject(services[idx]);
    }
    if (!isCompleteServiceRecord(services[idx])) {
      return res.status(400).json({ success: false, error: 'Service details (name and type) are incomplete.' });
    }
    services[idx].status = status;
    if (status === 'Suspended') {
      services[idx].suspensionReason = reason;
    } else {
      services[idx].rejectionReason = reason;
    }
    services[idx].rejectedAt = new Date().toISOString();
    services[idx].updatedAt = services[idx].rejectedAt;
    services[idx].reviewedBy = authUser.userEmail;

    await saveServicesData(services);
    if (!firestoreSynced) {
      const bearerToken = getBearerToken(req);
      const rejectMask = status === 'Suspended'
        ? ['status', 'suspensionReason', 'rejectedAt', 'updatedAt', 'reviewedBy']
        : ['status', 'rejectionReason', 'rejectedAt', 'updatedAt', 'reviewedBy'];
      await raceWithTimeout(syncServiceToFirestoreRest(services[idx], bearerToken, rejectMask), 2500);
    }

    return res.json({ success: true, message: `Service "${services[idx].name}" marked as ${status}.`, service: services[idx] });
  } catch (err) {
    console.error('POST /api/admin/services/:id/reject error:', err);
    return res.status(500).json({ success: false, error: 'Failed to reject service' });
  }
});

// Special headers for Service Worker and Web Manifest
app.get('/sw.js', (req, res) => {
  res.setHeader('Service-Worker-Allowed', '/');
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(__dirname, 'sw.js'));
});

app.get('/manifest.webmanifest', (req, res) => {
  res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.sendFile(path.join(__dirname, 'manifest.webmanifest'));
});

app.get('/manifest.json', (req, res) => {
  res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.sendFile(path.join(__dirname, 'manifest.json'));
});

app.get('/logo.png', (req, res) => {
  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(path.join(__dirname, 'logo.png'));
});

app.get('/og-image.png', (req, res) => {
  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(path.join(__dirname, 'og-image.png'));
});

app.get('/favicon.ico', (req, res) => {
  res.setHeader('Content-Type', 'image/x-icon');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(path.join(__dirname, 'favicon.ico'));
});

app.get('/robots.txt', (req, res) => {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(path.join(__dirname, 'robots.txt'));
});

app.get('/sitemap.xml', (req, res) => {
  res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.sendFile(path.join(__dirname, 'sitemap.xml'));
});

app.use(express.static(__dirname));

// Lazy initialization of GoogleGenAI
let aiClient = null;
function getAI() {
  if (!aiClient && process.env.GEMINI_API_KEY) {
    aiClient = new GoogleGenAI({
      apiKey: process.env.GEMINI_API_KEY,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        }
      }
    });
  }
  return aiClient;
}

// AI Trip Planner endpoint - Strictly using Approved Services & Budget Comparisons
app.post('/api/ai/trip-plan', async (req, res) => {
  try {
    const {
      destination = 'Tanzania',
      days = 3,
      travelers = 2,
      startDate = '',
      endDate = '',
      estimatedBudget = 1250000,
      currency = 'TZS',
      preferences = '',
      notes = '',
      existingSchedule = '',
      existingItinerary = '',
      linkTransport = true,
      linkAccommodation = true,
      linkFood = true,
      targetTripTitle = '',
      tripTitle = '',
      approvedServices = [],
      manuallySelectedServices = []
    } = req.body || {};

    const effectiveTitle = targetTripTitle || tripTitle || '';
    const effectiveNotes = [preferences, notes].filter(Boolean).join('. ');
    const effectiveExisting = existingSchedule || existingItinerary || '';
    const parsedDays = Math.min(Math.max(Number(days) || 3, 1), 14);
    const parsedTravelers = Math.max(Number(travelers) || 2, 1);
    const budgetNum = Math.max(Number(estimatedBudget) || 0, 0);
    const curr = currency || 'TZS';

    // 1. Strictly sanitize and filter approved services (NEVER use unapproved services)
    const rawServices = Array.isArray(approvedServices) ? approvedServices : [];
    const validApproved = rawServices.filter(s => {
      if (!s) return false;
      const st = String(s.status || '').toLowerCase();
      return st === 'approved' || s.approved === true;
    });

    const matchDest = (s) => {
      if (!destination || destination.toLowerCase() === 'tanzania') return true;
      const p = String(s.place || s.location || s.destination || '').toLowerCase();
      const d = destination.toLowerCase();
      return p.includes(d) || d.includes(p);
    };

    // Filter by category and location match
    const filterCategory = (type) => {
      const typeLower = type.toLowerCase();
      const inType = validApproved.filter(s => String(s.type || '').toLowerCase() === typeLower);
      const inDest = inType.filter(matchDest);
      return inDest.length ? inDest : inType;
    };

    const availAcc = filterCategory('Accommodation');
    const availTrans = filterCategory('Transport');
    const availFood = filterCategory('Food');

    const fmtTzs = (n) => `${Math.round(Number(n) || 0).toLocaleString()} Tzshillings`;

    // Helper to calculate realistic cost for duration and travelers without inventing prices
    const calcCost = (svc, type) => {
      if (!svc) return { unitPrice: 0, total: 0, priceUnavailable: true, label: 'Price unavailable' };
      const rawPrice = Number(svc.price);
      if (isNaN(rawPrice) || rawPrice <= 0 || svc.price === null || svc.price === undefined || svc.price === '') {
        return { unitPrice: 0, total: 0, priceUnavailable: true, label: 'Price unavailable' };
      }

      let total = 0;
      let label = '';
      if (type === 'Accommodation') {
        // Real price per client per day / night
        total = rawPrice * parsedDays * parsedTravelers;
        label = `${fmtTzs(rawPrice)}/night/client × ${parsedDays} days × ${parsedTravelers} client${parsedTravelers > 1 ? 's' : ''} = ${fmtTzs(total)}`;
      } else if (type === 'Transport') {
        const pMethod = (svc.pricingMethod || svc.priceUnit || '').toLowerCase();
        if (pMethod.includes('seat') || pMethod.includes('person') || pMethod.includes('passenger') || pMethod.includes('client')) {
          total = rawPrice * parsedDays * parsedTravelers;
          label = `${fmtTzs(rawPrice)}/seat/day × ${parsedDays} days × ${parsedTravelers} client${parsedTravelers > 1 ? 's' : ''} = ${fmtTzs(total)}`;
        } else if (pMethod.includes('trip') || pMethod.includes('ride') || pMethod.includes('transfer')) {
          total = rawPrice;
          label = `${fmtTzs(rawPrice)} (${svc.pricingMethod || 'Transfer/Ride'}) = ${fmtTzs(total)}`;
        } else {
          // Safari vehicle per day covering the party of clients
          total = rawPrice * parsedDays;
          label = `${fmtTzs(rawPrice)}/day × ${parsedDays} days (vehicle for ${parsedTravelers} clients) = ${fmtTzs(total)}`;
        }
      } else if (type === 'Food') {
        // Per meal or per day per traveler
        total = rawPrice * parsedTravelers * parsedDays;
        label = `${fmtTzs(rawPrice)}/day/client × ${parsedDays} days × ${parsedTravelers} client${parsedTravelers > 1 ? 's' : ''} = ${fmtTzs(total)}`;
      }
      return { unitPrice: rawPrice, total, priceUnavailable: false, label };
    };

    // Build price comparison options (Option A, Option B, Option C)
    const buildCategoryComparison = (categoryName, list, isLinked, manualSelected) => {
      if (!isLinked) {
        return {
          category: categoryName,
          status: 'unlinked',
          notice: `${categoryName} unlinked by organiser preference.`,
          options: [],
          selected: null
        };
      }

      if (!list || list.length === 0) {
        return {
          category: categoryName,
          status: 'no_approved_services',
          notice: `No approved ${categoryName} services found for ${destination}. The AI will not invent fake businesses or prices.`,
          options: [],
          selected: null
        };
      }

      // Check if organizer manually selected a service
      let manual = null;
      if (manualSelected && manualSelected.length) {
        manual = manualSelected.find(m => String(m.type || '').toLowerCase() === categoryName.toLowerCase());
      }

      // Sort by price ascending
      const sorted = [...list].sort((a, b) => {
        const pA = (a.price !== null && a.price !== undefined && !isNaN(Number(a.price))) ? Number(a.price) : 999999;
        const pB = (b.price !== null && b.price !== undefined && !isNaN(Number(b.price))) ? Number(b.price) : 999999;
        return pA - pB;
      });

      const options = sorted.slice(0, 3).map((s, idx) => {
        const costInfo = calcCost(s, categoryName);
        const optLetter = idx === 0 ? 'Option A' : idx === 1 ? 'Option B' : 'Option C';
        const numPrice = costInfo.priceUnavailable ? null : costInfo.unitPrice;
        return {
          letter: optLetter,
          id: s.id || '',
          name: s.name || '',
          price: numPrice,
          unitPrice: costInfo.priceUnavailable ? 'Price unavailable' : costInfo.unitPrice,
          totalCost: costInfo.priceUnavailable ? 0 : costInfo.total,
          calculatedCost: costInfo.priceUnavailable ? 0 : costInfo.total,
          costLabel: costInfo.label,
          priceUnavailable: costInfo.priceUnavailable,
          pricingMethod: s.pricingMethod || s.priceUnit || '',
          priceUnit: s.priceUnit || '',
          isManual: manual && manual.id === s.id,
          availableDishesToday: s.availableDishesToday || [],
          details: s.details || s.description || ''
        };
      });

      // Default selection: manual if chosen, otherwise lowest cost option
      let selected = options[0] || null;
      if (manual) {
        const foundManualInOpts = options.find(o => o.id === manual.id);
        if (foundManualInOpts) {
          selected = foundManualInOpts;
        } else {
          const costInfo = calcCost(manual, categoryName);
          const numPrice = costInfo.priceUnavailable ? null : costInfo.unitPrice;
          selected = {
            letter: 'Manual Selected',
            id: manual.id || '',
            name: manual.name || '',
            price: numPrice,
            unitPrice: costInfo.priceUnavailable ? 'Price unavailable' : costInfo.unitPrice,
            totalCost: costInfo.priceUnavailable ? 0 : costInfo.total,
            calculatedCost: costInfo.priceUnavailable ? 0 : costInfo.total,
            costLabel: costInfo.label,
            priceUnavailable: costInfo.priceUnavailable,
            pricingMethod: manual.pricingMethod || manual.priceUnit || '',
            priceUnit: manual.priceUnit || '',
            isManual: true,
            details: manual.details || ''
          };
          options.unshift(selected);
        }
      }

      return {
        category: categoryName,
        status: 'available',
        notice: null,
        options,
        selected
      };
    };

    const compAcc = buildCategoryComparison('Accommodation', availAcc, linkAccommodation, manuallySelectedServices);
    const compTrans = buildCategoryComparison('Transport', availTrans, linkTransport, manuallySelectedServices);
    const compFood = buildCategoryComparison('Food', availFood, linkFood, manuallySelectedServices);

    // Calculate budget sum
    const totalCostSelected = 
      (compAcc.selected ? compAcc.selected.totalCost : 0) +
      (compTrans.selected ? compTrans.selected.totalCost : 0) +
      (compFood.selected ? compFood.selected.totalCost : 0);

    const isWithinBudget = totalCostSelected <= budgetNum || budgetNum === 0;
    const remainingBudget = Math.max(budgetNum - totalCostSelected, 0);
    const budgetDeficit = Math.max(totalCostSelected - budgetNum, 0);

    // Compute dynamic costs for given days and clients with current selected services
    const computeTripCostWithParams = (testDays, testClients) => {
      let acc = 0;
      if (compAcc.selected && !compAcc.selected.priceUnavailable) {
        acc = Number(compAcc.selected.unitPrice || 0) * testDays * testClients;
      }
      let trans = 0;
      if (compTrans.selected && !compTrans.selected.priceUnavailable) {
        const p = Number(compTrans.selected.unitPrice || 0);
        const m = String(compTrans.selected.pricingMethod || compTrans.selected.priceUnit || '').toLowerCase();
        if (m.includes('seat') || m.includes('person') || m.includes('passenger') || m.includes('client')) {
          trans = p * testDays * testClients;
        } else if (m.includes('trip') || m.includes('ride') || m.includes('transfer')) {
          trans = p;
        } else {
          trans = p * testDays;
        }
      }
      let food = 0;
      if (compFood.selected && !compFood.selected.priceUnavailable) {
        food = Number(compFood.selected.unitPrice || 0) * testDays * testClients;
      }
      return acc + trans + food;
    };

    // Prepare intelligent suggestions if budget is low or insufficient
    let suggestionReduceDays = null;
    let suggestionReduceClients = null;
    let suggestionIncreaseBudget = null;
    const budgetAlternatives = [];

    if (!isWithinBudget) {
      // 1. Suggestion: Reduce number of days
      if (parsedDays > 1) {
        let bestDays = parsedDays - 1;
        let fitsBudget = false;
        for (let d = parsedDays - 1; d >= 1; d--) {
          const testCost = computeTripCostWithParams(d, parsedTravelers);
          if (testCost <= budgetNum) {
            bestDays = d;
            fitsBudget = true;
            break;
          }
        }
        const newDaysCost = computeTripCostWithParams(bestDays, parsedTravelers);
        const daySavings = totalCostSelected - newDaysCost;
        suggestionReduceDays = {
          type: 'days',
          currentDays: parsedDays,
          targetDays: bestDays,
          newCost: newDaysCost,
          savings: daySavings,
          fitsBudget: newDaysCost <= budgetNum,
          title: 'Reduce Number of Days',
          text: `Reduce trip duration from ${parsedDays} to ${bestDays} days to lower total cost to ${curr} ${newDaysCost} (saves ${curr} ${daySavings}${newDaysCost <= budgetNum ? ', fitting within your budget' : ''}).`,
          actionLabel: `📉 Reduce to ${bestDays} Days (${curr} ${newDaysCost})`
        };
      }

      // 2. Suggestion: Reduce number of clients / travelers
      if (parsedTravelers > 1) {
        let bestClients = parsedTravelers - 1;
        let fitsBudget = false;
        for (let c = parsedTravelers - 1; c >= 1; c--) {
          const testCost = computeTripCostWithParams(parsedDays, c);
          if (testCost <= budgetNum) {
            bestClients = c;
            fitsBudget = true;
            break;
          }
        }
        const newClientsCost = computeTripCostWithParams(parsedDays, bestClients);
        const clientSavings = totalCostSelected - newClientsCost;
        suggestionReduceClients = {
          type: 'clients',
          currentClients: parsedTravelers,
          targetClients: bestClients,
          newCost: newClientsCost,
          savings: clientSavings,
          fitsBudget: newClientsCost <= budgetNum,
          title: 'Reduce Number of Clients',
          text: `Adjust party size from ${parsedTravelers} to ${bestClients} clients to lower total cost to ${curr} ${newClientsCost} (saves ${curr} ${clientSavings}${newClientsCost <= budgetNum ? ', fitting within your budget' : ''}).`,
          actionLabel: `👥 Reduce to ${bestClients} Clients (${curr} ${newClientsCost})`
        };
      }

      // 3. Suggestion: Increase budget
      suggestionIncreaseBudget = {
        type: 'budget',
        currentBudget: budgetNum,
        targetBudget: totalCostSelected,
        deficit: budgetDeficit,
        title: 'Increase Budget',
        text: `Increase your budget by +${curr} ${budgetDeficit} (from ${curr} ${budgetNum} to ${curr} ${totalCostSelected}) to maintain your complete ${parsedDays}-day itinerary for ${parsedTravelers} clients with all selected approved services.`,
        actionLabel: `💰 Increase Budget to ${curr} ${totalCostSelected} (+${curr} ${budgetDeficit})`
      };

      // 4. Suggestion: Switch to cheaper approved services
      if (compAcc.options.length > 1 && compAcc.selected) {
        compAcc.options.forEach(opt => {
          if (opt.id !== compAcc.selected.id && opt.totalCost < compAcc.selected.totalCost) {
            const saving = compAcc.selected.totalCost - opt.totalCost;
            const newTot = totalCostSelected - saving;
            budgetAlternatives.push({
              category: 'accommodation',
              categoryName: 'Accommodation',
              serviceId: opt.id,
              serviceName: opt.name,
              costLabel: opt.costLabel,
              savings: saving,
              newTotal: newTot,
              text: `Switch Accommodation to ${opt.name} (${opt.costLabel}) to save ${curr} ${saving}`,
              actionLabel: `🏨 Switch to ${opt.name} (Save ${curr} ${saving})`
            });
          }
        });
      }
      if (compTrans.options.length > 1 && compTrans.selected) {
        compTrans.options.forEach(opt => {
          if (opt.id !== compTrans.selected.id && opt.totalCost < compTrans.selected.totalCost) {
            const saving = compTrans.selected.totalCost - opt.totalCost;
            const newTot = totalCostSelected - saving;
            budgetAlternatives.push({
              category: 'transport',
              categoryName: 'Transport',
              serviceId: opt.id,
              serviceName: opt.name,
              costLabel: opt.costLabel,
              savings: saving,
              newTotal: newTot,
              text: `Switch Transport to ${opt.name} (${opt.costLabel}) to save ${curr} ${saving}`,
              actionLabel: `🚗 Switch to ${opt.name} (Save ${curr} ${saving})`
            });
          }
        });
      }
      if (compFood.options.length > 1 && compFood.selected) {
        compFood.options.forEach(opt => {
          if (opt.id !== compFood.selected.id && opt.totalCost < compFood.selected.totalCost) {
            const saving = compFood.selected.totalCost - opt.totalCost;
            const newTot = totalCostSelected - saving;
            budgetAlternatives.push({
              category: 'food',
              categoryName: 'Food',
              serviceId: opt.id,
              serviceName: opt.name,
              costLabel: opt.costLabel,
              savings: saving,
              newTotal: newTot,
              text: `Switch Food to ${opt.name} (${opt.costLabel}) to save ${curr} ${saving}`,
              actionLabel: `🍽️ Switch to ${opt.name} (Save ${curr} ${saving})`
            });
          }
        });
      }
    }

    const priceComparisonSummary = {
      estimatedBudget: budgetNum,
      currency: curr,
      estimatedTotal: totalCostSelected,
      remainingBudget: remainingBudget,
      isWithinBudget: isWithinBudget,
      budgetDeficit: budgetDeficit,
      days: parsedDays,
      travelers: parsedTravelers,
      totalClientDays: parsedDays * parsedTravelers,
      budgetNotice: isWithinBudget 
        ? `✅ Trip fits within estimated budget of ${curr} ${budgetNum} (${parsedDays} Days × ${parsedTravelers} Clients). Remaining budget: ${curr} ${remainingBudget}`
        : `Your estimated budget is not enough for the current selected services (${parsedDays} Days × ${parsedTravelers} Clients). Deficit: ${curr} ${budgetDeficit}. Review suggestions below (reduce days, reduce clients, or increase budget).`,
      categories: {
        accommodation: compAcc,
        transport: compTrans,
        food: compFood
      },
      suggestions: {
        reduceDays: suggestionReduceDays,
        reduceClients: suggestionReduceClients,
        increaseBudget: suggestionIncreaseBudget,
        lowerCostServices: budgetAlternatives
      },
      alternatives: budgetAlternatives
    };

    // Call Gemini with strict prompt constraints
    const ai = getAI();
    if (ai) {
      const prompt = `You are the specialized AI Trip Organiser Co-Pilot for TripBnA (Tanzania & East Africa Travel Platform).
Your task is to build a realistic, actionable ${parsedDays}-day itinerary for an Organised Trip.

CRITICAL DIRECTIVES:
1. ONLY USE REAL APPROVED SERVICES: You are provided with the platform's approved services below. Do NOT invent fake businesses, fake hotel names, fake transport companies, or fake prices.
2. If a service has 'Price unavailable', do NOT guess a price. Mark it as 'Price unavailable'.
3. If no approved service is available for a category, state clearly: "No approved [Category] service found for [Destination]".
4. BUDGET IS PRIMARY CONSTRAINT: Organiser's Estimated Budget is ${curr} ${budgetNum}.
   Current Selected Services Cost: ${curr} ${totalCostSelected}.
   Within Budget: ${isWithinBudget}.
   Deficit: ${budgetDeficit}.
5. DAILY FOOD AVAILABILITY RULE: For Food & Dining options, ONLY recommend food items that are currently APPROVED and AVAILABLE TODAY. If an item is unavailable or out of stock today, do NOT recommend it.

TRIP CONTEXT:
Trip Title: "${effectiveTitle || destination} Expedition"
Destination: ${destination}
Duration: ${parsedDays} Days
Travelers: ${parsedTravelers} people
Start Date: ${startDate || 'Upcoming'}
End Date: ${endDate || 'Upcoming'}
Preferences: ${effectiveNotes || 'None'}
${effectiveExisting ? `Existing Itinerary: ${effectiveExisting}` : ''}

APPROVED SERVICES DATA:
Accommodation Selected: ${compAcc.selected ? `${compAcc.selected.name} (${compAcc.selected.costLabel})` : compAcc.notice || 'None'}
Transport Selected: ${compTrans.selected ? `${compTrans.selected.name} (${compTrans.selected.costLabel})` : compTrans.notice || 'None'}
Food Selected: ${compFood.selected ? `${compFood.selected.name} (${compFood.selected.costLabel})${compFood.selected.availableDishesToday && compFood.selected.availableDishesToday.length ? ` [Dishes Available Today: ${compFood.selected.availableDishesToday.join(', ')}]` : ''}` : compFood.notice || 'None'}

Return a structured JSON object matching this schema:
{
  "title": "${effectiveTitle || `${parsedDays}-Day ${destination} Expedition`}",
  "destination": "${destination}",
  "duration": "${parsedDays} Days",
  "summary": "Engaging 2-3 sentence overview of this schedule.",
  "days": [
    {
      "day": 1,
      "title": "Day 1 Title",
      "morning": "Morning schedule & pickup description",
      "afternoon": "Afternoon activity",
      "evening": "Sunset activity & dinner",
      "pickup": "${compTrans.selected ? compTrans.selected.name : 'Meeting point'}",
      "stay": "${compAcc.selected ? compAcc.selected.name : 'Lodge stay'}",
      "meals": "${compFood.selected ? compFood.selected.name : 'Breakfast & dinner'}",
      "checkin": "14:00",
      "checkout": "10:00",
      "breakfast": "Breakfast details",
      "lunch": "Lunch details",
      "dinner": "Dinner details",
      "activities": "Activities description"
    }
  ],
  "packingList": ["Sunscreen", "Safari hat", "Binoculars", "Camera"],
  "insiderTips": ["Carry small cash for tipping", "Early morning drives give best sightings"]
}
Respond ONLY with valid JSON. Do NOT include markdown blocks.`;

      const candidateModels = ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.8-flash'];
      for (const modelName of candidateModels) {
        try {
          const response = await ai.models.generateContent({
            model: modelName,
            contents: prompt,
            config: {
              responseMimeType: 'application/json'
            }
          });

          const responseText = response.text || '';
          const cleaned = responseText.replace(/^```json\s*/i, '').replace(/\s*```$/, '').trim();
          const parsed = JSON.parse(cleaned);

          if (parsed && parsed.days && Array.isArray(parsed.days)) {
            const plan = {
              ...parsed,
              budgetComparison: priceComparisonSummary,
              estCostUsd: totalCostSelected,
              estimatedBudget: budgetNum,
              currency: curr,
              selectedAccommodation: compAcc.selected,
              selectedTransport: compTrans.selected,
              selectedFood: compFood.selected
            };
            return res.json({ success: true, plan, source: modelName });
          }
        } catch (err) {
          console.info(`Model ${modelName} transient issue (${err.message || 'unavailable'}), checking next fallback option...`);
        }
      }
    }

    // Deterministic fallback solver using ONLY the real approved services and pricing
    const fallbackDays = Array.from({ length: parsedDays }).map((_, i) => ({
      day: i + 1,
      title: i === 0 ? `Arrival & Welcome to ${destination}` : i === 1 ? `Signature Wildlife & Safari Circuit` : i === 2 ? `Cultural Discovery & Scenic Wonders` : `Hidden Gems & Farewell in ${destination}`,
      morning: i === 0 ? `Arrival transfer and tour briefing.` : `Early morning safari drive and wildlife tracking.`,
      afternoon: `Scenic exploration and viewpoint visit.`,
      evening: `Sunset views followed by dinner.`,
      pickup: compTrans.selected ? `${compTrans.selected.name} (${compTrans.selected.place || destination})` : `${destination} Meeting Point`,
      stay: compAcc.selected ? `${compAcc.selected.name} (${compAcc.selected.place || destination})` : 'Standard eco-lodge stay',
      meals: compFood.selected ? `${compFood.selected.name}` : 'Breakfast and safari lunch pack included',
      checkin: '14:00',
      checkout: '10:00',
      breakfast: 'Spiced chai & fresh fruit breakfast',
      lunch: 'Safari picnic lunch box',
      dinner: compFood.selected ? `${compFood.selected.name}` : 'Local dinner',
      activities: `Guided excursion in ${destination} exploring highlights and natural landscapes.`
    }));

    const deterministicPlan = {
      title: effectiveTitle || `${parsedDays}-Day ${destination} Expedition`,
      destination: destination,
      duration: `${parsedDays} Days`,
      summary: `Carefully calculated trip plan for ${destination} utilizing verified approved services strictly optimized for your ${curr} ${budgetNum} budget.`,
      days: fallbackDays,
      dailyItinerary: fallbackDays,
      budgetComparison: priceComparisonSummary,
      estCostUsd: totalCostSelected,
      estimatedBudget: budgetNum,
      currency: curr,
      selectedAccommodation: compAcc.selected,
      selectedTransport: compTrans.selected,
      selectedFood: compFood.selected,
      packingList: [
        'Neutral safari apparel (khaki, olive, tan)',
        'Wide-brim sun hat & UV sunglasses',
        'Binoculars and telephoto camera',
        'Insect repellent & refillable water bottle'
      ],
      insiderTips: [
        'All included services are verified approved platform partners.',
        'Early sunrise excursions provide the clearest light and most active wildlife.'
      ]
    };

    return res.json({ success: true, plan: deterministicPlan, source: 'curated-approved' });
  } catch (error) {
    console.error('Trip plan generation error:', error);
    res.status(500).json({ success: false, error: error.message || 'Failed to generate trip plan' });
  }
});

// AI Trip Assistant Q&A endpoint
app.post('/api/ai/trip-assist', async (req, res) => {
  try {
    const { question = '', context = '', action = '' } = req.body || {};
    if (!question) {
      return res.status(400).json({ error: 'Question is required' });
    }

    const ai = getAI();
    if (ai) {
      const prompt = `You are the TripBnA AI Organiser Co-Pilot and East Africa Travel Specialist (Tanzania, Zanzibar, Serengeti, Kilimanjaro, Arusha).
Assist the Trip Organiser with their itinerary, service logistics (Transport, Accommodation, Food), budget planning, and member management.

User Instruction / Question: "${question}"
Current Context: "${context || 'Trip Organiser Itinerary Planning'}"
Action Mode: "${action || 'assist'}"

Instructions:
1. Provide a professional, warm, concise, and helpful response (max 3 short paragraphs).
2. If the user asks to link with transport, accommodation, or food, confirm that the linking toggle can be activated and explain how those services enhance the trip.
3. If they ask about accepting or ignoring an itinerary, explain how to accept to save to their trip or ignore to discard.
4. Keep advice culturally authentic and practically actionable for East Africa travel.`;

      const candidateModels = ['gemini-3.8-flash', 'gemini-3.1-flash-lite', 'gemini-2.5-flash'];
      for (const modelName of candidateModels) {
        try {
          const response = await ai.models.generateContent({
            model: modelName,
            contents: prompt
          });

          if (response && response.text) {
            return res.json({ success: true, answer: response.text });
          }
        } catch (err) {
          console.info(`Trip assist model ${modelName} transient issue, checking next fallback option...`);
        }
      }
    }

    // Helpful response if Gemini key not set or during spikes
    const canned = `Jambo! As your TripBnA Organiser Co-Pilot, I am here to help you coordinate this trip smoothly. You can toggle links to Transport (4x4 safari vehicles and airport transfers), Accommodation (luxury tented lodges and beach villas), or Food (Swahili barbecues and authentic seafood). When you are happy with the schedule, simply click "Accept & Integrate" to publish the itinerary directly to your travelers!`;
    return res.json({ success: true, answer: canned });
  } catch (error) {
    console.error('AI Trip Assist error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// =========================================================================
// RESILIENT FIREBASE AUTH SERVER PROXY
// Resolves auth/network-request-failed and iframe sandbox network restrictions
// =========================================================================
const FIREBASE_API_KEY = process.env.FIREBASE_API_KEY || "AIzaSyCYWxOQwFtDxVl2LNF-Af0smUL5JG4xa6E";

app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({ success: false, error: 'Email and password are required.' });
    }

    const cleanEmail = String(email).trim().toLowerCase();

    // Call Google Identity Toolkit directly from server (bypasses browser adblockers and iframe sandbox limits)
    const googleRes = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${FIREBASE_API_KEY}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: cleanEmail,
        password: String(password),
        returnSecureToken: true
      })
    });

    const data = await googleRes.json();

    if (!googleRes.ok || data.error) {
      const errCode = data.error?.message || 'INVALID_LOGIN_CREDENTIALS';
      let userMsg = 'Invalid email or password.';
      if (errCode === 'EMAIL_NOT_FOUND') userMsg = 'No account found with this email.';
      if (errCode === 'INVALID_PASSWORD' || errCode === 'INVALID_LOGIN_CREDENTIALS') userMsg = 'Invalid email or password.';
      if (errCode === 'USER_DISABLED') userMsg = 'This account has been disabled.';
      if (errCode === 'TOO_MANY_ATTEMPTS_TRY_LATER') userMsg = 'Too many attempts. Please try again later.';

      return res.status(401).json({ success: false, error: userMsg, code: errCode });
    }

    return res.json({
      success: true,
      user: {
        uid: data.localId,
        email: data.email,
        displayName: data.displayName || data.email.split('@')[0],
        idToken: data.idToken,
        refreshToken: data.refreshToken
      }
    });
  } catch (err) {
    console.warn('Server auth login exception:', err?.message || err);
    return res.status(503).json({ success: false, error: 'Authentication service temporarily unavailable. Please try again.' });
  }
});

app.post('/api/auth/refresh', async (req, res) => {
  try {
    const { refreshToken } = req.body || {};
    if (!refreshToken) {
      return res.status(400).json({ success: false, error: 'refreshToken is required.' });
    }
    const resp = await fetch(`https://securetoken.googleapis.com/v1/token?key=${FIREBASE_API_KEY}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: String(refreshToken)
      }).toString()
    });
    const data = await resp.json();
    if (!resp.ok || data.error || !data.id_token) {
      return res.status(401).json({ success: false, error: data.error?.message || 'Could not refresh token.' });
    }
    return res.json({
      success: true,
      idToken: data.id_token,
      refreshToken: data.refresh_token || String(refreshToken),
      userId: data.user_id || ''
    });
  } catch (err) {
    console.warn('Server auth refresh exception:', err?.message || err);
    return res.status(503).json({ success: false, error: 'Token refresh temporarily unavailable.' });
  }
});

app.post('/api/auth/signup', async (req, res) => {
  try {
    const { name, email, password } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({ success: false, error: 'Email and password are required.' });
    }

    const cleanEmail = String(email).trim().toLowerCase();

    const googleRes = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${FIREBASE_API_KEY}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: cleanEmail,
        password: String(password),
        returnSecureToken: true
      })
    });

    const data = await googleRes.json();

    if (!googleRes.ok || data.error) {
      const errCode = data.error?.message || 'SIGNUP_ERROR';
      let userMsg = 'Signup failed. Please try again.';
      if (errCode === 'EMAIL_EXISTS') userMsg = 'An account with this email already exists.';
      if (errCode === 'OPERATION_NOT_ALLOWED') userMsg = 'Password sign-in is disabled in Firebase.';
      if (errCode === 'TOO_MANY_ATTEMPTS_TRY_LATER') userMsg = 'Too many attempts. Please try again later.';
      return res.status(400).json({ success: false, error: userMsg, code: errCode });
    }

    if (name) {
      try {
        await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:update?key=${FIREBASE_API_KEY}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            idToken: data.idToken,
            displayName: String(name),
            returnSecureToken: true
          })
        });
      } catch (e) {
        console.warn('Could not update display name in Identity Toolkit:', e);
      }
    }

    return res.json({
      success: true,
      user: {
        uid: data.localId,
        email: data.email,
        displayName: name || data.email.split('@')[0],
        idToken: data.idToken,
        refreshToken: data.refreshToken
      }
    });
  } catch (err) {
    console.error('Server auth signup error:', err);
    return res.status(500).json({ success: false, error: 'Signup service temporarily unavailable. Please try again.' });
  }
});

app.post('/api/auth/forgot-password', async (req, res) => {
  try {
    const { email } = req.body || {};
    if (!email) {
      return res.status(400).json({ success: false, error: 'Email address is required.' });
    }

    const cleanEmail = String(email).trim().toLowerCase();

    const googleRes = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:sendOobCode?key=${FIREBASE_API_KEY}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requestType: 'PASSWORD_RESET',
        email: cleanEmail
      })
    });

    const data = await googleRes.json();
    if (!googleRes.ok || data.error) {
      return res.status(400).json({ success: false, error: data.error?.message || 'Could not send reset email.' });
    }

    return res.json({ success: true, message: 'Password reset email sent successfully.' });
  } catch (err) {
    console.error('Server auth forgot password error:', err);
    return res.status(500).json({ success: false, error: 'Password recovery temporarily unavailable.' });
  }
});

// Endpoint to fetch real registered users directly from Firebase Firestore (Authenticated Users Only)
app.get('/api/users/registered', async (req, res) => {
  try {
    const authUser = await verifyFirebaseToken(req);
    if (!authUser) {
      return res.status(401).json({ success: false, error: 'Authentication required.' });
    }
    const bearerToken = getBearerToken(req);
    const firestoreUrl = `https://firestore.googleapis.com/v1/projects/tripbna/databases/(default)/documents/users`;
    const response = await fetch(firestoreUrl, {
      headers: bearerToken ? { 'Authorization': `Bearer ${bearerToken}` } : {}
    });
    if (!response.ok) {
      return res.status(502).json({ success: false, error: 'Could not fetch users from Firebase' });
    }
    const data = await response.json();
    const users = (data.documents || []).map(doc => {
      const fields = doc.fields || {};
      const raw = {};
      for (const [key, valObj] of Object.entries(fields)) {
        raw[key] = Object.values(valObj)[0];
      }
      const docId = doc.name.split('/').pop();
      const uid = raw.uid || docId;
      const canViewEmail = authUser.isAdmin || String(uid) === String(authUser.userId);
      return {
        uid,
        id: uid,
        name: raw.name || raw.displayName || '',
        displayName: raw.displayName || raw.name || '',
        email: canViewEmail ? (raw.email || '') : '',
        photoURL: raw.photoURL || '',
        occupation: raw.occupation || '',
        bio: raw.bio || ''
      };
    });
    return res.json({ success: true, users });
  } catch (err) {
    console.error('Error in /api/users/registered:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.get('*', (req, res) => {
  // If the request has a file extension (e.g., .jpg, .png, .js, .css), return 404 instead of index.html
  if (path.extname(req.path)) {
    return res.status(404).type('text/plain').send('Not found');
  }
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on http://0.0.0.0:${PORT}`);
  loadServicesData().catch(() => {});
});

