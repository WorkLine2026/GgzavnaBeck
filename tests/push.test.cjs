const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const webpush = require('web-push');
const keys = webpush.generateVAPIDKeys();
process.env.VAPID_PUBLIC_KEY = keys.publicKey;
process.env.VAPID_PRIVATE_KEY = keys.privateKey;
process.env.VAPID_SUBJECT = 'mailto:example@example.com';
const devicePath = require.resolve('../models/pushDevice');
const authPath = require.resolve('../middleware/auth.middleware');
let saved, deleted;
require.cache[devicePath] = { id: devicePath, filename: devicePath, loaded: true, exports: {
  findOneAndUpdate: async (...args) => { saved = args; },
  deleteOne: async (...args) => { deleted = args; }
} };
require.cache[authPath] = { id: authPath, filename: authPath, loaded: true, exports: (req, res, next) => {
  req.userId = 'user1'; next();
} };
const { validEndpoint, deviceKey } = require('../services/push.service');
test('push endpoints reject local and untrusted hosts', () => {
  assert.equal(validEndpoint('https://fcm.googleapis.com/fcm/send/test'), true);
  for (const url of ['http://fcm.googleapis.com/x', 'https://127.0.0.1/x', 'https://fcm.googleapis.com.evil.test/x', 'https://localhost/x']) {
    assert.equal(validEndpoint(url), false);
  }
  assert.equal(deviceKey('abc').length, 64);
});
test('registration validates and scopes deletion to the user', async () => {
  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use('/push', require('../routes/push.routes'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = 'http://127.0.0.1:' + server.address().port + '/push';
  try {
    const config = await (await fetch(base + '/config')).json();
    assert.equal(config.webPublicKey, keys.publicKey);
    const subscription = { endpoint: 'https://fcm.googleapis.com/fcm/send/test',
      keys: { p256dh: randomBytes(65).toString('base64url'), auth: randomBytes(16).toString('base64url') } };
    const post = body => fetch(base + '/devices', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal((await post({ kind: 'web', subscription: { ...subscription, endpoint: 'https://localhost/x' } })).status, 400);
    const response = await post({ kind: 'web', subscription });
    assert.equal(response.status, 200);
    const { id } = await response.json();
    assert.equal(saved[1].$set.userId, 'user1');
    assert.equal(id, deviceKey(subscription.endpoint));
    assert.equal((await fetch(base + '/devices/' + id, { method: 'DELETE' })).status, 200);
    assert.deepEqual(deleted[0], { key: id, userId: 'user1' });
    const secret = randomBytes(32).toString('hex');
    const guest = await fetch(base + '/guest-devices', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ subscription, secret }) });
    assert.equal(guest.status, 200);
    assert.equal(saved[0].guest, true);
    assert.equal(saved[0].guestSecretHash, deviceKey(secret));
    assert.equal(saved[1].$set.kind, 'web');
    assert.equal((await fetch(base + '/guest-devices/' + id, { method: 'DELETE' })).status, 400);
    assert.equal((await fetch(base + '/guest-devices/' + id, { method: 'DELETE',
      headers: { authorization: 'Bearer ' + secret } })).status, 200);
    assert.deepEqual(deleted[0], { key: id, guest: true, guestSecretHash: deviceKey(secret) });
  } finally { await new Promise(resolve => server.close(resolve)); }
});
