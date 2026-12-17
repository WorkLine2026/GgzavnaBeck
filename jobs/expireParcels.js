const cron = require('node-cron');
const { Parcel, PickupOffer, TripPickupRequest } = require('../models');
const Notification = require('../models/Notification');
const {
  getParcelDeadline,
  WARN_BEFORE_MS,
  GRACE_MS
} = require('../utils/parcelExpiry');

// წამების სხვაობამ წაშლა არ გადასწიოს
const DELETE_TOLERANCE_MS = 30 * 1000;

// 🗑️ თუ ვადა ამაზე დიდი ხანია გასული და შეტყობინება არ გაგზავნილა,
// განცხადება შეღავათის გარეშე იშლება (ძველი განცხადებები)
const STALE_MS = 24 * 60 * 60 * 1000;

let ioRef = null;

// ============================================
// შეტყობინების შენახვა + socket-ით გაგზავნა
// ============================================
async function notify(userId, { type, title, body, parcelId = null }) {
  try {
    const doc = await Notification.create({
      recipientId: userId,
      type,
      title,
      body,
      parcelId
    });

    if (ioRef) {
      ioRef.to(`user:${userId}`).emit('notification', {
        type,
        title,
        body,
        parcelId: parcelId ? String(parcelId) : undefined,
        _id: String(doc._id),
        seen: false,
        createdAt: doc.createdAt
      });
    }
  } catch (e) {
    console.error('❌ expireParcels notify error:', e);
  }
}

function routeLabel(parcel) {
  return `${parcel.from} → ${parcel.to}`;
}

// დარჩენილი დრო ტექსტად: "45 წუთში", "2 საათში", "1 საათსა და 30 წუთში"
function humanLeft(ms) {
  const totalMin = Math.max(1, Math.ceil(ms / 60000));

  if (totalMin < 60) {
    return `${totalMin} წუთში`;
  }

  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;

  return m ? `${h} საათსა და ${m} წუთში` : `${h} საათში`;
}

// ============================================
// განცხადების წაშლა + დაკავშირებული ჩანაწერების გასუფთავება
// ============================================
async function deleteParcelAndNotify(parcel, filter) {
  const del = await Parcel.deleteOne({
    _id: parcel._id,
    status: 'pending',
    shipDate: parcel.shipDate,
    ...filter
  });

  // თუ ამასობაში მომხმარებელმა შეცვალა/ვინმემ დაიკავა — არ ვშლით
  if (del.deletedCount !== 1) return false;

  await PickupOffer.deleteMany({ parcelId: parcel._id });
  await TripPickupRequest.deleteMany({ parcelId: parcel._id });

  const route = routeLabel(parcel);

  await notify(parcel.senderId, {
    type: 'parcel_deleted',
    title: '🗑️ განცხადება წაიშალა',
    body: `თქვენი განცხადება (${route}) ვადის გასვლის გამო წაიშალა. საჭიროების შემთხვევაში შეგიძლიათ ახალი განცხადება დაამატოთ.`
    // parcelId განზრახ null — განცხადება აღარ არსებობს
  });

  console.log(`🗑️ ვადაგასული განცხადება წაიშალა: ${parcel._id} (${route})`);
  return true;
}

// ============================================
// ერთი განცხადების დამუშავება
// ============================================
async function processParcel(parcel, now) {
  const deadline = getParcelDeadline(parcel.shipDate, parcel.shipTime);
  const route = routeLabel(parcel);

  // ---------- ვადა გავიდა ----------
  if (now.getTime() >= deadline.getTime()) {
    const overdueMs = now.getTime() - deadline.getTime();

    // 🗑️ ძველი განცხადება: ვადა 24 საათზე მეტია გასული და შეღავათი
    // არასდროს დაწყებულა → ვშლით მაშინვე
    if (!parcel.expiredNoticeAt && overdueMs >= STALE_MS) {
      await deleteParcelAndNotify(parcel, { expiredNoticeAt: null });
      return;
    }

    // 1) პირველად: "ვადა გავიდა" + შეღავათის დაწყება
    if (!parcel.expiredNoticeAt) {
      // ატომური "დაკავება" — ორი გაშვება ერთსა და იმავე შეტყობინებას ვერ გააგზავნის
      const r = await Parcel.updateOne(
        { _id: parcel._id, status: 'pending', expiredNoticeAt: null },
        { $set: { expiredNoticeAt: now, expiryWarnedAt: parcel.expiryWarnedAt || now } }
      );

      if (r.modifiedCount === 1) {
        await notify(parcel.senderId, {
          type: 'parcel_expired',
          title: '⚠️ განცხადებას ვადა გაუვიდა',
          body: `თქვენი განცხადების (${route}) ვადა გავიდა. შეცვალეთ გაგზავნის თარიღი 15 წუთის განმავლობაში, თორემ განცხადება წაიშლება.`,
          parcelId: parcel._id
        });
      }
      return;
    }

    // 2) შეღავათი დასრულდა → ვშლით
    const sinceNotice = now.getTime() - new Date(parcel.expiredNoticeAt).getTime();
    if (sinceNotice >= GRACE_MS - DELETE_TOLERANCE_MS) {
      // თუ მომხმარებელმა ამასობაში თარიღი/საათი შეცვალა (ველები განულდა),
      // expiredNoticeAt აღარ დაემთხვევა და წაშლა არ მოხდება
      await deleteParcelAndNotify(parcel, { expiredNoticeAt: parcel.expiredNoticeAt });
    }
    return;
  }

  // ---------- ვადამდე ≤ 1 საათია ----------
  if (!parcel.expiryWarnedAt && now.getTime() >= deadline.getTime() - WARN_BEFORE_MS) {
    const r = await Parcel.updateOne(
      { _id: parcel._id, status: 'pending', expiryWarnedAt: null, expiredNoticeAt: null },
      { $set: { expiryWarnedAt: now } }
    );

    if (r.modifiedCount === 1) {
      const left = humanLeft(deadline.getTime() - now.getTime());

      await notify(parcel.senderId, {
        type: 'parcel_expiring',
        title: '⏳ განცხადებას ვადა ეწურება',
        body: `თქვენს განცხადებას ვადა ეწურება. განაახლეთ ვადა, წინააღმდეგ შემთხვევაში განცხადების თავიდან განთავსება მოგიწევთ.`,
        parcelId: parcel._id
      });
    }
  }
}

// ============================================
// ერთი განცხადების მყისიერი შემოწმება
// (იძახება დადების / რედაქტირების / ხელახლა გამოქვეყნების შემდეგ)
// ============================================
async function checkParcelNow(parcelId) {
  try {
    const parcel = await Parcel.findById(parcelId)
      .select('_id senderId from to status shipDate shipTime expiryWarnedAt expiredNoticeAt')
      .lean();

    if (!parcel || parcel.status !== 'pending') return;

    await processParcel(parcel, new Date());
  } catch (e) {
    console.error('❌ checkParcelNow error:', e);
  }
}

// ============================================
// მთავარი გავლა
// ============================================
async function checkExpiringParcels() {
  try {
    const now = new Date();

    // ყველა ღია განცხადება, რომლის თარიღი უახლოესი ~3 დღეა ან უკვე წარსულშია
    const parcels = await Parcel.find({
      status: 'pending',
      shipDate: { $lte: new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000) }
    })
      .select('_id senderId from to shipDate shipTime expiryWarnedAt expiredNoticeAt')
      .lean();

    for (const parcel of parcels) {
      try {
        await processParcel(parcel, now);
      } catch (e) {
        // ერთი განცხადების შეცდომამ დანარჩენები არ უნდა შეაჩერონ
        console.error(`❌ expireParcels parcel ${parcel._id} error:`, e);
      }
    }
  } catch (e) {
    console.error('❌ checkExpiringParcels error:', e);
  }
}

let started = false;

function startExpireParcelsJob(io) {
  if (started) return;
  started = true;
  ioRef = io || null;

  // ყოველ წუთში, თბილისის დროით
  cron.schedule('* * * * *', checkExpiringParcels, { timezone: 'Asia/Tbilisi' });

  // გაშვებისას ერთხელაც (Render-ი თუ ძილში იყო)
  checkExpiringParcels();
}

module.exports = { startExpireParcelsJob, checkExpiringParcels, checkParcelNow };

