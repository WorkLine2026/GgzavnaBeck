const mongoose = require('mongoose');
const schema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: function () { return !this.guest; }, index: true },
  guest: { type: Boolean, default: false, index: true },
  guestSecretHash: { type: String, select: false },
  key: { type: String, required: true, unique: true },
  kind: { type: String, enum: ['web', 'fcm'], required: true },
  subscription: { type: mongoose.Schema.Types.Mixed, required: true }
}, { timestamps: true });
module.exports = mongoose.models.PushDevice || mongoose.model('PushDevice', schema);
