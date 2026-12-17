const cron = require('node-cron');
const { DriverTrip, TripPickupRequest, Parcel } = require('../models');
const Notification = require('../models/Notification');
const { getParcelDeadline, DEFAULT_SHIP_TIME, GRACE_MS } = require('../utils/parcelExpiry');

const OPEN_TRIP_STATUSES = ['pending', 'active', 'in-progress'];
const FIELDS = '_id driverId from to status departureDate departureTime expiredNoticeAt';
const DELETE_TOLERANCE_MS = 30 * 1000;
let ioRef = null;

function getTripDepartureTime(trip) {
  if (trip.departureTime) return trip.departureTime;

  const stored = new Date(trip.departureDate);
  if (isNaN(stored.getTime())) return DEFAULT_SHIP_TIME;

  const hours = stored.getUTCHours();
  const minutes = stored.getUTCMinutes();
  if (hours === 0 && minutes === 0) return DEFAULT_SHIP_TIME;

  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}
function getTripDeadline(trip) {
  const date = new Date(trip.departureDate);
  const tbilisiDay = trip.departureTime
    ? new Date(date.getTime() + 4 * 60 * 60 * 1000)
    : date;
  return getParcelDeadline(tbilisiDay, getTripDepartureTime(trip));
}

async function notifyDriver(trip, type, title, body) {
  try {
    const doc = await Notification.create({ recipientId: trip.driverId, type, title, body, tripId: trip._id });
    if (ioRef) ioRef.to(`user:${trip.driverId}`).emit('notification', {
      type, title, body, tripId: String(trip._id), _id: String(doc._id), seen: false, createdAt: doc.createdAt
    });
  } catch (e) {
    console.error('❌ expireTrips notify error:', e);
  }
}

async function processExpiredTrip(trip, now) {
  if (!OPEN_TRIP_STATUSES.includes(trip.status) || !trip.departureDate) return;
  const deadline = getTripDeadline(trip);

  // ძველი არასწორი დროის გამოთვლით ჩაწერილი გაფრთხილება ვასწოროთ,
  // რომ ახალი განცხადება გასვლამდე არ წაიშალოს.
  if (trip.expiredNoticeAt && new Date(trip.expiredNoticeAt).getTime() !== deadline.getTime()) {
    const corrected = await DriverTrip.updateOne(
      {
        _id: trip._id,
        status: { $in: OPEN_TRIP_STATUSES },
        departureDate: trip.departureDate,
        departureTime: trip.departureTime,
        expiredNoticeAt: trip.expiredNoticeAt
      },
      { $set: { expiredNoticeAt: deadline } }
    );
    if (corrected.modifiedCount !== 1) return;
    trip.expiredNoticeAt = deadline;
  }

  if (now.getTime() < deadline.getTime()) return;

  if (!trip.expiredNoticeAt) {
    const r = await DriverTrip.updateOne(
      { _id: trip._id, status: { $in: OPEN_TRIP_STATUSES }, departureDate: trip.departureDate, departureTime: trip.departureTime, expiredNoticeAt: null },
      { $set: { expiredNoticeAt: deadline } }
    );
    if (r.modifiedCount !== 1) return;
    trip.expiredNoticeAt = deadline;
    await notifyDriver(trip, 'trip_expired', '⚠️ განცხადებას ვადა გაუვიდა',
      'თქვენს განცხადებას ვადა გაუვიდა. განაახლეთ ვადა 15 წუთის განმავლობაში, წინააღმდეგ შემთხვევაში განცხადების თავიდან განთავსება მოგიწევთ.');
  }

  if (now.getTime() - new Date(trip.expiredNoticeAt).getTime() < GRACE_MS - DELETE_TOLERANCE_MS) return;

  const busy = await Parcel.exists({ acceptedTrip: trip._id, status: { $in: ['accepted', 'in-transit'] } });
  if (busy) return;

  const deleted = await DriverTrip.deleteOne({
    _id: trip._id, status: { $in: OPEN_TRIP_STATUSES }, departureDate: trip.departureDate,
    departureTime: trip.departureTime, expiredNoticeAt: trip.expiredNoticeAt
  });
  if (deleted.deletedCount !== 1) return;

  await TripPickupRequest.deleteMany({ tripId: trip._id });
  await notifyDriver(trip, 'trip_deleted', '🗑️ განცხადება წაიშალა',
    `თქვენი მგზავრობის განცხადება (${trip.from} → ${trip.to}) ვადის განახლების გარეშე წაიშალა. თავიდან გამოსაქვეყნებლად ახალი განცხადება განათავსეთ.`);
}

async function cleanupExpiredTrips() {
  try {
    const now = new Date();
    const trips = await DriverTrip.find({
      status: { $in: OPEN_TRIP_STATUSES },
      departureDate: { $lte: new Date(now.getTime() + 24 * 60 * 60 * 1000) }
    }).select(FIELDS).lean();
    for (const trip of trips) {
      try { await processExpiredTrip(trip, now); }
      catch (e) { console.error(`❌ expireTrips trip ${trip._id} error:`, e); }
    }
  } catch (e) {
    console.error('❌ cleanupExpiredTrips error:', e);
  }
}

let started = false;
function startExpireTripsJob(io) {
  if (started) return;
  started = true;
  ioRef = io || null;
  cron.schedule('* * * * *', cleanupExpiredTrips, { timezone: 'Asia/Tbilisi' });
  cleanupExpiredTrips();
}

module.exports = { startExpireTripsJob, cleanupExpiredTrips };