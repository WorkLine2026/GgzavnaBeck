const crypto = require('node:crypto');
const webpush = require('web-push');
const admin = require('firebase-admin');
const Device = require('../models/pushDevice');
const User = require('../models/User');

function deviceKey(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}
function validEndpoint(value) {
  try {
    const url = new URL(value);
    const hosts = ['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'push.services.mozilla.com',
      'web.push.apple.com', 'notify.windows.com'];
    return url.protocol === 'https:' && !url.username && !url.password && !url.port &&
      hosts.some(host => url.hostname === host || url.hostname.endsWith('.' + host));
  } catch { return false; }
}
function webConfigured() {
  return !!(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY && process.env.VAPID_SUBJECT);
}
function getFirebase() {
  if (!process.env.FIREBASE_SERVICE_ACCOUNT_BASE64) return null;
  if (admin.apps.length) return admin.messaging();
  const account = JSON.parse(Buffer.from(process.env.FIREBASE_SERVICE_ACCOUNT_BASE64, 'base64').toString('utf8'));
  admin.initializeApp({ credential: admin.credential.cert(account) });
  return admin.messaging();
}
async function deliver(device, message) {
  try {
    if (device.kind === 'web') {
      if (!webConfigured()) return 'unconfigured';
      await webpush.sendNotification(device.subscription, JSON.stringify(message), {
        vapidDetails: { subject: process.env.VAPID_SUBJECT, publicKey: process.env.VAPID_PUBLIC_KEY,
          privateKey: process.env.VAPID_PRIVATE_KEY }, TTL: 3600
      });
    } else {
      const messaging = getFirebase();
      if (!messaging) return 'unconfigured';
      await messaging.send({
        token: device.subscription.token,
        notification: { title: message.title, body: message.body },
        data: { path: message.path },
        android: { notification: { channelId: 'listings' } },
        apns: { payload: { aps: { sound: 'default' } } }
      });
    }
    return 'accepted';
  } catch (error) {
    if ([404, 410].includes(error.statusCode) ||
      ['messaging/registration-token-not-registered', 'messaging/invalid-registration-token'].includes(error.code)) {
      await Device.deleteOne({ _id: device._id }).catch(() => {});
      return 'expired';
    } else {
      console.warn('Push delivery failed', { kind: device.kind, code: error.code || error.statusCode || 'PUSH_ERROR' });
      return 'failed';
    }
  }
}
async function sendDevices(filter, message) {
  const cursor = Device.find(filter).lean().cursor();
  const results = { accepted: 0, expired: 0, failed: 0, unconfigured: 0 };
  let batch = [];
  async function flush() {
    for (const result of await Promise.all(batch)) results[result]++;
    batch = [];
  }
  for await (const device of cursor) {
    batch.push(deliver(device, message));
    if (batch.length >= 20) await flush();
  }
  await flush();
  console.info('Push delivery results', results);
}
function queuePush(task) {
  void Promise.resolve().then(task).catch(error =>
    console.warn('Push task failed', { code: error.code || 'PUSH_TASK_ERROR' }));
}
function broadcast(role, actorId, message) {
  queuePush(async () => {
    const users = await User.find({ role, isBanned: { $ne: true }, _id: { $ne: actorId } }).select('_id').lean();
    await sendDevices({ $or: [
      { userId: { $in: users.map(u => u._id) } },
      { guest: true }
    ] }, message);
  });
}
function sendToUser(userId, message) {
  queuePush(() => sendDevices({ userId }, message));
}
module.exports = { deviceKey, validEndpoint, webConfigured, broadcast, sendToUser };
