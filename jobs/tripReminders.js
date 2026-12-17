const cron = require('node-cron');
const { DriverTrip } = require('../models');
const Notification = require('../models/Notification');
const {
  getParcelDeadline,
  DEFAULT_SHIP_TIME
} = require('../utils/parcelExpiry');

// 🔔 შეხსენება გასვლამდე 1 საათით ადრე
const REMIND_BEFORE_MS = 60 * 60 * 1000;

const OPEN_TRIP_STATUSES = ['pending', 'active', 'in-progress'];
const FIELDS = '_id driverId from to status departureDate departureTime reminderSentFor';

let ioRef = null;

// გასვლის ზუსტი მომენტი (თბილისის დრო)
function getTripDepartureTime(trip) {
  if (trip.departureTime) return trip.departureTime;

  const stored = new Date(trip.departureDate);
  if (isNaN(stored.getTime())) return DEFAULT_SHIP_TIME;

  const hours = stored.getUTCHours();
  const minutes = stored.getUTCMinutes();
  if (hours === 0 && minutes === 0) return DEFAULT_SHIP_TIME;

  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}
function getDeparture(trip) {
  const date = new Date(trip.departureDate);
  const tbilisiDay = trip.departureTime
    ? new Date(date.getTime() + 4 * 60 * 60 * 1000)
    : date;
  return getParcelDeadline(tbilisiDay, getTripDepartureTime(trip));
}

async function processTrip(trip, now) {
  if (!OPEN_TRIP_STATUSES.includes(trip.status) || !trip.departureDate) return;

  const departure = getDeparture(trip);
  const left = departure.getTime() - now.getTime();

  // ჯერ ადრეა, ან უკვე გავიდა
  if (left <= 0 || left > REMIND_BEFORE_MS) return;

  // ატომური "დაკავება": ერთ გასვლის დროზე ერთი შეტყობინება.
  // თუ დრო შეიცვლება, departure სხვა იქნება და შეხსენება თავიდან მოვა.
  const claim = await DriverTrip.updateOne(
    { _id: trip._id, reminderSentFor: { $ne: departure } },
    { $set: { reminderSentFor: departure } }
  );

  if (claim.modifiedCount !== 1) return;

  const minutes = Math.max(1, Math.ceil(left / 60000));

  const payload = {
    type: 'trip_expiring',
    title: '⏳ მგზავრობა მალე იწყება',
    body: `თქვენს განცხადებას ვადა ეწურება. განაახლეთ ვადა, წინააღმდეგ შემთხვევაში განცხადების თავიდან განთავსება მოგიწევთ.`,
    tripId: trip._id
  };

  const doc = await Notification.create({ recipientId: trip.driverId, ...payload });

  if (ioRef) {
    ioRef.to(`user:${trip.driverId}`).emit('notification', {
      ...payload,
      tripId: String(trip._id),
      _id: String(doc._id),
      seen: false,
      createdAt: doc.createdAt
    });
  }

  console.log(`🔔 Trip reminder: ${trip._id} → driver=${trip.driverId}`);
}

// მყისიერი შემოწმება (დადების / რედაქტირების შემდეგ)
async function checkTripNow(tripId) {
  try {
    const trip = await DriverTrip.findById(tripId).select(FIELDS).lean();
    if (trip) await processTrip(trip, new Date());
  } catch (e) {
    console.error('❌ checkTripNow error:', e);
  }
}

async function checkUpcomingTrips() {
  try {
    const now = new Date();
    const day = 24 * 60 * 60 * 1000;

    const trips = await DriverTrip.find({
      status: { $in: OPEN_TRIP_STATUSES },
      departureDate: {
        $gte: new Date(now.getTime() - 2 * day),
        $lte: new Date(now.getTime() + 2 * day)
      }
    })
      .select(FIELDS)
      .lean();

    for (const trip of trips) {
      try {
        await processTrip(trip, now);
      } catch (e) {
        console.error(`❌ tripReminders trip ${trip._id} error:`, e);
      }
    }
  } catch (e) {
    console.error('❌ checkUpcomingTrips error:', e);
  }
}

let started = false;

function startTripRemindersJob(io) {
  if (started) return;
  started = true;
  ioRef = io || null;

  cron.schedule('* * * * *', checkUpcomingTrips, { timezone: 'Asia/Tbilisi' });
  checkUpcomingTrips();
}

module.exports = { startTripRemindersJob, checkTripNow };



