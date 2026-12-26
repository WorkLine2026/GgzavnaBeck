const { createHash } = require('node:crypto');
const User = require('../models/User');
const { sendSMS } = require('./sms.service');

const messages = {
  pickup_offer: 'გგზავნა: გაქვთ ნივთის წაღების შეთავაზება. დეტალები ნახეთ თქვენს პროფილში.',
  trip_pickup_request: 'გგზავნა: გაქვთ ნივთის გატანის მოთხოვნა. დეტალები ნახეთ თქვენს პროფილში.'
};

// SMS-ის შეცდომამ ნივთის მოთხოვნის შექმნას ხელი არ უნდა შეუშალოს.
async function sendPickupSms(recipientId, notification) {
  const content = messages[notification.type];
  if (!content) return;
  try {
    const user = await User.findById(recipientId).select('phone phoneVerified').lean();
    if (!user?.phoneVerified || !user.phone) {
      console.warn('Pickup SMS skipped', { type: notification.type, reason: 'PHONE_NOT_VERIFIED_OR_MISSING' });
      return;
    }
    const digits = String(user.phone).replace(/[^0-9]/g, '');
    const local = digits.startsWith('995') ? digits.slice(3) : digits;
    if (!/^5\d{8}$/.test(local)) {
      console.warn('Pickup SMS skipped', { type: notification.type, reason: 'INVALID_PHONE' });
      return;
    }
    const id = notification.offerId || notification.requestId;
    if (!id) return;
    // SMSOffice accepts references of at most 20 characters.
    const reference = createHash('sha256').update(notification.type + ':' + String(id)).digest('hex').slice(0, 20);
    const result = await sendSMS({ phone: '995' + local, content, reference });
    if (result?.Success !== true) {
      console.warn('Pickup SMS rejected by provider', { type: notification.type, reference, errorCode: result?.ErrorCode });
    } else {
      console.info('Pickup SMS accepted by provider', { type: notification.type, reference });
    }
  } catch (error) {
    console.warn('Pickup SMS failed', { type: notification.type, code: error.code || 'SMS_ERROR' });
  }
}

module.exports = { sendPickupSms };
