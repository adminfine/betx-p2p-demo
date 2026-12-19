const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const admin = require('firebase-admin');

const app = express();
const PORT = process.env.PORT || 3000;

const DEFAULT_DB_URL = 'https://betxp2p-default-rtdb.asia-southeast1.firebasedatabase.app';

const allowedOrigins = (
  process.env.ALLOWED_ORIGINS || 'https://adminfine.github.io'
)
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

app.use(helmet({ crossOriginResourcePolicy: false }));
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
app.use(express.json({ limit: '256kb' }));

if (!admin.apps.length) {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) {
    console.error('Missing FIREBASE_SERVICE_ACCOUNT');
    process.exit(1);
  }
  let serviceAccount;
  try {
    serviceAccount = JSON.parse(raw);
  } catch (err) {
    console.error('Invalid FIREBASE_SERVICE_ACCOUNT JSON:', err.message);
    process.exit(1);
  }
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
    databaseURL: process.env.FIREBASE_DB_URL || DEFAULT_DB_URL,
  });
}

const db = admin.database();

async function requireUser(req, res, next) {
  const authHeader = req.header('Authorization') || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
  if (!token) {
    return res.status(401).json({ ok: false, error: 'Missing auth token' });
  }
  try {
    req.user = await admin.auth().verifyIdToken(token);
    return next();
  } catch (_err) {
    return res.status(401).json({ ok: false, error: 'Invalid or expired token' });
  }
}

function requireAdminKey(req, res, next) {
  const expected = process.env.ADMIN_API_KEY;
  const provided = req.header('x-admin-key');
  if (!expected || !provided || provided !== expected) {
    return res.status(403).json({ ok: false, error: 'Forbidden' });
  }
  return next();
}

app.get('/health', async (_req, res) => {
  try {
    await db.ref('.info/connected').once('value');
    return res.json({
      ok: true,
      service: 'betx-p2p-backend',
      project: 'betxp2p',
      dbUrl: process.env.FIREBASE_DB_URL || DEFAULT_DB_URL,
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/admin/status', requireAdminKey, async (_req, res) => {
  try {
    const [walletsSnap, ordersSnap] = await Promise.all([
      db.ref('wallets').once('value'),
      db.ref('orders').once('value'),
    ]);
    const walletsCount = walletsSnap.exists() ? Object.keys(walletsSnap.val()).length : 0;
    let ordersCount = 0;
    if (ordersSnap.exists()) {
      for (const userOrders of Object.values(ordersSnap.val())) {
        if (userOrders && typeof userOrders === 'object') {
          ordersCount += Object.keys(userOrders).length;
        }
      }
    }
    return res.json({ ok: true, walletsCount, ordersCount });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/wallet', requireUser, async (req, res) => {
  try {
    const ref = db.ref(`wallets/${req.user.uid}`);
    const snap = await ref.once('value');
    let wallet = snap.val();
    if (!wallet) {
      wallet = {
        inr: 0,
        usdt: 0,
        email: req.user.email || '',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      await ref.set(wallet);
    }
    return res.json({ ok: true, wallet });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/orders', requireUser, async (req, res) => {
  try {
    const snap = await db.ref(`orders/${req.user.uid}`).limitToLast(50).once('value');
    const raw = snap.val() || {};
    const orders = Object.values(raw)
      .filter((o) => o && typeof o === 'object')
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return res.json({ ok: true, orders });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/orders', requireUser, async (req, res) => {
  try {
    const { type, mode, inrAmount, usdtAmount, rate } = req.body || {};
    const orderType = type === 'sell' ? 'sell' : 'buy';
    const orderMode = mode === 'standard' ? 'standard' : 'express';
    const inr = Number(inrAmount);
    const usdt = Number(usdtAmount);
    const unitRate = Number(rate);

    if (!Number.isFinite(inr) || inr < 500 || inr > 50000) {
      return res.status(400).json({ ok: false, error: 'INR amount must be between 500 and 50000' });
    }
    if (!Number.isFinite(usdt) || usdt <= 0) {
      return res.status(400).json({ ok: false, error: 'Invalid USDT amount' });
    }
    if (!Number.isFinite(unitRate) || unitRate <= 0) {
      return res.status(400).json({ ok: false, error: 'Invalid rate' });
    }

    const walletRef = db.ref(`wallets/${req.user.uid}`);
    const txResult = await walletRef.transaction((current) => {
      const w = current || {
        inr: 0,
        usdt: 0,
        email: req.user.email || '',
        createdAt: Date.now(),
      };
      const curInr = Number(w.inr || 0);
      const curUsdt = Number(w.usdt || 0);

      if (orderType === 'sell') {
        if (curUsdt < usdt) {
          return; // abort: insufficient USDT balance
        }
        return {
          ...w,
          usdt: Number((curUsdt - usdt).toFixed(4)),
          updatedAt: Date.now(),
        };
      }

      return {
        ...w,
        inr: curInr,
        usdt: curUsdt,
        email: req.user.email || w.email || '',
        updatedAt: Date.now(),
      };
    });

    if (orderType === 'sell' && !txResult.committed) {
      return res.status(400).json({ ok: false, error: 'Insufficient USDT balance for sell order' });
    }

    const orderRef = db.ref(`orders/${req.user.uid}`).push();
    const order = {
      id: orderRef.key,
      uid: req.user.uid,
      type: orderType,
      mode: orderMode,
      inrAmount: Number(inr.toFixed(2)),
      usdtAmount: Number(usdt.toFixed(4)),
      rate: Number(unitRate.toFixed(2)),
      status: 'pending',
      createdAt: Date.now(),
    };
    await orderRef.set(order);

    return res.status(201).json({ ok: true, order, wallet: txResult.snapshot.val() });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/orders/:id/cancel', requireUser, async (req, res) => {
  try {
    const orderId = String(req.params.id || '').trim();
    if (!orderId) return res.status(400).json({ ok: false, error: 'Missing order id' });

    const orderRef = db.ref(`orders/${req.user.uid}/${orderId}`);
    const snap = await orderRef.once('value');
    const order = snap.val();
    if (!order) return res.status(404).json({ ok: false, error: 'Order not found' });
    if (order.status !== 'pending') {
      return res.status(400).json({ ok: false, error: 'Only pending orders can be cancelled' });
    }

    if (order.type === 'sell') {
      await db.ref(`wallets/${req.user.uid}`).transaction((current) => {
        const w = current || { inr: 0, usdt: 0 };
        return {
          ...w,
          usdt: Number((Number(w.usdt || 0) + Number(order.usdtAmount || 0)).toFixed(4)),
          updatedAt: Date.now(),
        };
      });
    }

    await orderRef.update({ status: 'cancelled', updatedAt: Date.now() });
    return res.json({ ok: true, id: orderId, status: 'cancelled' });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.use((err, _req, res, _next) => {
  if (err && err.message === 'Not allowed by CORS') {
    return res.status(403).json({ ok: false, error: 'CORS origin denied' });
  }
  return res.status(500).json({ ok: false, error: 'Internal server error' });
});

app.listen(PORT, () => {
  console.log(`betxp2p server listening on port ${PORT}`);
});
