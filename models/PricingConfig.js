// 📂 backend/models/PricingConfig.js
//
// ერთი დოკუმენტი (key: 'default') — ფასის სისტემის ტარიფები.
// ადმინ პანელი მომავალში ამ დოკუმენტს დაარედაქტირებს; კოდის შეცვლა საჭირო არ იქნება.
// ⚠️ რედაქტირების შემდეგ utils/pricing.js-ის invalidatePricingCache() გამოიძახეთ
// (წინააღმდეგ შემთხვევაში ცვლილება მაქსიმუმ 60 წამში გააქტიურდება).

const mongoose = require('mongoose');

const PricingConfigSchema = new mongoose.Schema({
  key: {
    type: String,
    default: 'default',
    unique: true
  },

  // false → ითიშება მხოლოდ ავტომატური ზედა ზღვარი და უცნობი ქალაქის შეზღუდვა.
  // ჩვეულებრივი ვალიდაცია (არასწორი/უარყოფითი ფასი) რჩება.
  enabled: { type: Boolean, default: true },

  ratePerKgKm: { type: Number, default: 0.0012, min: 0 },   // ₾ / კგ / კმ
  roadFactor: { type: Number, default: 1.3, min: 1 },       // სწორი ხაზი → რეალური გზა
  minPricePerKg: { type: Number, default: 0.1, min: 0.1 },  // რეკომენდებულის ქვედა ზღვარი
  minTotalCharge: { type: Number, default: 5, min: 0 },     // მინიმალური სავარაუდო ჯამი (₾)
  maxMarkupPercent: { type: Number, default: 30, min: 0 },  // რეკომენდებულზე მაქს. რამდენი %-ით მეტი
  roundingStep: { type: Number, default: 0.05, min: 0.01 }, // დამრგვალება (₾)

  updatedAt: { type: Date, default: Date.now }
}, {
  collection: 'pricing_config',
  timestamps: false
});

module.exports =
  mongoose.models.PricingConfig ||
  mongoose.model('PricingConfig', PricingConfigSchema);