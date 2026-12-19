const express = require('express');
const cors = require('cors');
const admin = require('firebase-admin');

const app = express();
const PORT = process.env.PORT || 3000;

// CORS setup for GitHub Pages (https://adminfine.github.io) and local testing
const allowedOrigins = (process.env.ALLOWED_ORIGINS || 'https://adminfine.github.io')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error('Not allowed by CORS'));
    },
  })
);

app.use(express.json());

// Initialize Firebase Admin SDK from single-line FIREBASE_SERVICE_ACCOUNT env var
if (!admin.apps.length) {
  const rawServiceAccount = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!rawServiceAccount) {
    console.error('Missing FIREBASE_SERVICE_ACCOUNT environment variable');
    process.exit(1);
  }

  let serviceAccount;
  try {
    serviceAccount = JSON.parse(rawServiceAccount);
  } catch (err) {
    console.error('Failed to parse FIREBASE_SERVICE_ACCOUNT JSON:', err.message);
    process.exit(1);
  }

  const initConfig = {
    credential: admin.credential.cert(serviceAccount),
  };

  if (process.env.FIREBASE_DB_URL) {
    initConfig.databaseURL = process.env.FIREBASE_DB_URL;
  }

  admin.initializeApp(initConfig);
}

const db = admin.database();

// Admin API key guard for protected routes
function requireAdminKey(req, res, next) {
  const expectedKey = process.env.ADMIN_API_KEY;
  const providedKey = req.header('x-admin-api-key');
  if (!expectedKey || providedKey !== expectedKey) {
    return res.status(401).json({ ok: false, error: 'Unauthorized' });
  }
  return next();
}

// Health check for Render
app.get('/health', async (_req, res) => {
  try {
    await db.ref('.info/connected').once('value');
    return res.json({ ok: true, service: 'betx-p2p-backend', project: 'betxp2p' });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// Example protected P2P status route
app.get('/api/admin/status', requireAdminKey, async (_req, res) => {
  try {
    const snap = await db.ref('p2p_meta').once('value');
    return res.json({ ok: true, data: snap.val() || {} });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`betxp2p server listening on port ${PORT}`);
});
