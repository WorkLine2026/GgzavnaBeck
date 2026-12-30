const express = require('express');
const router = express.Router();
const auth = require('../middleware/auth.middleware');
const Device = require('../models/pushDevice');
const rateLimit = require('express-rate-limit');
const { deviceKey, validEndpoint, webConfigured } = require('../services/push.service');

function cleanWeb(subscription) {
  if (!subscription || typeof subscription.endpoint !== 'string' || subscription.endpoint.length > 2048 ||
      !validEndpoint(subscription.endpoint) ||
      typeof subscription.keys?.p256dh !== 'string' || !/^[A-Za-z0-9_-]{80,100}$/.test(subscription.keys.p256dh) ||
      typeof subscription.keys?.auth !== 'string' || !/^[A-Za-z0-9_-]{20,30}$/.test(subscription.keys.auth)) return null;
  return { endpoint: subscription.endpoint, keys: { p256dh: subscription.keys.p256dh, auth: subscription.keys.auth } };
}

const guestLimit = rateLimit({
  windowMs: 60_000, limit: 120, keyGenerator: () => 'guest-push',
  standardHeaders: 'draft-7', legacyHeaders: false
});

router.get('/config', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ webPublicKey: webConfigured() ? process.env.VAPID_PUBLIC_KEY : null,
    nativeEnabled: !!process.env.FIREBASE_SERVICE_ACCOUNT_BASE64 });
});
router.post('/devices', auth, async (req, res) => {
  try {
    const { kind, subscription } = req.body || {};
    let value;
    let clean;
    if (kind === 'web' && webConfigured() && (clean = cleanWeb(subscription))) {
      value = clean.endpoint;
    } else if (kind === 'fcm' && process.env.FIREBASE_SERVICE_ACCOUNT_BASE64 &&
        typeof subscription?.token === 'string' && /^[A-Za-z0-9_:-]{40,4096}$/.test(subscription.token)) {
      value = subscription.token;
      clean = { token: value };
    } else return res.status(400).json({ success: false, message: 'Invalid or unconfigured push subscription' });
    const key = deviceKey(value);
    await Device.findOneAndUpdate({ key }, { $set: { userId: req.userId, kind, subscription: clean, guest: false },
      $unset: { guestSecretHash: 1 } },
      { upsert: true, new: true, runValidators: true });
    res.json({ success: true, id: key });
  } catch (error) {
    console.warn('Push registration failed', { code: error.code || 'PUSH_REGISTER_ERROR' });
    res.status(500).json({ success: false });
  }
});

// Visitors can opt in before signing in. The browser keeps the secret needed to remove its subscription.
router.post('/guest-devices', guestLimit, async (req, res) => {
  const clean = cleanWeb(req.body?.subscription);
  const secret = req.body?.secret;
  if (!webConfigured() || !clean || typeof secret !== 'string' || !/^[a-f0-9]{64}$/.test(secret)) {
    return res.status(400).json({ success: false });
  }
  const key = deviceKey(clean.endpoint);
  const guestSecretHash = deviceKey(secret);
  try {
    // A guest cannot take over a signed-in user's subscription or another guest's subscription.
    await Device.findOneAndUpdate({ key, guest: true, guestSecretHash },
      { $set: { kind: 'web', subscription: clean, guest: true, guestSecretHash } },
      { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: false });
    return res.json({ success: true, id: key });
  } catch (error) {
    if (error.code === 11000) return res.status(409).json({ success: false });
    return res.status(500).json({ success: false });
  }
});
router.delete('/guest-devices/:id', guestLimit, async (req, res) => {
  const secret = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization || '')?.[1];
  if (!secret || !/^[a-f0-9]{64}$/.test(req.params.id)) return res.status(400).json({ success: false });
  await Device.deleteOne({ key: req.params.id, guest: true, guestSecretHash: deviceKey(secret) });
  return res.json({ success: true });
});
router.delete('/devices/:id', auth, async (req, res) => {
  if (!/^[a-f0-9]{64}$/.test(req.params.id)) return res.status(400).json({ success: false });
  await Device.deleteOne({ key: req.params.id, userId: req.userId });
  res.json({ success: true });
});
module.exports = router;
