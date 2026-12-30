const express = require('express');
const router = express.Router();
const auth = require('../middleware/auth.middleware');
const Device = require('../models/pushDevice');
const { deviceKey, validEndpoint, webConfigured } = require('../services/push.service');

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
    if (kind === 'web' && webConfigured() && subscription &&
        typeof subscription.endpoint === 'string' && subscription.endpoint.length <= 2048 &&
        validEndpoint(subscription.endpoint) &&
        typeof subscription.keys?.p256dh === 'string' && /^[A-Za-z0-9_-]{80,100}$/.test(subscription.keys.p256dh) &&
        typeof subscription.keys?.auth === 'string' && /^[A-Za-z0-9_-]{20,30}$/.test(subscription.keys.auth)) {
      value = subscription.endpoint;
      clean = { endpoint: value, keys: { p256dh: subscription.keys.p256dh, auth: subscription.keys.auth } };
    } else if (kind === 'fcm' && process.env.FIREBASE_SERVICE_ACCOUNT_BASE64 &&
        typeof subscription?.token === 'string' && /^[A-Za-z0-9_:-]{40,4096}$/.test(subscription.token)) {
      value = subscription.token;
      clean = { token: value };
    } else return res.status(400).json({ success: false, message: 'Invalid or unconfigured push subscription' });
    const key = deviceKey(value);
    await Device.findOneAndUpdate({ key }, { $set: { userId: req.userId, kind, subscription: clean } },
      { upsert: true, new: true, runValidators: true });
    res.json({ success: true, id: key });
  } catch (error) {
    console.warn('Push registration failed', { code: error.code || 'PUSH_REGISTER_ERROR' });
    res.status(500).json({ success: false });
  }
});
router.delete('/devices/:id', auth, async (req, res) => {
  if (!/^[a-f0-9]{64}$/.test(req.params.id)) return res.status(400).json({ success: false });
  await Device.deleteOne({ key: req.params.id, userId: req.userId });
  res.json({ success: true });
});
module.exports = router;
