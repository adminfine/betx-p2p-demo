const express = require('express');
const cors = require('cors');
const admin = require('firebase-admin');

const app = express();
app.use(express.json({ limit: '1mb' }));

const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || 'https://adminfine.github.io')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

app.use(
  cors({
    origin(origin, cb) {
      if (!origin || ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
      return cb(new Error('CORS blocked'));
    },
  })
);

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)),
    databaseURL: process.env.FIREBASE_DB_URL,
  });
}

const db = admin.database();

async function requireUser(req, res, next) {
  try {
    const authHeader = req.header('Authorization') || '';
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!match) return res.status(401).json({ error: 'Missing Bearer token' });
    const decoded = await admin.auth().verifyIdToken(match[1]);
    req.user = decoded;
    return next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid Firebase ID token' });
  }
}

app.get('/api/health', (req, res) => {
  res.json({ ok: true, ts: Date.now() });
});

app.post('/api/p2p/sync', requireUser, async (req, res) => {
  try {
    const uid = req.user.uid;
    const idemKey = String(req.header('Idempotency-Key') || '').trim();
    if (!idemKey) return res.status(400).json({ error: 'Missing Idempotency-Key' });

    const idemRef = db.ref(`idempotency/${uid}/${idemKey}`);
    const idemSnap = await idemRef.get();
    if (idemSnap.exists()) return res.json(idemSnap.val());

    const walletRef = db.ref(`wallets/${uid}`);
    const txResult = await walletRef.transaction((curr) => {
      const base = curr || { balance: 0, locked: 0, email: req.user.email || '' };
      return {
        ...base,
        email: req.user.email || base.email || '',
        updatedAt: Date.now(),
      };
    });

    const payload = { ok: true, uid, wallet: txResult.snapshot.val() };
    await idemRef.set(payload);
    return res.json(payload);
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Sync failed' });
  }
});

app.post('/api/p2p/transfer', requireUser, async (req, res) => {
  try {
    const uid = req.user.uid;
    const idemKey = String(req.header('Idempotency-Key') || '').trim();
    const direction = req.body && req.body.direction; // 'p2p_to_game' | 'game_to_p2p'
    const amount = Number(req.body && req.body.amount);

    if (!idemKey) return res.status(400).json({ error: 'Missing Idempotency-Key' });
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'Invalid amount' });
    }
    if (direction !== 'p2p_to_game' && direction !== 'game_to_p2p') {
      return res.status(400).json({ error: 'Invalid direction' });
    }

    const idemRef = db.ref(`idempotency/${uid}/${idemKey}`);
    const idemSnap = await idemRef.get();
    if (idemSnap.exists()) return res.json(idemSnap.val());

    const walletRef = db.ref(`wallets/${uid}`);
    let failedReason = '';

    const txResult = await walletRef.transaction((curr) => {
      const base = curr || { balance: 0, locked: 0, email: req.user.email || '' };
      const bal = Number(base.balance || 0);
      const locked = Number(base.locked || 0);

      if (direction === 'p2p_to_game') {
        if (bal < amount) {
          failedReason = 'Insufficient P2P balance';
          return;
        }
        return {
          ...base,
          balance: Number((bal - amount).toFixed(2)),
          locked: Number((locked + amount).toFixed(2)),
          updatedAt: Date.now(),
        };
      }

      if (locked < amount) {
        failedReason = 'Insufficient game/locked balance';
        return;
      }
      return {
        ...base,
        balance: Number((bal + amount).toFixed(2)),
        locked: Number((locked - amount).toFixed(2)),
        updatedAt: Date.now(),
      };
    });

    if (!txResult.committed) {
      return res.status(409).json({ error: failedReason || 'Transaction aborted' });
    }

    const payload = { ok: true, uid, direction, amount, wallet: txResult.snapshot.val() };
    await idemRef.set(payload);
    return res.json(payload);
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Transfer failed' });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`BetX P2P server listening on ${PORT}`));
