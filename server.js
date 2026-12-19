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
  if (!token) return res.status(401).json({ ok: false, error: 'Missing auth token' });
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

// ---- User Wallet & Orders ----
app.get('/api/wallet', requireUser, async (req, res) => {
  try {
    const ref = db.ref(`wallets/${req.user.uid}`);
    const snap = await ref.once('value');
    let wallet = snap.val();
    if (!wallet) {
      wallet = {
        inr: 0,
        usdt: 0,
        lockedUsdt: 0,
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
    const orders = Object.values(snap.val() || {})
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
    if (!Number.isFinite(usdt) || usdt <= 0 || !Number.isFinite(unitRate) || unitRate <= 0) {
      return res.status(400).json({ ok: false, error: 'Invalid order values' });
    }

    const walletRef = db.ref(`wallets/${req.user.uid}`);
    const txResult = await walletRef.transaction((current) => {
      const w = current || { inr: 0, usdt: 0, lockedUsdt: 0, email: req.user.email || '', createdAt: Date.now() };
      const curUsdt = Number(w.usdt || 0);
      const curLocked = Number(w.lockedUsdt || 0);

      if (orderType === 'sell') {
        if (curUsdt < usdt) return; // abort
        return {
          ...w,
          usdt: Number((curUsdt - usdt).toFixed(4)),
          lockedUsdt: Number((curLocked + usdt).toFixed(4)),
          updatedAt: Date.now(),
        };
      }
      return { ...w, email: req.user.email || w.email || '', updatedAt: Date.now() };
    });

    if (orderType === 'sell' && !txResult.committed) {
      return res.status(400).json({ ok: false, error: 'Insufficient USDT balance for sell order' });
    }

    const orderRef = db.ref(`orders/${req.user.uid}`).push();
    const order = {
      id: orderRef.key,
      uid: req.user.uid,
      email: req.user.email || '',
      type: orderType,
      mode: orderMode,
      inrAmount: Number(inr.toFixed(2)),
      usdtAmount: Number(usdt.toFixed(4)),
      rate: Number(unitRate.toFixed(2)),
      status: 'payment_pending',
      createdAt: Date.now(),
    };
    await orderRef.set(order);
    await db.ref(`adminQueue/orders/${order.id}`).set(order);

    return res.status(201).json({ ok: true, order, wallet: txResult.snapshot.val() });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/orders/:id/paid', requireUser, async (req, res) => {
  try {
    const orderId = String(req.params.id || '').trim();
    const ref = db.ref(`orders/${req.user.uid}/${orderId}`);
    const snap = await ref.once('value');
    const order = snap.val();
    if (!order) return res.status(404).json({ ok: false, error: 'Order not found' });
    if (order.status !== 'payment_pending') {
      return res.status(400).json({ ok: false, error: 'Order cannot be marked paid' });
    }
    const patch = { status: 'paid_marked', paidAt: Date.now() };
    await ref.update(patch);
    await db.ref(`adminQueue/orders/${orderId}`).update(patch);
    return res.json({ ok: true, id: orderId, status: 'paid_marked' });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/orders/:id/dispute', requireUser, async (req, res) => {
  try {
    const orderId = String(req.params.id || '').trim();
    const reason = String((req.body || {}).reason || 'Payment dispute').slice(0, 240);
    const ref = db.ref(`orders/${req.user.uid}/${orderId}`);
    const snap = await ref.once('value');
    const order = snap.val();
    if (!order) return res.status(404).json({ ok: false, error: 'Order not found' });
    if (!['payment_pending', 'paid_marked'].includes(order.status)) {
      return res.status(400).json({ ok: false, error: 'Order cannot be disputed' });
    }
    const patch = { status: 'disputed', disputeReason: reason, disputedAt: Date.now() };
    await ref.update(patch);
    await db.ref(`adminQueue/orders/${orderId}`).update(patch);
    return res.json({ ok: true, id: orderId, status: 'disputed' });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/orders/:id/cancel', requireUser, async (req, res) => {
  try {
    const orderId = String(req.params.id || '').trim();
    const ref = db.ref(`orders/${req.user.uid}/${orderId}`);
    const snap = await ref.once('value');
    const order = snap.val();
    if (!order) return res.status(404).json({ ok: false, error: 'Order not found' });
    if (order.status !== 'payment_pending') {
      return res.status(400).json({ ok: false, error: 'Only pending orders can be cancelled' });
    }

    if (order.type === 'sell') {
      await db.ref(`wallets/${req.user.uid}`).transaction((current) => {
        const w = current || { inr: 0, usdt: 0, lockedUsdt: 0 };
        const amt = Number(order.usdtAmount || 0);
        return {
          ...w,
          usdt: Number((Number(w.usdt || 0) + amt).toFixed(4)),
          lockedUsdt: Math.max(0, Number((Number(w.lockedUsdt || 0) - amt).toFixed(4))),
          updatedAt: Date.now(),
        };
      });
    }

    const patch = { status: 'cancelled', cancelledAt: Date.now() };
    await ref.update(patch);
    await db.ref(`adminQueue/orders/${orderId}`).update(patch);
    return res.json({ ok: true, id: orderId, status: 'cancelled' });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// ---- BEP-20 USDT Deposits & Withdrawals ----
app.get('/api/transfers', requireUser, async (req, res) => {
  try {
    const [depSnap, wdSnap] = await Promise.all([
      db.ref(`deposits/${req.user.uid}`).limitToLast(25).once('value'),
      db.ref(`withdrawals/${req.user.uid}`).limitToLast(25).once('value'),
    ]);
    const deposits = Object.values(depSnap.val() || {}).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    const withdrawals = Object.values(wdSnap.val() || {}).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return res.json({ ok: true, deposits, withdrawals });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/deposits', requireUser, async (req, res) => {
  try {
    const { amountUsdt, txHash } = req.body || {};
    const amt = Number(amountUsdt);
    const hash = String(txHash || '').trim();
    if (!Number.isFinite(amt) || amt < 5) {
      return res.status(400).json({ ok: false, error: 'Minimum deposit is 5 USDT (BEP-20)' });
    }
    if (!/^0x[a-fA-F0-9]{64}$/.test(hash)) {
      return res.status(400).json({ ok: false, error: 'Enter a valid BEP-20 tx hash (0x + 64 hex chars)' });
    }

    const ref = db.ref(`deposits/${req.user.uid}`).push();
    const record = {
      id: ref.key,
      uid: req.user.uid,
      email: req.user.email || '',
      network: 'BEP-20',
      amountUsdt: Number(amt.toFixed(4)),
      txHash: hash,
      status: 'pending',
      createdAt: Date.now(),
    };
    await ref.set(record);
    await db.ref(`adminQueue/deposits/${record.id}`).set(record);
    return res.status(201).json({ ok: true, deposit: record });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/withdrawals', requireUser, async (req, res) => {
  try {
    const { amountUsdt, address } = req.body || {};
    const amt = Number(amountUsdt);
    const addr = String(address || '').trim();
    if (!Number.isFinite(amt) || amt < 10) {
      return res.status(400).json({ ok: false, error: 'Minimum withdrawal is 10 USDT (BEP-20)' });
    }
    if (!/^0x[a-fA-F0-9]{40}$/.test(addr)) {
      return res.status(400).json({ ok: false, error: 'Enter a valid BEP-20 wallet address' });
    }

    const walletRef = db.ref(`wallets/${req.user.uid}`);
    const tx = await walletRef.transaction((current) => {
      const w = current || { inr: 0, usdt: 0, lockedUsdt: 0 };
      const curUsdt = Number(w.usdt || 0);
      if (curUsdt < amt) return;
      return {
        ...w,
        usdt: Number((curUsdt - amt).toFixed(4)),
        lockedUsdt: Number((Number(w.lockedUsdt || 0) + amt).toFixed(4)),
        updatedAt: Date.now(),
      };
    });
    if (!tx.committed) {
      return res.status(400).json({ ok: false, error: 'Insufficient USDT balance' });
    }

    const ref = db.ref(`withdrawals/${req.user.uid}`).push();
    const record = {
      id: ref.key,
      uid: req.user.uid,
      email: req.user.email || '',
      network: 'BEP-20',
      amountUsdt: Number(amt.toFixed(4)),
      address: addr,
      status: 'pending',
      createdAt: Date.now(),
    };
    await ref.set(record);
    await db.ref(`adminQueue/withdrawals/${record.id}`).set(record);
    return res.status(201).json({ ok: true, withdrawal: record, wallet: tx.snapshot.val() });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// ---- Admin Review Endpoints (x-admin-key) ----
app.get('/api/admin/queues', requireAdminKey, async (_req, res) => {
  try {
    const snap = await db.ref('adminQueue').once('value');
    const q = snap.val() || {};
    return res.json({
      ok: true,
      orders: Object.values(q.orders || {}),
      deposits: Object.values(q.deposits || {}),
      withdrawals: Object.values(q.withdrawals || {}),
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/admin/deposits/:uid/:id/approve', requireAdminKey, async (req, res) => {
  try {
    const { uid, id } = req.params;
    const depRef = db.ref(`deposits/${uid}/${id}`);
    const snap = await depRef.once('value');
    const dep = snap.val();
    if (!dep || dep.status !== 'pending') return res.status(400).json({ ok: false, error: 'Invalid deposit' });

    await db.ref(`wallets/${uid}`).transaction((current) => {
      const w = current || { inr: 0, usdt: 0, lockedUsdt: 0 };
      return {
        ...w,
        usdt: Number((Number(w.usdt || 0) + Number(dep.amountUsdt || 0)).toFixed(4)),
        updatedAt: Date.now(),
      };
    });
    await depRef.update({ status: 'approved', approvedAt: Date.now() });
    await db.ref(`adminQueue/deposits/${id}`).update({ status: 'approved' });
    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/admin/withdrawals/:uid/:id/decide', requireAdminKey, async (req, res) => {
  try {
    const { uid, id } = req.params;
    const approve = (req.body || {}).action === 'approve';
    const wdRef = db.ref(`withdrawals/${uid}/${id}`);
    const snap = await wdRef.once('value');
    const wd = snap.val();
    if (!wd || wd.status !== 'pending') return res.status(400).json({ ok: false, error: 'Invalid withdrawal' });

    const amt = Number(wd.amountUsdt || 0);
    await db.ref(`wallets/${uid}`).transaction((current) => {
      const w = current || { inr: 0, usdt: 0, lockedUsdt: 0 };
      const locked = Math.max(0, Number((Number(w.lockedUsdt || 0) - amt).toFixed(4)));
      return {
        ...w,
        lockedUsdt: locked,
        usdt: approve ? Number(w.usdt || 0) : Number((Number(w.usdt || 0) + amt).toFixed(4)),
        updatedAt: Date.now(),
      };
    });
    const status = approve ? 'completed' : 'rejected';
    await wdRef.update({ status, decidedAt: Date.now() });
    await db.ref(`adminQueue/withdrawals/${id}`).update({ status });
    return res.json({ ok: true, status });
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
