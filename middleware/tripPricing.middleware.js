// 📂 backend/middleware/tripPricing.middleware.js
//
// ტრიპის ფასის ვალიდაცია + ნორმალიზება კონტროლერამდე.
// ამ გზით parcel.controller.js-ის შეცვლა საჭირო არ არის და შიგნით არსებული ლოგიკა არ ზიანდება.
//
// ნორმალიზაციის შემდეგ კონტროლერი იღებს:
//   • "შეთანხმებით" (create)  → pricePerKg body-დან ამოღებულია → schema default null
//     (ეს ასევე ასწორებს ძველ ბაგს: `null < 0.1` === true)
//   • "შეთანხმებით" (update)  → pricePerKg = null
//   • ფიქსირებული ფასი        → pricePerKg = დამრგვალებული რიცხვი (2 ნიშნა)

const { DriverTrip } = require('../models');
const {
  norm,
  round2,
  getPricingConfig,
  parsePriceInput,
  validateFixedPrice
} = require('../utils/pricing');

function reject(res, result) {
  return res.status(400).json({
    success: false,
    code: result.code,
    message: result.message,
    recommendedPerKg: result.recommendedPerKg,
    maxPerKg: result.maxPerKg
  });
}

// ============================================
// POST /api/parcels/driver/create-trip
// (imageUpload-ის შემდეგ, რომ multipart body უკვე დაპარსული იყოს)
// ============================================

async function validateTripPriceOnCreate(req, res, next) {
  try {
    req.body = req.body || {};
    const body = req.body;

    const parsed = parsePriceInput(body.pricePerKg);
    if (parsed.error) {
      return reject(res, { code: 'INVALID_PRICE', message: parsed.error });
    }

    // "შეთანხმებით"
    if (parsed.negotiable) {
      delete body.pricePerKg;
      return next();
    }

    const from = norm(body.from);
    const to = norm(body.to);

    // არასწორ მარშრუტს კონტროლერი თავად დააბრუნებს 400-ით
    if (!from || !to || from === to) {
      body.pricePerKg = parsed.value;
      return next();
    }

    const config = await getPricingConfig();
    const result = validateFixedPrice(config, from, to, parsed.value);
    if (!result.ok) {
      return reject(res, result);
    }

    body.pricePerKg = result.price;
    return next();
  } catch (error) {
    console.error('❌ validateTripPriceOnCreate:', error);
    return res.status(500).json({
      success: false,
      message: 'ფასის შემოწმება ვერ მოხერხდა'
    });
  }
}

// ============================================
// PUT /api/parcels/driver/:tripId
// ვამოწმებთ მხოლოდ მაშინ, როცა იცვლება ფასი ან მარშრუტი.
// ძველი ტრიპის უცვლელი ფასი ზღვარზე არ მოწმდება (თავსებადობა).
// ============================================

async function validateTripPriceOnUpdate(req, res, next) {
  try {
    req.body = req.body || {};
    const body = req.body;

    const hasPriceKey = Object.prototype.hasOwnProperty.call(body, 'pricePerKg');
    const hasRouteKey = body.from !== undefined || body.to !== undefined;

    if (!hasPriceKey && !hasRouteKey) {
      return next();
    }

    let parsed = null;
    if (hasPriceKey) {
      parsed = parsePriceInput(body.pricePerKg);
      if (parsed.error) {
        return reject(res, { code: 'INVALID_PRICE', message: parsed.error });
      }
      if (parsed.negotiable) {
        body.pricePerKg = null; // "შეთანხმებით"
        return next();
      }
    }

    const trip = await DriverTrip.findById(req.params.tripId)
      .select('from to pricePerKg driverId')
      .lean();

    // არარსებულ/სხვისი ტრიპის შემთხვევას კონტროლერი დაამუშავებს (404 / 403)
    if (!trip || String(trip.driverId) !== String(req.userId)) {
      if (hasPriceKey) body.pricePerKg = parsed.value;
      return next();
    }

    const from = body.from !== undefined ? norm(body.from) : norm(trip.from);
    const to = body.to !== undefined ? norm(body.to) : norm(trip.to);
    const routeChanged = from !== norm(trip.from) || to !== norm(trip.to);

    if (!hasPriceKey && !routeChanged) {
      return next();
    }

    const price = hasPriceKey ? parsed.value : trip.pricePerKg;

    // ტრიპი "შეთანხმებითაა" და ფასი არ იცვლება → ვალიდაცია საჭირო არ არის
    if (price === null || price === undefined) {
      return next();
    }

    if (!from || !to || from === to) {
      if (hasPriceKey) body.pricePerKg = parsed.value;
      return next();
    }

    const config = await getPricingConfig();

    const unchangedLegacyPrice =
      !routeChanged &&
      trip.pricePerKg !== null &&
      trip.pricePerKg !== undefined &&
      round2(Number(trip.pricePerKg)) === round2(price);

    const result = validateFixedPrice(config, from, to, price, {
      skipLimit: unchangedLegacyPrice
    });

    if (!result.ok) {
      return reject(res, result);
    }

    if (hasPriceKey) {
      body.pricePerKg = result.price;
    }

    return next();
  } catch (error) {
    // არასწორი ObjectId-ის შემთხვევაში კონტროლერი თავად დააბრუნებს 404-ს
    if (error && error.name === 'CastError') {
      return next();
    }
    console.error('❌ validateTripPriceOnUpdate:', error);
    return res.status(500).json({
      success: false,
      message: 'ფასის შემოწმება ვერ მოხერხდა'
    });
  }
}

module.exports = {
  validateTripPriceOnCreate,
  validateTripPriceOnUpdate
};