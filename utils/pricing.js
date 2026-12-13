// 📂 backend/utils/pricing.js
//
// ფასის სისტემის ერთადერთი "ჭეშმარიტების წყარო" ბექზე.
// ფრონტის pricing.service.ts და send-parcel-component ზუსტად ამავე ფორმულას იმეორებს
// (მხოლოდ პრევიუსთვის); საბოლოო გადაწყვეტილებას ყოველთვის ბექი იღებს.
//
// 🚗 მგზავრობა (ფასი კგ-ზე):
//   მანძილი (კმ)   = Haversine × roadFactor
//   რეკომენდებული  = max( round(მანძილი × ratePerKgKm, roundingStep), minPricePerKg )
//   ზედა ზღვარი    = ფიქსირებული 6 ₾/კგ (ABSOLUTE_MAX_PRICE_PER_KG)
//   სავარაუდო ჯამი = max(minTotalCharge, წონა × ₾/კგ)
//
// 📦 გზავნილი (საერთო ფასი, გამგზავნი ადგენს):
//   მანძილი (კმ) = Haversine × roadFactor
//   ზომა         = წონიდან (PARCEL_TIERS): ≤1 პატარა, ≤5 საშუალო, ≤15 დიდი, დანარჩენი ძალიან დიდი
//   total        = საწყისი[ზომა] + მანძილი × ტარიფი[ზომა] + (წონა − 25) × 1 ₾ (მხოლოდ 25 კგ-ს ზემოთ)
//                  დამრგვალებული PARCEL_ROUND_STEP-ზე
//   მინიმუმი     = საწყისი[ზომა] (შეთანხმებით რეჟიმი ამას არ ეხება)

const PricingConfig = require('../models/PricingConfig');
const CITY_COORDINATES = require('../data/cityCoordinates');

const DEFAULT_PRICING_CONFIG = Object.freeze({
  enabled: true,
  ratePerKgKm: 0.0012,
  roadFactor: 1.3,
  minPricePerKg: 0.1,
  minTotalCharge: 5,
  maxMarkupPercent: 30, // ⚠️ აღარ გამოიყენება ზღვრისთვის (დარჩა თავსებადობისთვის)
  roundingStep: 0.05
});

// ჩვეულებრივი ვალიდაცია (enabled=false-ზეც მოქმედებს)
const ABSOLUTE_MIN_PRICE_PER_KG = 0.1;
const ABSOLUTE_MAX_PRICE_PER_KG = 6; // ✅ მაქსიმალური ფასი კგ-ზე (მგზავრობა)

// 📦 გზავნილის ზომები და ტარიფები (უნდა ემთხვეოდეს ფრონტის PARCEL_TIERS-ს)
const PARCEL_TIERS = Object.freeze([
  { id: 'small',  label: 'პატარა',      maxWeight: 1,        base: 5,  perKm: 0.01 },
  { id: 'medium', label: 'საშუალო',     maxWeight: 5,        base: 8,  perKm: 0.02 },
  { id: 'large',  label: 'დიდი',        maxWeight: 15,       base: 15, perKm: 0.04 },
  { id: 'xlarge', label: 'ძალიან დიდი', maxWeight: Infinity, base: 30, perKm: 0.08 }
]);
const PARCEL_XLARGE_FREE_KG = 25;     // ამ წონამდე დამატებითი ხარჯი არ არის
const PARCEL_EXTRA_PER_KG = 1;        // ₾ თითო კგ-ზე 25 კგ-ს ზემოთ
const PARCEL_ROUND_STEP = 0.5;        // ფასი ამ ბიჯით მრგვალდება

// 📦 გზავნილის საერთო ფასის მხოლოდ ტექნიკური ზღვარი (შეცდომით დამატებული ზედმეტი ნულებისგან დასაცავად)
const MAX_PARCEL_PRICE = 100000;

const CACHE_TTL_MS = 60 * 1000;

let cachedConfig = null;
let cachedAt = 0;

// ---------- დამხმარე ----------

const norm = (v) => String(v === undefined || v === null ? '' : v).trim();
const round2 = (n) => Math.round(n * 100) / 100;

function roundToStep(value, step) {
  if (!step || step <= 0) return round2(value);
  return round2(Math.round(value / step) * step);
}

function getCityCoords(city) {
  const name = norm(city);
  // hasOwnProperty — რომ "constructor"/"__proto__" ტიპის ტექსტი ქალაქად არ ჩაითვალოს
  return Object.prototype.hasOwnProperty.call(CITY_COORDINATES, name)
    ? CITY_COORDINATES[name]
    : null;
}

function haversineKm(a, b) {
  const R = 6371;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b[0] - a[0]);
  const dLon = toRad(b[1] - a[1]);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a[0])) * Math.cos(toRad(b[0])) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** 📦 წონიდან ზომის (tier) განსაზღვრა */
function getParcelTier(weightKg) {
  const w = Number(weightKg);
  return PARCEL_TIERS.find((t) => w <= t.maxWeight) || PARCEL_TIERS[PARCEL_TIERS.length - 1];
}

// ---------- კონფიგურაცია ----------

function normalizeConfig(raw) {
  const src = raw || {};
  const num = (value, fallback, { min = 0, allowZero = false } = {}) => {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    if (allowZero ? n < min : n <= 0 || n < min) return fallback;
    return n;
  };

  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_PRICING_CONFIG.enabled,
    ratePerKgKm: num(src.ratePerKgKm, DEFAULT_PRICING_CONFIG.ratePerKgKm),
    roadFactor: num(src.roadFactor, DEFAULT_PRICING_CONFIG.roadFactor, { min: 1 }),
    minPricePerKg: num(src.minPricePerKg, DEFAULT_PRICING_CONFIG.minPricePerKg, { min: ABSOLUTE_MIN_PRICE_PER_KG }),
    minTotalCharge: num(src.minTotalCharge, DEFAULT_PRICING_CONFIG.minTotalCharge, { allowZero: true }),
    maxMarkupPercent: num(src.maxMarkupPercent, DEFAULT_PRICING_CONFIG.maxMarkupPercent, { allowZero: true }),
    roundingStep: num(src.roundingStep, DEFAULT_PRICING_CONFIG.roundingStep, { min: 0.01 })
  };
}

async function getPricingConfig() {
  const now = Date.now();
  if (cachedConfig && now - cachedAt < CACHE_TTL_MS) {
    return cachedConfig;
  }

  try {
    let doc = await PricingConfig.findOne({ key: 'default' }).lean();

    if (!doc) {
      try {
        doc = (await PricingConfig.create({ key: 'default', ...DEFAULT_PRICING_CONFIG })).toObject();
      } catch (createErr) {
        // პარალელურად სხვა მოთხოვნამ უკვე შექმნა (unique key)
        doc = await PricingConfig.findOne({ key: 'default' }).lean();
      }
    }

    cachedConfig = normalizeConfig(doc);
    cachedAt = now;
    return cachedConfig;
  } catch (error) {
    console.error('❌ getPricingConfig error:', error);
    // ბაზის პრობლემისას ძველ cache-ს ან default-ებს ვიყენებთ — ფასის გამო შექმნა არ უნდა გაჩერდეს
    return cachedConfig || normalizeConfig(DEFAULT_PRICING_CONFIG);
  }
}

function invalidatePricingCache() {
  cachedConfig = null;
  cachedAt = 0;
}

function toPublicConfig(config) {
  return {
    enabled: config.enabled,
    ratePerKgKm: config.ratePerKgKm,
    roadFactor: config.roadFactor,
    minPricePerKg: config.minPricePerKg,
    minTotalCharge: config.minTotalCharge,
    maxMarkupPercent: config.maxMarkupPercent,
    roundingStep: config.roundingStep
  };
}

// ---------- გამოთვლა ----------

/**
 * 🚗 მგზავრობა: ფასი კგ-ზე
 * @returns {null | { distanceKm, recommendedPerKg, maxPerKg }}
 * null → ქალაქი უცნობია, ან from === to
 * maxPerKg ყოველთვის ფიქსირებულია (ABSOLUTE_MAX_PRICE_PER_KG)
 */
function calcRecommendation(config, from, to) {
  if (!norm(from) || !norm(to) || norm(from) === norm(to)) return null;

  const a = getCityCoords(from);
  const b = getCityCoords(to);
  if (!a || !b) return null;

  const distanceKm = Math.round(haversineKm(a, b) * config.roadFactor);
  const raw = distanceKm * config.ratePerKgKm;
  const recommendedPerKg = round2(
    Math.min(
      Math.max(roundToStep(raw, config.roundingStep), config.minPricePerKg),
      ABSOLUTE_MAX_PRICE_PER_KG
    )
  );
  const maxPerKg = ABSOLUTE_MAX_PRICE_PER_KG;

  return { distanceKm, recommendedPerKg, maxPerKg };
}

/**
 * 📦 გზავნილი: რეკომენდებული საერთო ფასი — ზომა (წონიდან) + მანძილი.
 * ზუსტად ისე, როგორც send-parcel-component.ts-ის calcRecommendation.
 * @returns {null | { distanceKm, tier, perKg, total, minTotal }}
 * null → ქალაქი უცნობია, from === to, ან წონა არასწორია
 */
function calcParcelRecommendation(config, from, to, weightKg) {
  if (!norm(from) || !norm(to) || norm(from) === norm(to)) return null;

  const w = Number(weightKg);
  if (!Number.isFinite(w) || w <= 0) return null;

  const a = getCityCoords(from);
  const b = getCityCoords(to);
  if (!a || !b) return null;

  const distanceKm = Math.round(haversineKm(a, b) * config.roadFactor);
  const tier = getParcelTier(w);

  const extra = tier.id === 'xlarge' ? Math.max(0, w - PARCEL_XLARGE_FREE_KG) * PARCEL_EXTRA_PER_KG : 0;
  const raw = tier.base + distanceKm * tier.perKm + extra;
  const total = round2(Math.max(tier.base, roundToStep(raw, PARCEL_ROUND_STEP)));
  const perKg = round2(total / w);

  return { distanceKm, tier: tier.id, perKg, total, minTotal: tier.base };
}

function estimateTotal(config, weightKg, pricePerKg) {
  const w = Number(weightKg);
  const p = Number(pricePerKg);
  if (!Number.isFinite(w) || w <= 0 || !Number.isFinite(p) || p <= 0) return null;
  return round2(Math.max(config.minTotalCharge, w * p));
}

// ---------- ვალიდაცია ----------

/**
 * body-დან მოსული pricePerKg-ის / offeredPrice-ის გარჩევა.
 * @returns {{negotiable:true} | {value:number} | {error:string}}
 * undefined / null / '' / 'null' → "შეთანხმებით"
 */
function parsePriceInput(raw) {
  if (raw === undefined || raw === null) return { negotiable: true };

  if (typeof raw === 'string') {
    const t = raw.trim();
    if (t === '' || t === 'null' || t === 'undefined') return { negotiable: true };
    const v = Number(t.replace(',', '.'));
    return Number.isFinite(v) ? { value: v } : { error: 'ფასი არასწორია' };
  }

  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? { value: raw } : { error: 'ფასი არასწორია' };
  }

  return { error: 'ფასი არასწორია' };
}

const fail = (code, message, extra = {}) => ({ ok: false, code, message, ...extra });

/**
 * ფიქსირებული ფასის ვალიდაცია (მგზავრობა, ₾/კგ).
 * - მინიმუმი (0.1) და მაქსიმუმი (6 ₾/კგ) ყოველთვის მოქმედებს (enabled-ისგან დამოუკიდებლად)
 * - უცნობი ქალაქის წესი მხოლოდ config.enabled=true-ზე
 * - options.skipLimit — უცვლელი ძველი ფასის შენახვისას მაქსიმუმს არ ვამოწმებთ (თავსებადობა)
 */
function validateFixedPrice(config, from, to, price, options = {}) {
  if (!Number.isFinite(price) || price <= 0) {
    return fail('INVALID_PRICE', 'ფასი არასწორია');
  }
  if (price < ABSOLUTE_MIN_PRICE_PER_KG) {
    return fail('PRICE_TOO_LOW', `ფასი უნდა იყოს მინიმუმ ${ABSOLUTE_MIN_PRICE_PER_KG} ₾/კგ`);
  }

  const rounded = round2(price);

  if (!options.skipLimit && rounded > ABSOLUTE_MAX_PRICE_PER_KG + 1e-9) {
    const rec = calcRecommendation(config, from, to);
    return fail(
      'PRICE_LIMIT_EXCEEDED',
      `ფასი ვერ იქნება ${ABSOLUTE_MAX_PRICE_PER_KG.toFixed(2)} ₾/კგ-ზე მეტი`,
      {
        recommendedPerKg: rec ? rec.recommendedPerKg : undefined,
        maxPerKg: ABSOLUTE_MAX_PRICE_PER_KG
      }
    );
  }

  if (options.skipLimit || !config.enabled) {
    return { ok: true, price: rounded };
  }

  const rec = calcRecommendation(config, from, to);
  if (!rec) {
    return fail(
      'UNKNOWN_ROUTE',
      'ამ მარშრუტისთვის ფიქსირებული ფასის დაწესება შეუძლებელია — აირჩიეთ „ფასი შეთანხმებით“'
    );
  }

  return { ok: true, price: rounded };
}

/**
 * 📦 გზავნილის საერთო ფასის (₾) ვალიდაცია + priceMode-ის განსაზღვრა.
 * priceMode-ს ყოველთვის სერვერი ადგენს, კლიენტის მნიშვნელობას არ ვენდობით.
 *
 * @param {object} config
 * @param {{from, to, weight, offeredPrice, negotiable}} input
 *   negotiable=true → ფასი არ მოითხოვება (მინიმუმი არ მოწმდება)
 * @returns {{ok:true, offeredPrice:number|null, priceMode:'auto'|'custom'|'negotiable', recommendedPrice:number|null}
 *          | {ok:false, code, message}}
 */
function resolveParcelPrice(config, { from, to, weight, offeredPrice, negotiable }) {
  const rec = calcParcelRecommendation(config, from, to, weight);
  const recommendedPrice = rec ? rec.total : null;

  if (negotiable) {
    return { ok: true, offeredPrice: null, priceMode: 'negotiable', recommendedPrice };
  }

  const parsed = parsePriceInput(offeredPrice);
  if (parsed.negotiable || parsed.error) {
    return fail('PRICE_REQUIRED', 'მიუთითეთ გაგზავნის ფასი ან აირჩიეთ „ფასი შეთანხმებით“');
  }

  const price = round2(parsed.value);
  if (!Number.isFinite(price) || price <= 0) {
    return fail('INVALID_PRICE', 'გაგზავნის ფასი არასწორია');
  }
  if (price > MAX_PARCEL_PRICE) {
    return fail('PRICE_TOO_HIGH', `გაგზავნის ფასი ვერ იქნება ${MAX_PARCEL_PRICE} ₾-ზე მეტი`);
  }

  // ✅ მინიმუმი: ზომის (წონიდან) საწყისი ფასი
  const w = Number(weight);
  if (!Number.isFinite(w) || w <= 0) {
    return fail('INVALID_WEIGHT', 'წონა არასწორია');
  }
  const tier = getParcelTier(w);
  if (price + 1e-9 < tier.base) {
    return fail(
      'PRICE_BELOW_MIN',
      `„${tier.label}“ ზომის გზავნილის მინიმალური ფასი არის ${tier.base} ₾`,
      { tier: tier.id, minTotal: tier.base }
    );
  }

  const priceMode =
    recommendedPrice !== null && Math.abs(price - recommendedPrice) < 0.005 ? 'auto' : 'custom';

  return { ok: true, offeredPrice: price, priceMode, recommendedPrice };
}

module.exports = {
  DEFAULT_PRICING_CONFIG,
  ABSOLUTE_MIN_PRICE_PER_KG,
  ABSOLUTE_MAX_PRICE_PER_KG,
  PARCEL_TIERS,
  PARCEL_XLARGE_FREE_KG,
  PARCEL_EXTRA_PER_KG,
  PARCEL_ROUND_STEP,
  MAX_PARCEL_PRICE,
  norm,
  round2,
  getParcelTier,
  getPricingConfig,
  invalidatePricingCache,
  toPublicConfig,
  calcRecommendation,
  calcParcelRecommendation,
  estimateTotal,
  parsePriceInput,
  validateFixedPrice,
  resolveParcelPrice
};