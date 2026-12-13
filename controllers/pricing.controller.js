// 📂 backend/controllers/pricing.controller.js

const CITY_COORDINATES = require('../data/cityCoordinates');
const { getPricingConfig, toPublicConfig } = require('../utils/pricing');

// ✅ PUBLIC: GET /api/parcels/pricing/config
// ფრონტი ერთხელ იტვირთავს და ადგილზე ითვლის პრევიუს
exports.getPricingConfig = async (req, res) => {
  try {
    const config = await getPricingConfig();

    res.set('Cache-Control', 'public, max-age=60');
    res.json({
      success: true,
      config: toPublicConfig(config),
      coordinates: CITY_COORDINATES
    });
  } catch (error) {
    console.error('Error fetching pricing config:', error);
    res.status(500).json({
      success: false,
      message: 'ტარიფების ჩატვირთვა ვერ მოხერხდა'
    });
  }
};