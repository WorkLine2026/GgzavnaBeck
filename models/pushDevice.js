const mongoose = require('mongoose');
const schema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  key: { type: String, required: true, unique: true },
  kind: { type: String, enum: ['web', 'fcm'], required: true },
  subscription: { type: mongoose.Schema.Types.Mixed, required: true }
}, { timestamps: true });
module.exports = mongoose.models.PushDevice || mongoose.model('PushDevice', schema);
