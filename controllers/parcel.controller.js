const { Parcel, DriverTrip, PickupOffer, TripPickupRequest } = require('../models');
const Notification = require('../models/Notification');
const User = require('../models/User');
const { broadcast, sendToUser } = require('../services/push.service');
const { sendPickupSms } = require('../services/pickupSms.service'); // ✅ NEW — ⚠️ შეამოწმე path, თუ სხვაგვარადაა
const { uploadManyToCloudinary } = require('../utils/uploadToCloudinary');
const { getPricingConfig, resolveParcelPrice, calcParcelRecommendation } = require('../utils/pricing');
const {
  isParcelExpired,
  isValidShipTime,
  DEFAULT_SHIP_TIME
} = require('../utils/parcelExpiry');
const { checkParcelNow } = require('../jobs/expireParcels');
const { checkTripNow } = require('../jobs/tripReminders');

// 📸 ერთ ეტაპზე (აღება/ჩაბარება) ერთ მხარეს მაქსიმუმ რამდენი ფოტო შეუძლია
const MAX_HANDOVER_PHOTOS_PER_STAGE = 3;

// 🚗 მგზავრობის "ღია" სტატუსები — საჯაროდ ჩანს და ახალ ნივთს იღებს
const OPEN_TRIP_STATUSES = ['pending', 'active', 'in-progress'];

// ✏️ ტელეფონის ვალიდაცია (ფრონტის isValidPhone-ის ანალოგი, ჰარების გარეშე)
const PHONE_REGEX = /^(\+995)?5\d{8}$/;

// 📏 გზავნილის დასაშვები ზომები
const PARCEL_SIZES = ['small', 'medium', 'large', 'xlarge'];

// ✏️ "დღეს" თბილისის დროით (UTC+4) YYYY-MM-DD ფორმატში (Render UTC-ზე მუშაობს)
function tbilisiTodayStr() {
  return new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

// ⏰ დღევანდელი დღის დასაწყისი თბილისის დროით (Date ობიექტად)
// ტრიპი "ვადაგასულია", თუ მისი departureDate ამაზე ადრეა
function tbilisiStartOfToday() {
  return new Date(`${tbilisiTodayStr()}T00:00:00+04:00`);
}

async function notifyUser(req, userId, payload) {
  try {
    if (!userId || !payload) {
      return;
    }

    let savedDoc = null;

    if (payload.type && payload.type !== 'message') {
      savedDoc = await Notification.create({
        recipientId: userId,

        type: payload.type,
        title: payload.title,
        body: payload.body,

        requestId: payload.requestId || null,
        tripId: payload.tripId || null,
        offerId: payload.offerId || null,
        parcelId: payload.parcelId || null
      });

      console.log(
        `💾 Notification saved: ${savedDoc._id} → recipient=${userId} (${payload.type})`
      );
    }

    const finalPayload = savedDoc
      ? {
          ...payload,
          _id: String(savedDoc._id),
          seen: false,
          createdAt: savedDoc.createdAt
        }
      : payload;

    if (savedDoc && (payload.type === 'pickup_offer' || payload.type === 'trip_pickup_request')) {
      void sendPickupSms(userId, payload);
    }

    if (savedDoc && payload.type === 'pickup_offer' && payload.parcelId) {
      sendToUser(userId, { title: 'გგზავნა', body: 'გაქვთ ნივთის წაღების შეთავაზება.',
        path: '/request/' + String(payload.parcelId) });
    } else if (savedDoc && payload.type === 'trip_pickup_request' && payload.tripId) {
      sendToUser(userId, { title: 'გგზავნა', body: 'გაქვთ ნივთის გატანის მოთხოვნა.',
        path: '/trip/' + String(payload.tripId) });
    }
    const io = req.app.get('io');
    if (io) {
      io.to(`user:${userId}`).emit('notification', finalPayload);
    }
  } catch (e) {
    console.error('❌ notifyUser შეცდომა:', e);
  }
}

// ============================================
// 🏁 მიწოდების საბოლოო დასრულება
// ============================================
// იძახება მაშინ, როცა ორივე მხარემ (მძღოლმა და გამგზავნმა) დაადასტურა.
//
// 1) Parcel ხდება 'delivered' — ამის შემდეგ ის აღარ ჩანს საჯარო სიაში და
//    გამგზავნის "ჩემი განცხადებები"-ში, მაგრამ ბაზაში რჩება, რომ
//    ისტორიაში (წაღებული/გაგზავნილი ნივთები) და შემოსავალში (parcel.value)
//    მონაცემი არ დაიკარგოს.
// 2) მძღოლის შესაბამის მგზავრობას (იგივე მძღოლი + იგივე მარშრუტი) აკლდება
//    ნივთის წონა. თუ ადგილი ამოიწურა — მგზავრობა ხდება 'completed' და
//    ქრება საჯარო სიიდან და მძღოლის "მგზავრობები" ტაბიდან.

async function finalizeDelivery(offer) {
  const parcel = await Parcel.findById(offer.parcelId);
  if (!parcel) return;

  parcel.status = 'delivered';
  parcel.deliveredAt = new Date();
  await parcel.save();

  try {
    // თუ ნივთი კონკრეტულ trip-ზეა მიბმული — ის გამოიყენება, წინააღმდეგ შემთხვევაში ევრისტიკა
    let trip = null;
    if (parcel.acceptedTrip) {
      trip = await DriverTrip.findOne({
        _id: parcel.acceptedTrip,
        status: { $in: OPEN_TRIP_STATUSES }
      });
    }

    if (!trip) {
      trip = await DriverTrip.findOne({
        driverId: offer.driverId,
        from: parcel.from,
        to: parcel.to,
        status: { $in: OPEN_TRIP_STATUSES }
      }).sort({ departureDate: 1 });
    }

    if (!trip) return;

    const remaining = (trip.availableSpace || 0) - (parcel.weight || 0);

    // updateOne — schema-ს min:1 ვალიდაცია არ ეშლება, როცა ადგილი 0-ს აღწევს
    const update = remaining < 1
      ? {
          $set: {
            availableSpace: Math.max(remaining, 0),
            status: 'completed',
            completedAt: new Date()
          }
        }
      : { $set: { availableSpace: remaining } };

    await DriverTrip.updateOne({ _id: trip._id }, update);

    console.log(
      `🏁 Trip ${trip._id}: space ${trip.availableSpace} → ${Math.max(remaining, 0)}` +
      (remaining < 1 ? ' (completed)' : '')
    );
  } catch (e) {
    // ტრიპის განახლების შეცდომამ მიწოდების დასრულება არ უნდა გააფუჭოს
    console.error('❌ finalizeDelivery trip update error:', e);
  }
}


exports.getRecentRequests = async (req, res) => {
  try {
    // ✅ მხოლოდ ღია (pending) განცხადებები — მიღებული/დასრულებული აღარ ჩანს
    const requests = await Parcel.find({ status: 'pending' })
      .populate('senderId', 'firstName lastName email')
      .select('_id from to weight value status createdAt senderId images size offeredPrice priceMode')
      .sort({ createdAt: -1 })
      .limit(6)
      .lean();

    const requestsWithNames = requests.map(r => ({
      ...r,
      senderName: r.senderId
        ? `${r.senderId.firstName} ${r.senderId.lastName}`
        : 'უცნობი გამგზავნი'
    }));

    res.json({
      success: true,
      requests: requestsWithNames
    });
  } catch (error) {
    console.error('Error fetching recent requests:', error);
    res.status(500).json({
      success: false,
      message: 'განცხადებების ჩატვირთვა ვერ მოხერხდა'
    });
  }
};


exports.getRecentTrips = async (req, res) => {
  try {
    // ✅ მხოლოდ ღია მგზავრობები — დასრულებული/გაუქმებული აღარ ჩანს
    // ⏰ ვადაგასული ტრიპი cron-მდეც არ ჩანს (თბილისის დროით დღევანდელი დღის დასაწყისიდან)
    const trips = await DriverTrip.find({
      status: { $in: OPEN_TRIP_STATUSES },
      departureDate: { $gte: tbilisiStartOfToday() }
    })
      .populate('driverId', 'firstName lastName email')
      .populate('acceptedShippings')
      .select('_id driverId from to departureDate availableSpace pricePerKg status acceptedShippings createdAt images')
      .sort({ createdAt: -1 })
      .limit(6)
      .lean();

    const tripsWithNames = trips.map(trip => ({
      ...trip,
      driverName: trip.driverId
        ? `${trip.driverId.firstName} ${trip.driverId.lastName}`
        : 'უცნობი მძღოლი'
    }));

    res.json({
      success: true,
      trips: tripsWithNames
    });
  } catch (error) {
    console.error('Error fetching recent trips:', error);
    res.status(500).json({
      success: false,
      message: 'მგზავრობების ჩატვირთვა ვერ მოხერხდა'
    });
  }
};


exports.createParcelRequest = async (req, res) => {
  try {
    const body = req.body || {};

    const from = String(body.from || '').trim();
    const to = String(body.to || '').trim();
    const description = String(body.description || '').trim();
    const notes = String(body.notes || '').trim();
    const senderPhone = String(body.senderPhone || '').replace(/\s/g, '');
    const recipientPhone = String(body.recipientPhone || '').replace(/\s/g, '');
    const weight = Number(body.weight);

    // ---------- მარშრუტი ----------
    if (!from || !to || from === to) {
      return res.status(400).json({
        success: false,
        message: 'მარშრუტი ვალიდი არ არის'
      });
    }

    // ---------- წონა ----------
    if (!Number.isFinite(weight) || weight < 0.1 || weight > 300) {
      return res.status(400).json({
        success: false,
        message: 'წონა უნდა იყოს 0.1 - 300 კგ'
      });
    }

    // ---------- აღწერა ----------
    if (!description) {
      return res.status(400).json({
        success: false,
        message: 'აღწერის შევსება აუცილებელია'
      });
    }
    if (description.length > 500 || notes.length > 500) {
      return res.status(400).json({
        success: false,
        message: 'აღწერა/შენიშვნა არ უნდა აღემატებოდეს 500 სიმბოლოს'
      });
    }

    // ---------- ნივთის ღირებულება (არასავალდებულო) ----------
    let value;
    const rawValue = body.value;
    if (rawValue !== undefined && rawValue !== null && String(rawValue).trim() !== '') {
      value = Number(rawValue);
      if (!Number.isFinite(value) || value < 1 || value > 1000000) {
        return res.status(400).json({
          success: false,
          message: 'ღირებულება უნდა იყოს 1 - 1,000,000 ₾'
        });
      }
    }

    // ⏰ საათი: თუ არ გადმოეცა — ნაგულისხმევი
    const finalShipTime = body.shipTime ? String(body.shipTime) : DEFAULT_SHIP_TIME;

    if (!isValidShipTime(finalShipTime)) {
      return res.status(400).json({
        success: false,
        message: 'გაგზავნის საათი ვალიდური არ არის'
      });
    }

    // ⚠️ განზრახ არ ვუშვებთ შეცდომას, თუ დრო უკვე გასულია —
    // განცხადება ინახება და მომხმარებელი მაინც იღებს შეტყობინებას
    // (ქვემოთ checkParcelNow), შემდეგ კი 15 წუთი აქვს შესაცვლელად.

    // ---------- ზომა (არასავალდებულო) ----------
    let size;
    if (body.size !== undefined && body.size !== null && String(body.size).trim() !== '') {
      size = String(body.size).trim();
      if (!PARCEL_SIZES.includes(size)) {
        return res.status(400).json({
          success: false,
          message: 'ზომა ვალიდური არ არის'
        });
      }
    }

    // ---------- ტელეფონები ----------
    if (!PHONE_REGEX.test(senderPhone)) {
      return res.status(400).json({
        success: false,
        message: 'თქვენი ტელეფონი ვალიდი არ არის'
      });
    }
    if (!PHONE_REGEX.test(recipientPhone)) {
      return res.status(400).json({
        success: false,
        message: 'მიმღების ტელეფონი ვალიდი არ არის'
      });
    }

    // ---------- თარიღი ----------
    const parsedDate = new Date(body.shipDate);
    if (!body.shipDate || isNaN(parsedDate.getTime())) {
      return res.status(400).json({
        success: false,
        message: 'თარიღი ვალიდური არ არის'
      });
    }
    // ---------- 💰 ფასი: რეკომენდაციას და priceMode-ს სერვერი ადგენს ----------
    const config = await getPricingConfig();
    const priceResult = resolveParcelPrice(config, {
      from,
      to,
      weight,
      offeredPrice: body.offeredPrice,
      negotiable: body.priceMode === 'negotiable'
    });

    if (!priceResult.ok) {
      return res.status(400).json({
        success: false,
        code: priceResult.code,
        message: priceResult.message
      });
    }

    // ---------- ფოტოები ----------
    let imageUrls = [];
    try {
      imageUrls = await uploadManyToCloudinary(req.files, 'ggzavna/parcels');
    } catch (uploadError) {
      console.error('❌ Cloudinary upload error (parcel):', uploadError);
      return res.status(500).json({
        success: false,
        message: 'ფოტოების ატვირთვა ვერ მოხერხდა'
      });
    }

    const parcel = new Parcel({
      senderId: req.userId,
      senderPhone,
      recipientPhone,
      from,
      to,
      shipDate: parsedDate,
      shipTime: finalShipTime,
      description,
      weight,
      value,
      size,
      offeredPrice: priceResult.offeredPrice,
      priceMode: priceResult.priceMode,
      recommendedPrice: priceResult.recommendedPrice,
      notes,
      images: imageUrls,
      status: 'pending',
      createdAt: new Date()
    });

    await parcel.save();
    broadcast('driver', req.userId, { title: 'გგზავნა',
      body: 'ახალი ნივთია გასაგზავნი: ' + parcel.from + ' → ' + parcel.to + '.',
      path: '/request/' + String(parcel._id) });

    // ⏳ მყისიერი შემოწმება: თუ ვადამდე ≤ 2 საათია ან ვადა უკვე გასულია,
    // შეტყობინება მაშინვე მიდის (5 წუთს/1 წუთს აღარ ელოდება)
    checkParcelNow(parcel._id);

    res.status(201).json({
      success: true,
      requestId: parcel._id,
      data: parcel,
      message: 'განცხადება წარმატებით დაიდო!'
    });
  } catch (error) {
    console.error('Error creating parcel request:', error);
    if (error.name === 'ValidationError') {
      return res.status(400).json({
        success: false,
        message: error.message || 'მონაცემები ვალიდური არ არის'
      });
    }
    res.status(500).json({
      success: false,
      message: 'განცხადება ვერ დამატდა'
    });
  }
};


exports.getUserRequests = async (req, res) => {
  try {
    const userId = req.userId;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: 'არ ხართ ავტორიზებული'
      });
    }

    // ✅ დასრულებული (delivered) განცხადებები აქედან ქრება და
    // "გაგზავნილი ნივთების" ისტორიაში (my-sent-completed) გადადის
    // ✏️ რედაქტირებისთვის საჭირო ველებიც ბრუნდება (ფასი და ზომაც)
    const requests = await Parcel.find({ senderId: userId, status: { $ne: 'delivered' } })
      .select('_id from to weight value status createdAt images shipDate shipTime description senderPhone recipientPhone notes size offeredPrice priceMode recommendedPrice')
      .sort({ createdAt: -1 })
      .lean();

    res.json({
      success: true,
      requests: requests || []
    });
  } catch (error) {
    console.error('Error fetching user requests:', error);
    res.status(500).json({
      success: false,
      message: 'განცხადებების ჩატვირთვა წარუმატებელი'
    });
  }
};


exports.getParcelRequestById = async (req, res) => {
  try {
    const { requestId } = req.params;

    const parcel = await Parcel.findById(requestId)
      .populate('senderId', 'firstName lastName')
      .lean();

    if (!parcel) {
      return res.status(404).json({
        success: false,
        message: 'განცხადება ვერ მოიძებნა'
      });
    }

    const data = {
      ...parcel,
      senderName: parcel.senderId
        ? `${parcel.senderId.firstName} ${parcel.senderId.lastName}`
        : parcel.senderName || 'უცნობი გამგზავნი'
    };

    res.json({
      success: true,
      data
    });
  } catch (error) {
    console.error('Error fetching parcel request by id:', error);
    if (error.name === 'CastError') {
      return res.status(404).json({
        success: false,
        message: 'განცხადება ვერ მოიძებნა'
      });
    }
    res.status(500).json({
      success: false,
      message: 'განცხადების ჩატვირთვა ვერ მოხერხდა'
    });
  }
};


exports.updateParcelStatus = async (req, res) => {
  try {
    const { requestId } = req.params;
    const { status } = req.body;

    const allowedStatuses = ['pending', 'accepted', 'in-transit', 'delivered', 'cancelled'];
    if (!allowedStatuses.includes(status)) {
      return res.status(400).json({
        success: false,
        message: 'სტატუსი ვალიდური არ არის'
      });
    }

    const parcel = await Parcel.findById(requestId);
    if (!parcel) {
      return res.status(404).json({
        success: false,
        message: 'განცხადება ვერ მოიძებნა'
      });
    }

    if (parcel.senderId.toString() !== req.userId) {
      return res.status(403).json({
        success: false,
        message: 'თქვენ არ გაქვთ ამ განცხადების რედაქტირების უფლება'
      });
    }

    parcel.status = status;
    if (status === 'delivered') {
      parcel.deliveredAt = new Date();
    }
    await parcel.save();

    res.json({
      success: true,
      data: parcel,
      message: 'სტატუსი წარმატებით განახლდა'
    });
  } catch (error) {
    console.error('Error updating parcel status:', error);
    if (error.name === 'CastError') {
      return res.status(404).json({
        success: false,
        message: 'განცხადება ვერ მოიძებნა'
      });
    }
    res.status(500).json({
      success: false,
      message: 'სტატუსის განახლება ვერ მოხერხდა'
    });
  }
};

// ============================================
// SENDER - განცხადების რედაქტირება (მხოლოდ pending)
// ============================================
// ✏️ PUT /api/parcels/request/:requestId

exports.updateParcelRequest = async (req, res) => {
  try {
    const { requestId } = req.params;
    const body = req.body || {};

    const parcel = await Parcel.findById(requestId);
    if (!parcel) {
      return res.status(404).json({
        success: false,
        message: 'განცხადება ვერ მოიძებნა'
      });
    }

    if (parcel.senderId.toString() !== String(req.userId)) {
      return res.status(403).json({
        success: false,
        message: 'თქვენ არ გაქვთ ამ განცხადების რედაქტირების უფლება'
      });
    }

    if (parcel.status && parcel.status !== 'pending') {
      return res.status(400).json({
        success: false,
        message: 'განცხადების რედაქტირება შეუძლებელია — მძღოლი უკვე დათანხმდა'
      });
    }

    // ✅ მხოლოდ დაშვებული ველები (images, status, senderId და სხვა არ იცვლება)
    const updates = {};
    const unsets = {};

    const from = body.from !== undefined ? String(body.from).trim() : parcel.from;
    const to = body.to !== undefined ? String(body.to).trim() : parcel.to;

    if (!from || !to || from === to) {
      return res.status(400).json({
        success: false,
        message: 'მარშრუტი ვალიდი არ არის'
      });
    }
    updates.from = from;
    updates.to = to;

    let finalWeight = parcel.weight;
    if (body.weight !== undefined) {
      const weight = Number(body.weight);
      if (!Number.isFinite(weight) || weight < 0.1 || weight > 300) {
        return res.status(400).json({
          success: false,
          message: 'წონა უნდა იყოს 0.1 - 300 კგ'
        });
      }
      updates.weight = weight;
      finalWeight = weight;
    }

    // ნივთის ღირებულება — არასავალდებულო (ცარიელი = მოშორება)
    if (body.value !== undefined) {
      const rawValue = body.value;
      if (rawValue === null || String(rawValue).trim() === '') {
        unsets.value = '';
      } else {
        const value = Number(rawValue);
        if (!Number.isFinite(value) || value < 1 || value > 1000000) {
          return res.status(400).json({
            success: false,
            message: 'ღირებულება უნდა იყოს 1 - 1,000,000 ₾'
          });
        }
        updates.value = value;
      }
    }

    // ზომა — არასავალდებულო (ცარიელი = მოშორება)
    if (body.size !== undefined) {
      const rawSize = body.size === null ? '' : String(body.size).trim();
      if (rawSize === '') {
        unsets.size = '';
      } else if (!PARCEL_SIZES.includes(rawSize)) {
        return res.status(400).json({
          success: false,
          message: 'ზომა ვალიდური არ არის'
        });
      } else {
        updates.size = rawSize;
      }
    }

    // ⏰ საათი
    let effectiveTime = parcel.shipTime || DEFAULT_SHIP_TIME;
    let timeChanged = false;

    if (body.shipTime !== undefined) {
      if (!isValidShipTime(body.shipTime)) {
        return res.status(400).json({
          success: false,
          message: 'გაგზავნის საათი ვალიდური არ არის'
        });
      }
      timeChanged = String(body.shipTime) !== effectiveTime;
      effectiveTime = String(body.shipTime);
      updates.shipTime = effectiveTime;
    }

    // 📅 თარიღი
    let effectiveDate = parcel.shipDate;
    let dateChanged = false;

    if (body.shipDate !== undefined) {
      const newDate = new Date(body.shipDate);
      if (isNaN(newDate.getTime())) {
        return res.status(400).json({
          success: false,
          message: 'თარიღი ვალიდური არ არის'
        });
      }

      const newStr = newDate.toISOString().slice(0, 10);
      const oldStr = parcel.shipDate ? new Date(parcel.shipDate).toISOString().slice(0, 10) : '';
      dateChanged = newStr !== oldStr;

      // წარსული თარიღი დაშვებულია მხოლოდ თუ თარიღი არ შეუცვლია
      if (dateChanged && newStr < tbilisiTodayStr()) {
        return res.status(400).json({
          success: false,
          message: 'გაგზავნის თარიღი არ შეიძლება იყოს წარსულში'
        });
      }

      effectiveDate = newDate;
      updates.shipDate = newDate;
    }

    // ⏳ საბოლოო თარიღი+საათი არ უნდა იყოს გასული
    // (თორემ განცხადება მაინც წაიშლებოდა — ამიტომ მომხმარებელი ახალ დროს ირჩევს)
    if (isParcelExpired(effectiveDate, effectiveTime)) {
      return res.status(400).json({
        success: false,
        code: 'SHIP_DATE_EXPIRED',
        message: 'გაგზავნის დრო უკვე გავიდა — აირჩიეთ მომდევნო დრო'
      });
    }

    // 🔄 თარიღი ან საათი შეიცვალა → გაფრთხილებების ციკლი თავიდან იწყება
    if (dateChanged || timeChanged) {
      updates.expiryWarnedAt = null;
      updates.expiredNoticeAt = null;
    }

    if (body.senderPhone !== undefined) {
      const phone = String(body.senderPhone).replace(/\s/g, '');
      if (!PHONE_REGEX.test(phone)) {
        return res.status(400).json({
          success: false,
          message: 'გამგზავნის ტელეფონი არასწორია'
        });
      }
      updates.senderPhone = phone;
    }

    if (body.recipientPhone !== undefined) {
      const phone = String(body.recipientPhone).replace(/\s/g, '');
      if (!PHONE_REGEX.test(phone)) {
        return res.status(400).json({
          success: false,
          message: 'მიმღების ტელეფონი არასწორია'
        });
      }
      updates.recipientPhone = phone;
    }

    if (body.description !== undefined) {
      const description = String(body.description).trim();
      if (description.length > 500) {
        return res.status(400).json({
          success: false,
          message: 'აღწერა არ უნდა აღემატებოდეს 500 სიმბოლოს'
        });
      }
      updates.description = description;
    }

    if (body.notes !== undefined) {
      const notes = String(body.notes).trim();
      if (notes.length > 500) {
        return res.status(400).json({
          success: false,
          message: 'შენიშვნა არ უნდა აღემატებოდეს 500 სიმბოლოს'
        });
      }
      updates.notes = notes;
    }

    // ============ 💰 ფასი ============
    const config = await getPricingConfig();

    const routeOrWeightChanged =
      from !== parcel.from || to !== parcel.to || Number(finalWeight) !== Number(parcel.weight);

    const priceFieldsSent =
      body.offeredPrice !== undefined || body.priceMode !== undefined;

    if (priceFieldsSent) {
      // გამგზავნმა ფასი/რეჟიმი პირდაპირ გამოაგზავნა → სერვერი ხელახლა ადგენს priceMode-ს
      const priceResult = resolveParcelPrice(config, {
        from,
        to,
        weight: finalWeight,
        offeredPrice: body.offeredPrice,
        negotiable: body.priceMode === 'negotiable'
      });

      if (!priceResult.ok) {
        return res.status(400).json({
          success: false,
          code: priceResult.code,
          message: priceResult.message
        });
      }

      updates.offeredPrice = priceResult.offeredPrice;
      updates.priceMode = priceResult.priceMode;
      updates.recommendedPrice = priceResult.recommendedPrice;
    } else if (routeOrWeightChanged) {
      // ფასი არ გამოუგზავნია, მაგრამ მარშრუტი/წონა შეიცვალა
      const rec = calcParcelRecommendation(config, from, to, finalWeight);
      updates.recommendedPrice = rec ? rec.total : null;

      // ავტომატური ფასი რჩება ავტომატურად; ხელით დაწესებულს/შეთანხმებით რეჟიმს არ ვეხებით
      if (parcel.priceMode === 'auto' && rec) {
        updates.offeredPrice = rec.total;
      }
    }

    const updateDoc = { $set: updates };
    if (Object.keys(unsets).length > 0) {
      updateDoc.$unset = unsets;
    }

    // ატომური განახლება: თუ ამასობაში მძღოლი დათანხმდა (status შეიცვალა),
    // ან cron-მა განცხადება წაშალა, განახლება არ მოხდება
    const updated = await Parcel.findOneAndUpdate(
      {
        _id: requestId,
        senderId: req.userId,
        status: 'pending'
      },
      updateDoc,
      { new: true, runValidators: true }
    ).lean();

    if (!updated) {
      return res.status(400).json({
        success: false,
        message: 'განცხადების რედაქტირება შეუძლებელია — მისი სტატუსი შეიცვალა'
      });
    }

    // ⏳ ახალი დრო თუ ვადამდე ≤ 2 საათშია, გაფრთხილება მაშინვე მოვა
    if (dateChanged || timeChanged) {
      checkParcelNow(updated._id);
    }

    res.json({
      success: true,
      data: updated,
      message: 'განცხადება წარმატებით განახლდა'
    });
  } catch (error) {
    console.error('Error updating parcel request:', error);
    if (error.name === 'CastError') {
      return res.status(404).json({
        success: false,
        message: 'განცხადება ვერ მოიძებნა'
      });
    }
    if (error.name === 'ValidationError') {
      return res.status(400).json({
        success: false,
        message: error.message || 'მონაცემები ვალიდური არ არის'
      });
    }
    res.status(500).json({
      success: false,
      message: 'განცხადების განახლება ვერ მოხერხდა'
    });
  }
};

// ============================================
// SENDER - განცხადების ხელახლა გამოქვეყნება
// ============================================

exports.republishRequest = async (req, res) => {
  try {
    const { requestId } = req.params;

    const parcel = await Parcel.findById(requestId);
    if (!parcel) {
      return res.status(404).json({
        success: false,
        message: 'განცხადება ვერ მოიძებნა'
      });
    }

    if (parcel.senderId.toString() !== req.userId) {
      return res.status(403).json({
        success: false,
        message: 'თქვენ არ გაქვთ ამ განცხადების რედაქტირების უფლება'
      });
    }

    parcel.status = 'pending';
    parcel.acceptedBy = null;
    parcel.acceptedTrip = null;
    parcel.acceptedAt = null;
    parcel.createdAt = new Date();
    parcel.expiryWarnedAt = null;
    parcel.expiredNoticeAt = null;
    await parcel.save();

    // ⏳ თუ თარიღი უკვე გასულია/ახლოვდება — შეტყობინება მაშინვე მოვა
    checkParcelNow(parcel._id);

    res.json({
      success: true,
      data: parcel,
      message: 'განცხადება წარმატებით გამოქვეყნდა'
    });
  } catch (error) {
    console.error('Error republishing request:', error);
    if (error.name === 'CastError') {
      return res.status(404).json({
        success: false,
        message: 'განცხადება ვერ მოიძებნა'
      });
    }
    res.status(500).json({
      success: false,
      message: 'ხელახლა გამოქვეყნება ვერ მოხერხდა'
    });
  }
};

// ============================================
// SENDER - განცხადების წაშლა (მხოლოდ sender-მა)
// ============================================

exports.deleteParcelRequest = async (req, res) => {
  try {
    const { requestId } = req.params;

    const parcel = await Parcel.findById(requestId);
    if (!parcel) {
      return res.status(404).json({
        success: false,
        message: 'განცხადება ვერ მოიძებნა'
      });
    }

    if (parcel.senderId.toString() !== req.userId) {
      return res.status(403).json({
        success: false,
        message: 'თქვენ არ გაქვთ ამ განცხადების წაშლის უფლება'
      });
    }

    // ✅ მიღებული/გზაში მყოფი/დასრულებული განცხადების წაშლა არ შეიძლება —
    // სხვაგვარად მძღოლის ისტორია და შემოსავალი დაიკარგებოდა
    if (['accepted', 'in-transit', 'delivered'].includes(parcel.status)) {
      return res.status(400).json({
        success: false,
        message: 'ამ განცხადების წაშლა ახლა შეუძლებელია — ის უკვე მიღებულია ან დასრულებულია'
      });
    }

    // თუ განცხადება უკვე მძღოლის ტრიპზეა მიბმული — გავასუფთაოთ იქიდანაც
    if (parcel.acceptedTrip) {
      const trip = await DriverTrip.findById(parcel.acceptedTrip);
      if (trip) {
        trip.acceptedShippings = trip.acceptedShippings.filter(
          id => id.toString() !== parcel._id.toString()
        );
        trip.availableSpace = (trip.availableSpace || 0) + (parcel.weight || 0);
        await trip.save();
      }
    }

    await Parcel.findByIdAndDelete(requestId);

    res.json({
      success: true,
      message: 'განცხადება წარმატებით წაიშალა'
    });
  } catch (error) {
    console.error('Error deleting parcel request:', error);
    if (error.name === 'CastError') {
      return res.status(404).json({
        success: false,
        message: 'განცხადება ვერ მოიძებნა'
      });
    }
    res.status(500).json({
      success: false,
      message: 'განცხადების წაშლა ვერ მოხერხდა'
    });
  }
};

// ============================================
// DRIVER - ტრიპის შექმნა
// ============================================
// 💰 ფასი: "შეთანხმებით" = pricePerKg არ არის გადმოცემული (→ null).
// ზღვრის (+30%) შემოწმებას tripPricing.middleware აკეთებს კონტროლერამდე;
// აქ რჩება ძირითადი ვალიდაცია, რომ middleware-ის გარეშეც არასწორი ფასი არ გაიაროს.

exports.createTrip = async (req, res) => {
  try {
    const {
      from,
      to,
      departureDate,
      departureTime, // ✅ NEW
      availableSpace,
      pricePerKg,
      personalNumber,
      senderPhone,
      carModel,
      carPlate,
      comments,
      status
    } = req.body;

    if (!from || !to || from === to) {
      return res.status(400).json({
        success: false,
        message: 'მარშრუტი ვალიდი არ არის'
      });
    }

    // ✅ NEW: გასვლის საათი (არასავალდებულო, თუ გადმოეცა — უნდა იყოს "HH:MM")
    if (departureTime && !isValidShipTime(departureTime)) {
      return res.status(400).json({
        success: false,
        message: 'გასვლის საათი ვალიდური არ არის'
      });
    }

    if (availableSpace < 1 || availableSpace > 1000) {
      return res.status(400).json({
        success: false,
        message: 'ადგილი უნდა იყოს 1 - 1000 კგ'
      });
    }

    // 💰 ფასი სურვილისამებრია: null/undefined/'' = "შეთანხმებით".
    // (ძველი `pricePerKg < 0.1` null-ზე true-ს აბრუნებდა და "შეთანხმებით" ეჯახებოდა)
    const priceMissing =
      pricePerKg === undefined || pricePerKg === null || pricePerKg === '';

    if (!priceMissing && !(Number(pricePerKg) >= 0.1)) {
      return res.status(400).json({
        success: false,
        message: 'ფასი უნდა იყოს მინიმუმ 0.1 ₾/კგ'
      });
    }

    // ✅ ატვირთული მანქანის ფოტოები Cloudinary-ზე იტვირთება (memory buffer-იდან)
    // და მუდმივი https URL-ები ბრუნდება, რომლებიც Mongo-ში ინახება
    let imageUrls = [];
    try {
      imageUrls = await uploadManyToCloudinary(req.files, 'ggzavna/trips');
    } catch (uploadError) {
      console.error('❌ Cloudinary upload error (trip):', uploadError);
      return res.status(500).json({
        success: false,
        message: 'ფოტოების ატვირთვა ვერ მოხერხდა'
      });
    }

    const trip = new DriverTrip({
      driverId: req.userId,
      from,
      to,
      departureDate: new Date(departureDate),
      departureTime: departureTime ? String(departureTime) : '', // ✅ NEW
      availableSpace,
      pricePerKg: priceMissing ? null : Number(pricePerKg),
      personalNumber,
      senderPhone,
      carModel: carModel || '',
      carPlate: carPlate || '',
      comments: comments || '',
      images: imageUrls,
      status: status || 'pending',
      acceptedShippings: [],
      createdAt: new Date()
    });

    await trip.save();
    if (OPEN_TRIP_STATUSES.includes(trip.status)) {
      broadcast('sender', req.userId, { title: 'გგზავნა',
        body: 'ახალი მგზავრობა: ' + trip.from + ' → ' + trip.to + '.',
        path: '/trip/' + String(trip._id) });
    }

    // 🔔 ✅ NEW: თუ გასვლამდე ≤ 1 საათია, შეხსენება მაშინვე მოვა
    checkTripNow(trip._id);

    res.status(201).json({
      success: true,
      tripId: trip._id,
      data: trip,
      message: 'მგზავრობა წარმატებით განთავსდა!'
    });
  } catch (error) {
    console.error('Error creating trip:', error);
    res.status(500).json({
      success: false,
      message: 'მგზავრობა ვერ განთავსდა'
    });
  }
};


// ============================================
// DRIVER - ჩემი მგზავრობები (Authenticated)
// ============================================

exports.getDriverTrips = async (req, res) => {
  try {
    const driverId = req.userId;

    if (!driverId) {
      return res.status(401).json({
        success: false,
        message: 'არ ხართ ავტორიზებული'
      });
    }

    // ✅ დასრულებული (completed) მგზავრობები "მგზავრობები" ტაბიდან ქრება
    const trips = await DriverTrip.find({ driverId, status: { $ne: 'completed' } })
      .populate('acceptedShippings')
      .sort({ createdAt: -1 })
      .lean();

    res.json({
      success: true,
      trips: trips || [],
      message: 'მგზავრობები დაიტვირთა'
    });
  } catch (error) {
    console.error('Error fetching driver trips:', error);
    res.status(500).json({
      success: false,
      message: 'მგზავრობების ჩატვირთვა ვერ მოხერხდა'
    });
  }
};

// ============================================
// DRIVER - კონკრეტული ტრიპის ნახვა (მხოლოდ მისი)
// ============================================

exports.getTrip = async (req, res) => {
  try {
    const { tripId } = req.params;

    const trip = await DriverTrip.findById(tripId)
      .populate('acceptedShippings')
      .populate('driverId', 'firstName lastName')
      .lean();

    if (!trip) {
      return res.status(404).json({
        success: false,
        message: 'მგზავრობა ვერ მოიძებნა'
      });
    }

    if (trip.driverId && trip.driverId._id.toString() !== req.userId) {
      return res.status(403).json({
        success: false,
        message: 'თქვენ არ გაქვთ ამ მგზავრობის ნახვის უფლება'
      });
    }

    const data = {
      ...trip,
      driverName: trip.driverId
        ? `${trip.driverId.firstName} ${trip.driverId.lastName}`
        : 'უცნობი მძღოლი'
    };

    res.json({
      success: true,
      data
    });
  } catch (error) {
    console.error('Error fetching trip:', error);
    if (error.name === 'CastError') {
      return res.status(404).json({
        success: false,
        message: 'მგზავრობა ვერ მოიძებნა'
      });
    }
    res.status(500).json({
      success: false,
      message: 'მგზავრობის ჩატვირთვა ვერ მოხერხდა'
    });
  }
};

// ============================================
// PUBLIC - კონკრეტული ტრიპის ნახვა (ID-ით, ავტორიზაციის გარეშე)
// ============================================

exports.getTripDetailsPublic = async (req, res) => {
  try {
    const { tripId } = req.params;

    const trip = await DriverTrip.findById(tripId)
      .populate('acceptedShippings')
      .populate('driverId', 'firstName lastName')
      .lean();

    if (!trip) {
      return res.status(404).json({
        success: false,
        message: 'მგზავრობა ვერ მოიძებნა'
      });
    }

    // ⏰ ვადაგასული ღია ტრიპი საჯაროდ აღარ ჩანს
    // (მიღებული ნივთის მქონე ან დასრულებულ ტრიპს არ ვეხებით)
    const isOpen = OPEN_TRIP_STATUSES.includes(trip.status);
    const isExpired = trip.departureDate && new Date(trip.departureDate) < tbilisiStartOfToday();

    if (isOpen && isExpired && !(trip.acceptedShippings || []).length) {
      return res.status(404).json({
        success: false,
        message: 'მგზავრობა ვერ მოიძებნა'
      });
    }

    const data = {
      ...trip,
      driverName: trip.driverId
        ? `${trip.driverId.firstName} ${trip.driverId.lastName}`
        : 'უცნობი მძღოლი'
    };

    res.json({
      success: true,
      data
    });
  } catch (error) {
    console.error('Error fetching public trip details:', error);
    if (error.name === 'CastError') {
      return res.status(404).json({
        success: false,
        message: 'მგზავრობა ვერ მოიძებნა'
      });
    }
    res.status(500).json({
      success: false,
      message: 'მგზავრობის ჩატვირთვა ვერ მოხერხდა'
    });
  }
};

// ============================================
// DRIVER - ტრიპის განახლება
// ============================================
// 💰 pricePerKg-ის ვალიდაციას (ზღვარი, უცნობი ქალაქი) tripPricing.middleware აკეთებს
// კონტროლერამდე და ფასს ნორმალიზებულს (number | null) გვიგზავნის.

exports.updateTrip = async (req, res) => {
  try {
    const { tripId } = req.params;
    const updates = req.body || {};

    const trip = await DriverTrip.findById(tripId);
    if (!trip) {
      return res.status(404).json({
        success: false,
        message: 'მგზავრობა ვერ მოიძებნა'
      });
    }

    if (trip.driverId.toString() !== req.userId) {
      return res.status(403).json({
        success: false,
        message: 'თქვენ არ გაქვთ ამ მგზავრობის რედაქტირების უფლება'
      });
    }

    // ✅ დაცული ველები, რომლების პირდაპირ overwrite არ შეიძლება
    delete updates.driverId;
    delete updates._id;
    delete updates.acceptedShippings;
    delete updates.createdAt;
    delete updates.reminderSentFor; // კლიენტმა არ უნდა შეცვალოს
    delete updates.expiredNoticeAt;

    // ✅ NEW: გასვლის საათის ვალიდაცია
    if (updates.departureTime && !isValidShipTime(updates.departureTime)) {
      return res.status(400).json({
        success: false,
        message: 'გასვლის საათი ვალიდური არ არის'
      });
    }

    const dateChanged = updates.departureDate !== undefined &&
      new Date(updates.departureDate).getTime() !== new Date(trip.departureDate).getTime();
    const timeChanged = updates.departureTime !== undefined &&
      String(updates.departureTime) !== String(trip.departureTime || '');

    if (dateChanged || timeChanged) {
      trip.expiredNoticeAt = null;
      trip.reminderSentFor = null;
    }

    Object.assign(trip, updates);
    await trip.save();

    // 🔔 ✅ NEW: თარიღი/საათი შეიცვალა → შეხსენება თავიდან გამოითვლება
    // (reminderSentFor ინახავს კონკრეტულ გასვლის დროს, ამიტომ ახალ დროზე ისევ გაიგზავნება)
    checkTripNow(trip._id);

    res.json({
      success: true,
      data: trip,
      message: 'მგზავრობა წარმატებით განახლდა'
    });
  } catch (error) {
    console.error('Error updating trip:', error);
    if (error.name === 'CastError') {
      return res.status(404).json({
        success: false,
        message: 'მგზავრობა ვერ მოიძებნა'
      });
    }
    res.status(500).json({
      success: false,
      message: 'მგზავრობის განახლება ვერ მოხერხდა'
    });
  }
};

// ============================================
// DRIVER - ტრიპის გაუქმება
// ============================================

exports.cancelTrip = async (req, res) => {
  try {
    const { tripId } = req.params;

    const trip = await DriverTrip.findById(tripId);
    if (!trip) {
      return res.status(404).json({
        success: false,
        message: 'მგზავრობა ვერ მოიძებნა'
      });
    }

    if (trip.driverId.toString() !== req.userId) {
      return res.status(403).json({
        success: false,
        message: 'თქვენ არ გაქვთ ამ მგზავრობის გაუქმების უფლება'
      });
    }

    trip.status = 'cancelled';
    await trip.save();

    res.json({
      success: true,
      data: trip,
      message: 'მგზავრობა გაუქმდა'
    });
  } catch (error) {
    console.error('Error cancelling trip:', error);
    if (error.name === 'CastError') {
      return res.status(404).json({
        success: false,
        message: 'მგზავრობა ვერ მოიძებნა'
      });
    }
    res.status(500).json({
      success: false,
      message: 'მგზავრობის გაუქმება ვერ მოხერხდა'
    });
  }
};

// ============================================
// DRIVER - ტრიპის დასრულება
// ============================================

exports.completeTrip = async (req, res) => {
  try {
    const { tripId } = req.params;

    const trip = await DriverTrip.findById(tripId);
    if (!trip) {
      return res.status(404).json({
        success: false,
        message: 'მგზავრობა ვერ მოიძებნა'
      });
    }

    if (trip.driverId.toString() !== req.userId) {
      return res.status(403).json({
        success: false,
        message: 'თქვენ არ გაქვთ ამ მგზავრობის დასრულების უფლება'
      });
    }

    trip.status = 'completed';
    trip.completedAt = new Date();
    await trip.save();

    res.json({
      success: true,
      data: trip,
      message: 'მგზავრობა დასრულდა'
    });
  } catch (error) {
    console.error('Error completing trip:', error);
    if (error.name === 'CastError') {
      return res.status(404).json({
        success: false,
        message: 'მგზავრობა ვერ მოიძებნა'
      });
    }
    res.status(500).json({
      success: false,
      message: 'მგზავრობის დასრულება ვერ მოხერხდა'
    });
  }
};

// ============================================
// DRIVER - ტრიპის წაშლა (მხოლოდ driver-მა)
// ============================================

exports.deleteTrip = async (req, res) => {
  try {
    const { tripId } = req.params;

    const trip = await DriverTrip.findById(tripId);
    if (!trip) {
      return res.status(404).json({
        success: false,
        message: 'მგზავრობა ვერ მოიძებნა'
      });
    }

    if (trip.driverId.toString() !== req.userId) {
      return res.status(403).json({
        success: false,
        message: 'თქვენ არ გაქვთ ამ მგზავრობის წაშლის უფლება'
      });
    }

    if (trip.acceptedShippings && trip.acceptedShippings.length > 0) {
      await Parcel.updateMany(
        { _id: { $in: trip.acceptedShippings } },
        {
          $set: {
            status: 'pending',
            acceptedBy: null,
            acceptedTrip: null,
            acceptedAt: null
          }
        }
      );
    }

    await DriverTrip.findByIdAndDelete(tripId);

    res.json({
      success: true,
      message: 'მგზავრობა წარმატებით წაიშალა'
    });
  } catch (error) {
    console.error('Error deleting trip:', error);
    if (error.name === 'CastError') {
      return res.status(404).json({
        success: false,
        message: 'მგზავრობა ვერ მოიძებნა'
      });
    }
    res.status(500).json({
      success: false,
      message: 'მგზავრობის წაშლა ვერ მოხერხდა'
    });
  }
};

// ============================================
// DRIVER - სტატისტიკა (Authenticated)
// ============================================

exports.getDriverStats = async (req, res) => {
  try {
    const driverId = req.userId;

    if (!driverId) {
      return res.status(401).json({
        success: false,
        message: 'არ ხართ ავტორიზებული'
      });
    }

    const completedTrips = await DriverTrip.countDocuments({
      driverId,
      status: 'completed'
    });

    const allTrips = await DriverTrip.find({ driverId }).populate('acceptedShippings');

    let currentEarnings = 0;
    allTrips.forEach(trip => {
      if (trip.acceptedShippings && trip.acceptedShippings.length > 0) {
        trip.acceptedShippings.forEach(shipping => {
          const weight = shipping.weight || 0;
          const price = trip.pricePerKg || 0;
          currentEarnings += weight * price;
        });
      }
    });

    const activeTripDoc = allTrips.find(t => t.status === 'active');

    const stats = {
      completedTrips: completedTrips || 0,
      averageRating: 4.8,
      reviewCount: Math.floor(Math.random() * 100),
      currentEarnings: parseFloat(currentEarnings.toFixed(2)),
      earningsTrend: '📈 12%',
      hasActiveTrip: !!activeTripDoc,
      activeTrip: activeTripDoc
        ? {
            from: activeTripDoc.from,
            to: activeTripDoc.to,
            distance: 0,
            estimatedTime: 0
          }
        : undefined
    };

    res.json({
      success: true,
      stats
    });
  } catch (error) {
    console.error('Error fetching driver stats:', error);
    res.status(500).json({
      success: false,
      message: 'სტატისტიკის ჩატვირთვა ვერ მოხერხდა'
    });
  }
};

// ============================================
// DRIVER - შემოსავლის ანგარიში
// ============================================

exports.getEarningsReport = async (req, res) => {
  try {
    const driverId = req.userId;
    const { period } = req.query; // 'week' | 'month' | 'all'

    const now = new Date();
    let fromDate = null;

    if (period === 'week') {
      fromDate = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    } else if (period === 'month') {
      fromDate = new Date(now.getFullYear(), now.getMonth() - 1, now.getDate());
    }

    const query = { driverId, status: 'completed' };
    if (fromDate) {
      query.completedAt = { $gte: fromDate };
    }

    const trips = await DriverTrip.find(query).populate('acceptedShippings').lean();

    let totalEarnings = 0;
    const breakdown = trips.map(trip => {
      let tripEarnings = 0;
      (trip.acceptedShippings || []).forEach(shipping => {
        tripEarnings += (shipping.weight || 0) * (trip.pricePerKg || 0);
      });
      totalEarnings += tripEarnings;
      return {
        tripId: trip._id,
        from: trip.from,
        to: trip.to,
        completedAt: trip.completedAt,
        earnings: parseFloat(tripEarnings.toFixed(2))
      };
    });

    res.json({
      success: true,
      data: {
        period: period || 'all',
        totalEarnings: parseFloat(totalEarnings.toFixed(2)),
        trips: breakdown
      }
    });
  } catch (error) {
    console.error('Error fetching earnings report:', error);
    res.status(500).json({
      success: false,
      message: 'შემოსავლის ანგარიშის ჩატვირთვა ვერ მოხერხდა'
    });
  }
};

// ============================================
// DRIVER - შეფასებების ნახვა
// ============================================

exports.getDriverReviews = async (req, res) => {
  try {
    // ⚠️ შენიშვნა: რეალური Review მოდელი ჯერ არ არსებობს models/index.js-ში.
    // როცა შექმნით (მაგ. Review სქემა driverId, rating, comment ველებით),
    // ჩაანაცვლეთ ეს placeholder რეალური query-თი:
    // const reviews = await Review.find({ driverId: req.userId }).lean();

    res.json({
      success: true,
      data: []
    });
  } catch (error) {
    console.error('Error fetching driver reviews:', error);
    res.status(500).json({
      success: false,
      message: 'შეფასებების ჩატვირთვა ვერ მოხერხდა'
    });
  }
};

// ============================================
// DRIVER - ხელმისაწვდომი გაგზავნები
// ============================================

exports.getAvailableShippings = async (req, res) => {
  try {
    const { from, to, departureDate } = req.query;

    if (!from || !to || !departureDate) {
      return res.status(400).json({
        success: false,
        message: 'საჭირო პარამეტრები არ მითითებულია'
      });
    }

    const departureStart = new Date(departureDate);
    departureStart.setHours(0, 0, 0, 0);

    const departureEnd = new Date(departureDate);
    departureEnd.setHours(23, 59, 59, 999);

    const shippings = await Parcel.find({
      from: from,
      to: to,
      shipDate: {
        $gte: departureStart,
        $lte: departureEnd
      },
      status: 'pending',
      acceptedBy: null
    })
      .select('from to description weight value size offeredPrice priceMode shipDate senderPhone senderName status createdAt images')
      .lean();

    const formattedShippings = shippings.map(parcel => ({
      _id: parcel._id,
      from: parcel.from,
      to: parcel.to,
      parcelDetails: {
        from: parcel.from,
        to: parcel.to,
        description: parcel.description,
        weight: parcel.weight,
        value: parcel.value,
        size: parcel.size,
        offeredPrice: parcel.offeredPrice === undefined ? null : parcel.offeredPrice,
        priceMode: parcel.priceMode || 'negotiable'
      },
      images: parcel.images || [],
      senderName: parcel.senderName || 'უსახელო გამგზავნელი',
      senderPhone: parcel.senderPhone,
      status: parcel.status,
      createdAt: parcel.createdAt
    }));

    res.status(200).json({
      success: true,
      shippings: formattedShippings,
      message: `${formattedShippings.length} ხელმისაწვდომი გაგზავნა იპოვნა`
    });
  } catch (error) {
    console.error('Error getting available shippings:', error);
    res.status(500).json({
      success: false,
      message: 'გაგზავნების ჩატვირთვა ვერ მოხერხდა'
    });
  }
};

// ============================================
// DRIVER - გაგზავნის მიღება
// ============================================

exports.acceptShipping = async (req, res) => {
  try {
    const { shippingId } = req.params;

    const parcel = await Parcel.findById(shippingId);
    if (!parcel) {
      return res.status(404).json({
        success: false,
        message: 'გაგზავნა ვერ მოიძებნა'
      });
    }

    if (parcel.status !== 'pending') {
      return res.status(400).json({
        success: false,
        message: 'ეს გაგზავნა უკვე მიღებულია სხვის მიერ'
      });
    }

    parcel.status = 'accepted';
    parcel.acceptedBy = req.userId;
    parcel.acceptedAt = new Date();
    await parcel.save();

    const activeTrip = await DriverTrip.findOne({
      driverId: req.userId,
      status: 'active'
    });

    if (activeTrip) {
      parcel.acceptedTrip = activeTrip._id;
      await parcel.save();

      activeTrip.acceptedShippings.push(parcel._id);
      activeTrip.availableSpace -= parcel.weight;
      await activeTrip.save();
    }

    res.status(200).json({
      success: true,
      shippingId: parcel._id,
      data: parcel,
      message: 'გაგზავნა წარმატებით მიღებულია!'
    });
  } catch (error) {
    console.error('Error accepting shipping:', error);
    if (error.name === 'CastError') {
      return res.status(404).json({
        success: false,
        message: 'გაგზავნა ვერ მოიძებნა'
      });
    }
    res.status(500).json({
      success: false,
      message: 'გაგზავნის მიღება ვერ მოხერხდა'
    });
  }
};

// ============================================
// DRIVER - გაგზავნის უარყოფა
// ============================================

exports.rejectShipping = async (req, res) => {
  try {
    const { shippingId } = req.params;
    const { reason } = req.body || {};

    const parcel = await Parcel.findById(shippingId);
    if (!parcel) {
      return res.status(404).json({
        success: false,
        message: 'გაგზავნა ვერ მოიძებნა'
      });
    }

    if (reason) {
      parcel.notes = `${parcel.notes || ''}\n[უარყოფილია: ${reason}]`.trim();
      await parcel.save();
    }

    res.status(200).json({
      success: true,
      message: 'გაგზავნა უარყოფილია'
    });
  } catch (error) {
    console.error('Error rejecting shipping:', error);
    if (error.name === 'CastError') {
      return res.status(404).json({
        success: false,
        message: 'გაგზავნა ვერ მოიძებნა'
      });
    }
    res.status(500).json({
      success: false,
      message: 'გაგზავნის უარყოფა ვერ მოხერხდა'
    });
  }
};

// ============================================
// DRIVER - გაგზავნის აღება (in-transit)
// ============================================

exports.pickupShipping = async (req, res) => {
  try {
    const { shippingId } = req.params;

    const parcel = await Parcel.findById(shippingId);
    if (!parcel) {
      return res.status(404).json({
        success: false,
        message: 'გაგზავნა ვერ მოიძებნა'
      });
    }

    if (parcel.acceptedBy?.toString() !== req.userId) {
      return res.status(403).json({
        success: false,
        message: 'თქვენ არ გაქვთ ამ გაგზავნის განახლების უფლება'
      });
    }

    if (parcel.status !== 'accepted') {
      return res.status(400).json({
        success: false,
        message: 'გაგზავნის სტატუსი არ იძლევა ამის საშუალებას'
      });
    }

    parcel.status = 'in-transit';
    await parcel.save();

    res.status(200).json({
      success: true,
      data: parcel,
      message: 'გაგზავნა გზაშია'
    });
  } catch (error) {
    console.error('Error picking up shipping:', error);
    if (error.name === 'CastError') {
      return res.status(404).json({
        success: false,
        message: 'გაგზავნა ვერ მოიძებნა'
      });
    }
    res.status(500).json({
      success: false,
      message: 'გაგზავნის სტატუსის განახლება ვერ მოხერხდა'
    });
  }
};

// ============================================
// DRIVER - გაგზავნის ჩაბარება (delivered)
// ============================================

exports.deliverShipping = async (req, res) => {
  try {
    const { shippingId } = req.params;

    const parcel = await Parcel.findById(shippingId);
    if (!parcel) {
      return res.status(404).json({
        success: false,
        message: 'გაგზავნა ვერ მოიძებნა'
      });
    }

    if (parcel.acceptedBy?.toString() !== req.userId) {
      return res.status(403).json({
        success: false,
        message: 'თქვენ არ გაქვთ ამ გაგზავნის განახლების უფლება'
      });
    }

    if (parcel.status !== 'in-transit') {
      return res.status(400).json({
        success: false,
        message: 'გაგზავნის სტატუსი არ იძლევა ამის საშუალებას'
      });
    }

    parcel.status = 'delivered';
    parcel.deliveredAt = new Date();
    await parcel.save();

    res.status(200).json({
      success: true,
      data: parcel,
      message: 'გაგზავნა ჩაბარებულია'
    });
  } catch (error) {
    console.error('Error delivering shipping:', error);
    if (error.name === 'CastError') {
      return res.status(404).json({
        success: false,
        message: 'გაგზავნა ვერ მოიძებნა'
      });
    }
    res.status(500).json({
      success: false,
      message: 'გაგზავნის სტატუსის განახლება ვერ მოხერხდა'
    });
  }
};

// ============================================
// PICKUP OFFER - მძღოლი ითხოვს ნივთის წაღებას
// ============================================
// ✅ NEW: POST /api/parcels/:parcelId/pickup-offer

exports.requestPickup = async (req, res) => {
  try {
    const { parcelId } = req.params;
    const driverId = req.userId;

    const parcel = await Parcel.findById(parcelId);
    if (!parcel) {
      return res.status(404).json({
        success: false,
        message: 'განცხადება ვერ მოიძებნა'
      });
    }

    if (parcel.senderId.toString() === driverId) {
      return res.status(400).json({
        success: false,
        message: 'საკუთარი განცხადების წაღებას ვერ მოითხოვთ'
      });
    }

    if (parcel.status !== 'pending') {
      return res.status(400).json({
        success: false,
        message: 'ეს განცხადება უკვე დაკავებულია'
      });
    }

    let offer;
    try {
      offer = await PickupOffer.create({
        parcelId: parcel._id,
        driverId,
        senderId: parcel.senderId,
        status: 'pending'
      });
    } catch (err) {
      if (err.code === 11000) {
        return res.status(400).json({
          success: false,
          message: 'თქვენ უკვე გამოგზავნილი გაქვთ მოთხოვნა ამ განცხადებაზე'
        });
      }
      throw err;
    }

    notifyUser(req, parcel.senderId, {
      type: 'pickup_offer',
      title: 'ნივთის წაღების მოთხოვნა',
      body: 'მძღოლს სურს თქვენი ნივთის წაღება',
      offerId: offer._id,
      parcelId: parcel._id
    });

    res.status(201).json({
      success: true,
      data: offer,
      message: 'მოთხოვნა წარმატებით გაიგზავნა'
    });
  } catch (error) {
    console.error('Error requesting pickup:', error);
    if (error.name === 'CastError') {
      return res.status(404).json({
        success: false,
        message: 'განცხადება ვერ მოიძებნა'
      });
    }
    res.status(500).json({
      success: false,
      message: 'მოთხოვნის გაგზავნა ვერ მოხერხდა'
    });
  }
};

// ============================================
// PICKUP OFFER - სენდერის შემოსული მოთხოვნები
// ============================================
// ✅ NEW: GET /api/parcels/pickup-offers/incoming

exports.getIncomingOffers = async (req, res) => {
  try {
    const offers = await PickupOffer.find({ senderId: req.userId, status: 'pending' })
      .populate('driverId', 'firstName lastName phone carModel carPlate driverLicenseNumber')
      .populate('parcelId')
      .sort({ createdAt: -1 })
      .lean();

    res.json({
      success: true,
      offers: offers || []
    });
  } catch (error) {
    console.error('Error fetching incoming offers:', error);
    res.status(500).json({
      success: false,
      message: 'მოთხოვნების ჩატვირთვა ვერ მოხერხდა'
    });
  }
};

// ============================================
// PICKUP OFFER - ერთი შეთავაზების დეტალები
// ============================================
// ✅ NEW: GET /api/parcels/pickup-offers/:offerId

exports.getOfferDetails = async (req, res) => {
  try {
    const { offerId } = req.params;

    const offer = await PickupOffer.findById(offerId)
      .populate('driverId', 'firstName lastName phone carModel carPlate driverLicenseNumber')
      .populate('senderId', 'firstName lastName phone')
      .populate('parcelId')
      .lean();

    if (!offer) {
      return res.status(404).json({
        success: false,
        message: 'შეთავაზება ვერ მოიძებნა'
      });
    }

    const driverIdStr = offer.driverId?._id?.toString() || offer.driverId?.toString();
    const senderIdStr = offer.senderId?._id?.toString() || offer.senderId?.toString();

    if (req.userId !== driverIdStr && req.userId !== senderIdStr) {
      return res.status(403).json({
        success: false,
        message: 'თქვენ არ გაქვთ ამ შეთავაზების ნახვის უფლება'
      });
    }

    res.json({
      success: true,
      data: offer
    });
  } catch (error) {
    console.error('Error fetching offer details:', error);
    if (error.name === 'CastError') {
      return res.status(404).json({
        success: false,
        message: 'შეთავაზება ვერ მოიძებნა'
      });
    }
    res.status(500).json({
      success: false,
      message: 'შეთავაზების ჩატვირთვა ვერ მოხერხდა'
    });
  }
};

// ============================================
// PICKUP OFFER - სენდერის პასუხი (დათანხმება/უარყოფა)
// ============================================
// ✅ NEW: PUT /api/parcels/pickup-offers/:offerId/respond

exports.respondToOffer = async (req, res) => {
  try {
    const { offerId } = req.params;
    const { accept } = req.body;

    const offer = await PickupOffer.findById(offerId);
    if (!offer) {
      return res.status(404).json({
        success: false,
        message: 'შეთავაზება ვერ მოიძებნა'
      });
    }

    if (offer.senderId.toString() !== req.userId) {
      return res.status(403).json({
        success: false,
        message: 'თქვენ არ გაქვთ ამ შეთავაზებაზე პასუხის უფლება'
      });
    }

    if (offer.status !== 'pending') {
      return res.status(400).json({
        success: false,
        message: 'ამ შეთავაზებაზე პასუხი უკვე გაცემულია'
      });
    }

    const parcel = await Parcel.findById(offer.parcelId);
    if (!parcel) {
      return res.status(404).json({
        success: false,
        message: 'განცხადება ვერ მოიძებნა'
      });
    }

    if (accept) {
      offer.status = 'in-transit';
      offer.respondedAt = new Date();
      await offer.save();

      parcel.status = 'accepted';
      parcel.acceptedBy = offer.driverId;
      parcel.acceptedAt = new Date();
      await parcel.save();

      // ✅ დანარჩენი მოლოდინში მყოფი მოთხოვნები ამავე განცხადებაზე
      // ავტომატურად უარყოფილია, რადგან ნივთი უკვე დაკავებულია
      await PickupOffer.updateMany(
        { parcelId: parcel._id, _id: { $ne: offer._id }, status: 'pending' },
        { $set: { status: 'rejected', respondedAt: new Date() } }
      );

      notifyUser(req, offer.driverId, {
        type: 'pickup_offer_accepted',
        title: 'მოთხოვნა დამტკიცდა',
        body: 'გამგზავნმა დაეთანხმა თქვენს მოთხოვნას',
        offerId: offer._id,
        parcelId: parcel._id
      });
    } else {
      offer.status = 'rejected';
      offer.respondedAt = new Date();
      await offer.save();

      notifyUser(req, offer.driverId, {
        type: 'pickup_offer_rejected',
        title: 'მოთხოვნა უარყოფილია',
        body: 'გამგზავნმა უარყო თქვენი მოთხოვნა',
        offerId: offer._id,
        parcelId: parcel._id
      });
    }

    res.json({
      success: true,
      data: offer,
      message: accept ? 'მოთხოვნა დამტკიცებულია' : 'მოთხოვნა უარყოფილია'
    });
  } catch (error) {
    console.error('Error responding to offer:', error);
    if (error.name === 'CastError') {
      return res.status(404).json({
        success: false,
        message: 'შეთავაზება ვერ მოიძებნა'
      });
    }
    res.status(500).json({
      success: false,
      message: 'პასუხის გაცემა ვერ მოხერხდა'
    });
  }
};

// ============================================
// PICKUP OFFER - მძღოლი აღნიშნავს დასრულებას
// ============================================
// ✅ NEW: PUT /api/parcels/pickup-offers/:offerId/complete-by-driver
// 📸 ჩაბარების ფოტოს გარეშე დასრულება აკრძალულია

exports.markPickupCompleteByDriver = async (req, res) => {
  try {
    const { offerId } = req.params;

    const offer = await PickupOffer.findById(offerId);
    if (!offer) {
      return res.status(404).json({
        success: false,
        message: 'შეთავაზება ვერ მოიძებნა'
      });
    }

    if (offer.driverId.toString() !== req.userId) {
      return res.status(403).json({
        success: false,
        message: 'თქვენ არ გაქვთ ამ შეთავაზების განახლების უფლება'
      });
    }

    if (offer.status !== 'in-transit') {
      return res.status(400).json({
        success: false,
        message: 'შეთავაზების სტატუსი არ იძლევა ამის საშუალებას'
      });
    }

    // 📸 მძღოლმა ჩაბარების ფოტო ჯერ უნდა ატვირთოს
    const driverHasDeliveryPhoto = (offer.handoverPhotos || []).some(
      p => p.stage === 'delivery' && p.by === 'driver'
    );
    if (!driverHasDeliveryPhoto) {
      return res.status(400).json({
        success: false,
        message: 'ჯერ ატვირთე ჩაბარების ფოტო'
      });
    }

    offer.driverConfirmedComplete = true;

    let fullyDelivered = false;
    if (offer.senderConfirmedComplete) {
      offer.status = 'delivered';
      offer.completedAt = new Date();
      fullyDelivered = true;
    }

    await offer.save();

    // 🏁 განცხადება/მგზავრობა აქტიურიდან ისტორიაში გადადის
    if (fullyDelivered) {
      await finalizeDelivery(offer);
    }

    notifyUser(req, offer.senderId, {
      type: 'pickup_offer_driver_completed',
      title: 'მძღოლმა დაასრულა',
      body: 'მძღოლმა აღნიშნა, რომ მიწოდება დასრულებულია — გთხოვთ დაადასტუროთ',
      offerId: offer._id,
      parcelId: offer.parcelId
    });

    res.json({
      success: true,
      data: offer,
      message: 'დასრულების ნიშანი წარმატებით დაფიქსირდა'
    });
  } catch (error) {
    console.error('Error marking pickup complete by driver:', error);
    if (error.name === 'CastError') {
      return res.status(404).json({
        success: false,
        message: 'შეთავაზება ვერ მოიძებნა'
      });
    }
    res.status(500).json({
      success: false,
      message: 'დასრულების დაფიქსირება ვერ მოხერხდა'
    });
  }
};

// ============================================
// PICKUP OFFER - სენდერის საბოლოო დადასტურება
// ============================================
// ✅ NEW: PUT /api/parcels/pickup-offers/:offerId/complete-by-sender
// 📸 ჩაბარების ფოტოს გარეშე დადასტურება აკრძალულია

exports.confirmPickupCompleteBySender = async (req, res) => {
  try {
    const { offerId } = req.params;

    const offer = await PickupOffer.findById(offerId);
    if (!offer) {
      return res.status(404).json({
        success: false,
        message: 'შეთავაზება ვერ მოიძებნა'
      });
    }

    if (offer.senderId.toString() !== req.userId) {
      return res.status(403).json({
        success: false,
        message: 'თქვენ არ გაქვთ ამ შეთავაზების დადასტურების უფლება'
      });
    }

    if (offer.status !== 'in-transit') {
      return res.status(400).json({
        success: false,
        message: 'შეთავაზების სტატუსი არ იძლევა ამის საშუალებას'
      });
    }

    if (!offer.driverConfirmedComplete) {
      return res.status(400).json({
        success: false,
        message: 'მძღოლს ჯერ არ დაუდასტურებია დასრულება'
      });
    }

    // 📸 ჩაბარება მხოლოდ მძღოლის ფოტოთი დასტურდება
    const driverHasDeliveryPhoto = (offer.handoverPhotos || []).some(
      p => p.stage === 'delivery' && p.by === 'driver'
    );
    if (!driverHasDeliveryPhoto) {
      return res.status(400).json({
        success: false,
        message: 'მძღოლს ჯერ არ აუტვირთავს ჩაბარების ფოტო'
      });
    }

    offer.senderConfirmedComplete = true;
    offer.status = 'delivered';
    offer.completedAt = new Date();
    await offer.save();

    // 🏁 განცხადება/მგზავრობა აქტიურიდან ისტორიაში გადადის
    await finalizeDelivery(offer);

    notifyUser(req, offer.driverId, {
      type: 'pickup_offer_sender_confirmed',
      title: 'მიწოდება დადასტურდა',
      body: 'გამგზავნმა დაადასტურა მიწოდების დასრულება',
      offerId: offer._id,
      parcelId: offer.parcelId
    });

    res.json({
      success: true,
      data: offer,
      message: 'მიწოდება წარმატებით დასრულდა'
    });
  } catch (error) {
    console.error('Error confirming pickup complete by sender:', error);
    if (error.name === 'CastError') {
      return res.status(404).json({
        success: false,
        message: 'შეთავაზება ვერ მოიძებნა'
      });
    }
    res.status(500).json({
      success: false,
      message: 'დადასტურება ვერ მოხერხდა'
    });
  }
};

// ============================================
// PICKUP OFFER - აღების / ჩაბარების ფოტოების ატვირთვა
// ============================================
// 📸 NEW: POST /api/parcels/pickup-offers/:offerId/photos
// FormData: stage ('pickup' | 'delivery') + photos[] (მაქს. 3)
// "ვინ" (driver/sender) სერვერზე განისაზღვრება token-იდან, კლიენტს არ ვენდობით.

exports.uploadHandoverPhotos = async (req, res) => {
  try {
    const { offerId } = req.params;
    const { stage } = req.body || {};
    const files = req.files || [];

    if (!['pickup', 'delivery'].includes(stage)) {
      return res.status(400).json({
        success: false,
        message: 'არასწორი ეტაპი'
      });
    }

    if (!files.length) {
      return res.status(400).json({
        success: false,
        message: 'ფოტო არ არის ატვირთული'
      });
    }

    const offer = await PickupOffer.findById(offerId);
    if (!offer) {
      return res.status(404).json({
        success: false,
        message: 'შეთავაზება ვერ მოიძებნა'
      });
    }

    const userId = String(req.userId);
    let by = null;

    if (offer.driverId.toString() === userId) {
      by = 'driver';
    } else if (offer.senderId.toString() === userId) {
      by = 'sender';
    }

    if (!by) {
      return res.status(403).json({
        success: false,
        message: 'თქვენ არ გაქვთ ამ შეთავაზებაზე ფოტოს დამატების უფლება'
      });
    }

    if (stage === 'delivery' && by !== 'driver') {
      return res.status(403).json({
        success: false,
        message: 'ჩაბარების ფოტოს ატვირთვა მხოლოდ მძღოლს შეუძლია'
      });
    }

    if (!['accepted', 'in-transit'].includes(offer.status)) {
      return res.status(400).json({
        success: false,
        message: 'ფოტოს დამატება ახლა შეუძლებელია'
      });
    }

    // ✅ ლიმიტი: ერთ ეტაპზე ერთ მხარეს მაქსიმუმ 3 ფოტო
    const existingCount = (offer.handoverPhotos || []).filter(
      p => p.stage === stage && p.by === by
    ).length;

    if (existingCount + files.length > MAX_HANDOVER_PHOTOS_PER_STAGE) {
      return res.status(400).json({
        success: false,
        message: `თითო ეტაპზე მაქსიმუმ ${MAX_HANDOVER_PHOTOS_PER_STAGE} ფოტოა დაშვებული`
      });
    }

    let urls = [];
    try {
      urls = await uploadManyToCloudinary(files, 'ggzavna/handover');
    } catch (uploadError) {
      console.error('❌ Cloudinary upload error (handover):', uploadError);
      return res.status(500).json({
        success: false,
        message: 'ფოტოს ატვირთვა ვერ მოხერხდა'
      });
    }

    const newPhotos = urls.map(url => ({
      stage,
      by,
      url,
      createdAt: new Date()
    }));

    // ატომური $push — ორმა ერთდროულმა ატვირთვამ ერთმანეთი არ გადაფაროს
    const updated = await PickupOffer.findByIdAndUpdate(
      offerId,
      { $push: { handoverPhotos: { $each: newPhotos } } },
      { new: true }
    )
      .select('handoverPhotos')
      .lean();

    res.status(201).json({
      success: true,
      photos: updated?.handoverPhotos || [],
      message: 'ფოტო წარმატებით აიტვირთა'
    });
  } catch (error) {
    console.error('Error uploading handover photos:', error);
    if (error.name === 'CastError') {
      return res.status(404).json({
        success: false,
        message: 'შეთავაზება ვერ მოიძებნა'
      });
    }
    res.status(500).json({
      success: false,
      message: 'ფოტოს ატვირთვა ვერ მოხერხდა'
    });
  }
};

// ============================================
// PICKUP OFFER - მიმდინარე მიწოდებები (accepted/in-transit)
// ============================================
// ✅ NEW: GET /api/parcels/pickup-offers/my-in-progress

exports.getMyInProgressOffers = async (req, res) => {
  try {
    const userId = req.userId;

    const offers = await PickupOffer.find({
      $or: [{ senderId: userId }, { driverId: userId }],
      status: { $in: ['accepted', 'in-transit'] }
    })
      .populate('driverId', 'firstName lastName phone carModel carPlate')
      .populate('senderId', 'firstName lastName phone')
      .populate('parcelId')
      .sort({ createdAt: -1 })
      .lean();

    res.json({
      success: true,
      offers: offers || []
    });
  } catch (error) {
    console.error('Error fetching in-progress offers:', error);
    res.status(500).json({
      success: false,
      message: 'მიმდინარე მიწოდებების ჩატვირთვა ვერ მოხერხდა'
    });
  }
};

// ============================================
// PICKUP OFFER - ჩემი გაგზავნილი ნივთები (სენდერი, delivered)
// ============================================
// ✅ NEW: GET /api/parcels/pickup-offers/my-sent-completed

exports.getMySentCompleted = async (req, res) => {
  try {
    const offers = await PickupOffer.find({ senderId: req.userId, status: 'delivered' })
      .populate('driverId', 'firstName lastName phone carModel carPlate')
      .populate('parcelId')
      .sort({ completedAt: -1 })
      .lean();

    res.json({
      success: true,
      offers: offers || []
    });
  } catch (error) {
    console.error('Error fetching sent completed offers:', error);
    res.status(500).json({
      success: false,
      message: 'გაგზავნილი ნივთების ჩატვირთვა ვერ მოხერხდა'
    });
  }
};

// ============================================
// PICKUP OFFER - ჩემი წაღებული ნივთები (მძღოლი, delivered)
// ============================================
// ✅ NEW: GET /api/parcels/pickup-offers/my-picked-up-completed

exports.getMyPickedUpCompleted = async (req, res) => {
  try {
    const offers = await PickupOffer.find({ driverId: req.userId, status: 'delivered' })
      .populate('senderId', 'firstName lastName phone')
      .populate('parcelId')
      .sort({ completedAt: -1 })
      .lean();

    res.json({
      success: true,
      offers: offers || []
    });
  } catch (error) {
    console.error('Error fetching picked-up completed offers:', error);
    res.status(500).json({
      success: false,
      message: 'წაღებული ნივთების ჩატვირთვა ვერ მოხერხდა'
    });
  }
};


// ============================================
// TRIP PICKUP REQUEST - გამგზავნი ითხოვს კონკრეტულ ტრიპზე ჩატვირთვას
// ============================================
// ✅ POST /api/parcels/driver/:tripId/pickup-request
// 📦 წინასწარი განცხადება აღარ არის სავალდებულო:
// 1) თუ გადმოეცა parcelId — ვიყენებთ მას
// 2) თუ არა — ვეძებთ ამავე მარშრუტის უახლეს ღია განცხადებას
// 3) თუ ვერც ის ვიპოვეთ — ავტომატურად ვქმნით მარტივ განცხადებას,
//    რომ პროცესი (მძღოლის პასუხი → PickupOffer → ფოტოები → დადასტურება)
//    ჩვეულებრივად გაგრძელდეს

exports.sendTripPickupRequest = async (req, res) => {
  try {
    const { tripId } = req.params;
    const { message, parcelId } = req.body || {};
    const senderId = req.userId;

    const trip = await DriverTrip.findById(tripId);
    if (!trip) {
      return res.status(404).json({
        success: false,
        message: 'მგზავრობა ვერ მოიძებნა'
      });
    }

    if (trip.driverId.toString() === String(senderId)) {
      return res.status(400).json({
        success: false,
        message: 'საკუთარ მგზავრობაზე მოთხოვნას ვერ გააგზავნით'
      });
    }

    if (trip.status === 'cancelled' || trip.status === 'completed') {
      return res.status(400).json({
        success: false,
        message: 'ეს მგზავრობა აღარ არის აქტიური'
      });
    }

    // ⏰ ვადაგასულ მგზავრობაზე მოთხოვნა აღარ იგზავნება
    if (trip.departureDate && trip.departureDate < tbilisiStartOfToday()) {
      return res.status(400).json({
        success: false,
        code: 'TRIP_EXPIRED',
        message: 'ამ მგზავრობის ვადა გასულია'
      });
    }

    // 📦 გამგზავნის ნივთი:
    // 1) ჯერ პირდაპირ გადმოცემული parcelId-ით
    // 2) თუ ვერ იპოვა — ამავე მარშრუტის უახლესი ღია განცხადებით
    // 3) თუ ვერც ის — ავტომატურად ვქმნით
    let parcel = null;

    if (parcelId) {
      try {
        parcel = await Parcel.findOne({ _id: parcelId, senderId });
      } catch (castErr) {
        parcel = null;
      }
    }

    if (!parcel) {
      const norm = (v) => String(v || '').trim();

      const pendingParcels = await Parcel.find({
        senderId,
        status: 'pending'
      }).sort({ createdAt: -1 });

      parcel =
        pendingParcels.find(
          (p) => norm(p.from) === norm(trip.from) && norm(p.to) === norm(trip.to)
        ) || null;
    }

    // 🆕 განცხადება არ აქვს → ავტომატურად ვქმნით მარტივ განცხადებას
    if (!parcel) {
      const sender = await User.findById(senderId)
        .select('firstName lastName phone email')
        .lean();

      const senderPhone = sender?.phone || trip.senderPhone || '';
      if (!senderPhone) {
        return res.status(400).json({
          success: false,
          code: 'NO_SENDER_PHONE',
          message: 'პროფილში ტელეფონის ნომერი არ არის მითითებული'
        });
      }

      try {
        parcel = await Parcel.create({
          senderId,
          senderName: sender
            ? `${sender.firstName || ''} ${sender.lastName || ''}`.trim() || undefined
            : undefined,
          senderPhone,
          senderEmail: sender?.email || '',
          recipientPhone: senderPhone, // დეტალებს მძღოლთან ჩატში დააზუსტებენ
          from: trip.from,
          to: trip.to,
          shipDate: trip.departureDate,
          description: 'ნივთი (დეტალები შეთანხმდება მძღოლთან)',
          weight: 1,
          value: 1,
          offeredPrice: null,
          priceMode: 'negotiable',
          notes: message || '',
          images: [],
          status: 'pending',
          createdAt: new Date()
        });

        console.log(
          `🆕 sendTripPickupRequest: ავტომატური განცხადება შეიქმნა ${parcel._id} (sender=${senderId}, ${trip.from} → ${trip.to})`
        );
      } catch (createErr) {
        console.error('❌ ავტომატური განცხადების შექმნის შეცდომა:', createErr);
        return res.status(500).json({
          success: false,
          message: 'მოთხოვნის გაგზავნა ვერ მოხერხდა'
        });
      }
    }

    if (parcel.status !== 'pending') {
      return res.status(400).json({
        success: false,
        code: 'PARCEL_NOT_AVAILABLE',
        message: 'ეს განცხადება უკვე დაკავებულია'
      });
    }

    if ((parcel.weight || 0) > (trip.availableSpace || 0)) {
      return res.status(400).json({
        success: false,
        code: 'PARCEL_TOO_HEAVY',
        message: 'ნივთის წონა მგზავრობის თავისუფალ ადგილს აჭარბებს'
      });
    }

    let request;
    try {
      request = await TripPickupRequest.create({
        tripId: trip._id,
        driverId: trip.driverId,
        senderId,
        parcelId: parcel._id,
        message: message || '',
        status: 'pending'
      });
    } catch (err) {
      if (err.code === 11000) {
        return res.status(409).json({
          success: false,
          code: 'REQUEST_ALREADY_SENT',
          message: 'თქვენ უკვე გამოგზავნილი გაქვთ მოთხოვნა ამ მგზავრობაზე'
        });
      }
      throw err;
    }

    notifyUser(req, trip.driverId, {
      type: 'trip_pickup_request',
      title: 'ახალი მოთხოვნა',
      body: 'გამგზავნს სურს თქვენს მგზავრობაზე ნივთის გაგზავნა',
      tripId: trip._id,
      requestId: request._id
    });

    res.status(201).json({
      success: true,
      data: request,
      message: 'მოთხოვნა წარმატებით გაიგზავნა'
    });
  } catch (error) {
    console.error('Error sending trip pickup request:', error);
    if (error.name === 'CastError') {
      return res.status(404).json({
        success: false,
        message: 'მგზავრობა ვერ მოიძებნა'
      });
    }
    res.status(500).json({
      success: false,
      message: 'მოთხოვნის გაგზავნა ვერ მოხერხდა'
    });
  }
};


// ============================================
// TRIP PICKUP REQUEST - მძღოლის შემოსული მოთხოვნები
// ============================================
// ✅ NEW: GET /api/parcels/driver/pickup-requests/incoming

exports.getIncomingTripRequests = async (req, res) => {
  try {
    const requests = await TripPickupRequest.find({ driverId: req.userId })
      .populate('senderId', 'firstName lastName phone')
      .populate('tripId')
      .sort({ createdAt: -1 })
      .lean();

    res.json({
      success: true,
      requests: requests || []
    });
  } catch (error) {
    console.error('Error fetching incoming trip requests:', error);
    res.status(500).json({
      success: false,
      message: 'მოთხოვნების ჩატვირთვა ვერ მოხერხდა'
    });
  }
};

// ============================================
// TRIP PICKUP REQUEST - მძღოლის პასუხი (დათანხმება/უარყოფა)
// ============================================
// ✅ PUT /api/parcels/driver/pickup-requests/:requestId/respond
// 🚚 დათანხმებისას იქმნება PickupOffer (in-transit), რომელიც "აქტიური" ტაბში
// ორივე მხარესთან ჩანს და რომელზეც მუშაობს ფოტოები → დადასტურება → ისტორია/შემოსავალი.

exports.respondToTripPickupRequest = async (req, res) => {
  try {
    const { requestId } = req.params;
    const { accept } = req.body;

    const request = await TripPickupRequest.findById(requestId);
    if (!request) {
      return res.status(404).json({
        success: false,
        message: 'მოთხოვნა ვერ მოიძებნა'
      });
    }

    if (request.driverId.toString() !== req.userId) {
      return res.status(403).json({
        success: false,
        message: 'თქვენ არ გაქვთ ამ მოთხოვნაზე პასუხის უფლება'
      });
    }

    if (request.status !== 'pending') {
      return res.status(400).json({
        success: false,
        message: 'ამ მოთხოვნაზე პასუხი უკვე გაცემულია'
      });
    }

    let offer = null;

    if (accept) {
      // ✅ დათანხმებამდე ვამოწმებთ, რომ ნივთი მიბმულია და ჯერ კიდევ თავისუფალია
      if (!request.parcelId) {
        return res.status(400).json({
          success: false,
          message: 'ამ მოთხოვნას ნივთი არ აქვს მიბმული — გამგზავნმა თავიდან გამოგზავნოს მოთხოვნა'
        });
      }

      const parcel = await Parcel.findById(request.parcelId);
      if (!parcel) {
        return res.status(404).json({
          success: false,
          message: 'განცხადება ვერ მოიძებნა'
        });
      }

      if (parcel.status !== 'pending') {
        return res.status(400).json({
          success: false,
          message: 'ეს ნივთი უკვე დაკავებულია'
        });
      }

      // 🚚 ვქმნით მიწოდებას — სწორედ ეს აჩენს მას "აქტიური" ტაბში ორივე მხარესთან
      offer = await PickupOffer.create({
        parcelId: parcel._id,
        driverId: request.driverId,
        senderId: request.senderId,
        status: 'in-transit',
        respondedAt: new Date()
      });

      parcel.status = 'accepted';
      parcel.acceptedBy = request.driverId;
      parcel.acceptedTrip = request.tripId;
      parcel.acceptedAt = new Date();
      await parcel.save();

      // დანარჩენი მოლოდინში მყოფი მოთხოვნები ამავე ნივთზე უარყოფილია
      await PickupOffer.updateMany(
        { parcelId: parcel._id, _id: { $ne: offer._id }, status: 'pending' },
        { $set: { status: 'rejected', respondedAt: new Date() } }
      );
      await TripPickupRequest.updateMany(
        { parcelId: parcel._id, _id: { $ne: request._id }, status: 'pending' },
        { $set: { status: 'rejected', respondedAt: new Date() } }
      );
    }

    request.status = accept ? 'accepted' : 'rejected';
    request.respondedAt = new Date();
    await request.save();

    // ✅ პასუხი უკან მიდის გამომგზავნთან — socket-ის notifyUser helper-ით
    notifyUser(req, request.senderId, {
      type: accept ? 'trip_pickup_request_accepted' : 'trip_pickup_request_rejected',
      title: accept ? 'მოთხოვნა დათანხმდა' : 'მოთხოვნა უარყოფილია',
      body: accept
        ? 'მძღოლმა დაათანხმა თქვენი მოთხოვნა'
        : 'მძღოლმა უარყო თქვენი მოთხოვნა',
      tripId: request.tripId,
      requestId: request._id,
      offerId: offer ? offer._id : undefined,
      parcelId: request.parcelId || undefined
    });

    res.json({
      success: true,
      data: request,
      message: accept ? 'მოთხოვნა დათანხმებულია' : 'მოთხოვნა უარყოფილია'
    });
  } catch (error) {
    console.error('Error responding to trip pickup request:', error);
    if (error.name === 'CastError') {
      return res.status(404).json({
        success: false,
        message: 'მოთხოვნა ვერ მოიძებნა'
      });
    }
    res.status(500).json({
      success: false,
      message: 'პასუხის გაცემა ვერ მოხერხდა'
    });
  }
};

exports.getMyOutgoingTripRequests = async (req, res) => {
  try {
    const requests = await TripPickupRequest.find({ senderId: req.userId })
      .populate('driverId', 'firstName lastName phone carModel carPlate')
      .populate('tripId')
      .sort({ createdAt: -1 })
      .lean();

    res.json({
      success: true,
      requests: requests || []
    });
  } catch (error) {
    console.error('Error fetching outgoing trip requests:', error);
    res.status(500).json({
      success: false,
      message: 'მოთხოვნების ჩატვირთვა ვერ მოხერხდა'
    });
  }
};

exports.deleteTripPickupRequest = async (req, res) => {
  try {
    const { requestId } = req.params;

    const request = await TripPickupRequest.findById(requestId);
    if (!request) {
      return res.status(404).json({
        success: false,
        message: 'მოთხოვნა ვერ მოიძებნა'
      });
    }

    const isSender = request.senderId.toString() === req.userId;
    const isDriver = request.driverId.toString() === req.userId;

    if (!isSender && !isDriver) {
      return res.status(403).json({
        success: false,
        message: 'თქვენ არ გაქვთ ამ მოთხოვნის წაშლის უფლება'
      });
    }

    if (request.status !== 'rejected') {
      return res.status(400).json({
        success: false,
        message: 'წაშლა შესაძლებელია მხოლოდ უარყოფილი მოთხოვნებისთვის'
      });
    }

    await TripPickupRequest.findByIdAndDelete(requestId);

    res.json({
      success: true,
      message: 'მოთხოვნა წარმატებით წაიშალა'
    });
  } catch (error) {
    console.error('Error deleting trip pickup request:', error);
    if (error.name === 'CastError') {
      return res.status(404).json({
        success: false,
        message: 'მოთხოვნა ვერ მოიძებნა'
      });
    }
    res.status(500).json({
      success: false,
      message: 'მოთხოვნის წაშლა ვერ მოხერხდა'
    });
  }
};

exports.getMyOutgoingPickupOffers = async (req, res) => {
  try {
    const offers = await PickupOffer.find({ driverId: req.userId })
      .populate('senderId', 'firstName lastName phone')
      .populate('parcelId')
      .sort({ createdAt: -1 })
      .lean();

    res.json({
      success: true,
      offers: offers || []
    });
  } catch (error) {
    console.error('Error fetching outgoing pickup offers:', error);
    res.status(500).json({
      success: false,
      message: 'შეთავაზებების ჩატვირთვა ვერ მოხერხდა'
    });
  }
};

exports.deletePickupOffer = async (req, res) => {
  try {
    const { offerId } = req.params;

    const offer = await PickupOffer.findById(offerId);
    if (!offer) {
      return res.status(404).json({
        success: false,
        message: 'შეთავაზება ვერ მოიძებნა'
      });
    }

    const isDriver = offer.driverId.toString() === req.userId;
    const isSender = offer.senderId.toString() === req.userId;

    if (!isDriver && !isSender) {
      return res.status(403).json({
        success: false,
        message: 'თქვენ არ გაქვთ ამ შეთავაზების წაშლის უფლება'
      });
    }

    if (offer.status !== 'rejected') {
      return res.status(400).json({
        success: false,
        message: 'წაშლა შესაძლებელია მხოლოდ უარყოფილი შეთავაზებებისთვის'
      });
    }

    await PickupOffer.findByIdAndDelete(offerId);

    res.json({
      success: true,
      message: 'შეთავაზება წარმატებით წაიშალა'
    });
  } catch (error) {
    console.error('Error deleting pickup offer:', error);
    if (error.name === 'CastError') {
      return res.status(404).json({
        success: false,
        message: 'შეთავაზება ვერ მოიძებნა'
      });
    }
    res.status(500).json({
      success: false,
      message: 'შეთავაზების წაშლა ვერ მოხერხდა'
    });
  }
};


module.exports = exports;
