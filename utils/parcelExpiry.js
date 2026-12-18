// ⏰ თუ განცხადებას საათი არ აქვს (ძველი განცხადებები / ფრონტი ჯერ არ აგზავნის)
const DEFAULT_SHIP_TIME = '14:00';

// ⏳ გაფრთხილება ვადამდე 1 საათით ადრე
const WARN_BEFORE_MS = 60 * 60 * 1000;

// 🕒 შეღავათი ვადის გასვლის შემდეგ (შესაცვლელად)
const GRACE_MS = 15 * 60 * 1000;

const TIME_REGEX = /^([01]\d|2[0-3]):[0-5]\d$/;

function isValidShipTime(t) {
  return TIME_REGEX.test(String(t || ''));
}

function normalizeShipTime(t) {
  return isValidShipTime(t) ? String(t) : DEFAULT_SHIP_TIME;
}

// ვადის ზუსტი მომენტი: shipDate-ის დღე + shipTime (თბილისის დროით)
function getParcelDeadline(shipDate, shipTime) {
  const dayStr = new Date(shipDate).toISOString().slice(0, 10);
  return new Date(`${dayStr}T${normalizeShipTime(shipTime)}:00+04:00`);
}

// Parcel listings expire at the start of the following day in Tbilisi.
function getParcelEndOfDayDeadline(shipDate) {
  const dayStr = new Date(shipDate).toISOString().slice(0, 10);
  return new Date(new Date(`${dayStr}T00:00:00+04:00`).getTime() + 24 * 60 * 60 * 1000);
}

function isParcelExpired(shipDate, shipTime, now = new Date()) {
  if (!shipDate) return false;
  return now.getTime() >= getParcelEndOfDayDeadline(shipDate).getTime();
}

module.exports = {
  DEFAULT_SHIP_TIME,
  WARN_BEFORE_MS,
  GRACE_MS,
  isValidShipTime,
  normalizeShipTime,
  getParcelDeadline,
  getParcelEndOfDayDeadline,
  isParcelExpired
};

