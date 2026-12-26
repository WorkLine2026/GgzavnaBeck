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
    if (!user?.phoneVerified || !user.phone) return;
    const digits = String(user.phone).replace(/[^0-9]/g, '');
    const local = digits.startsWith('995') ? digits.slice(3) : digits;
    if (!/^5\d{8}$/.test(local)) return;
    const id = notification.offerId || notification.requestId;
    if (!id) return;
    const result = await sendSMS({ phone: '995' + local, content, reference: String(id) });
    if (result?.Success !== true) console.warn('Pickup SMS rejected by provider', { type: notification.type, id: String(id) });
  } catch (error) {
    console.warn('Pickup SMS failed', { type: notification.type, code: error.code || 'SMS_ERROR' });
  }
}

module.exports = { sendPickupSms };
