const mongoose = require('mongoose');

// ============================================
// PARCEL MODEL - Sender განცხადება
// ============================================

const ParcelSchema = new mongoose.Schema({
  // Sender Info
  senderId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true
  },
  senderName: {
    type: String,
    default: 'უსახელო გამგზავნელი'
  },
  senderPhone: {
    type: String,
    required: true
  },
  senderEmail: {
    type: String,
    default: ''
  },

  // Recipient Info
  recipientPhone: {
    type: String,
    required: true
  },

  // Parcel Details
  from: {
    type: String,
    required: true,
    index: true
  },
  to: {
    type: String,
    required: true,
    index: true
  },
  shipDate: {
    type: Date,
    required: true,
    index: true
  },
  // ⏰ გაგზავნის საათი "HH:MM" (თბილისის დრო)
  shipTime: {
    type: String,
    default: '14:00'
  },
  description: {
    type: String,
    required: true
  },
  weight: {
    type: Number,
    required: true, // kg
    min: 0.1,
    max: 300
  },

  // ✅ ნივთის ღირებულება (₾) — არასავალდებულო
  value: {
    type: Number,
    required: false, // ნივთის ღირებულება გამგზავნისთვის არასავალდებულოა
    min: 1,
    max: 1000000,
    default: undefined
  },

  // 📏 ზომა — არასავალდებულო
  size: {
    type: String,
    enum: ['small', 'medium', 'large', 'xlarge'],
    default: undefined
  },

  // 💰 გაგზავნის ფასი (₾). null = "ფასი შეთანხმებით"
  offeredPrice: {
    type: Number,
    min: 0.01,
    default: null
  },

  // 💰 auto → სისტემის რეკომენდებული | custom → გამგზავნმა შეცვალა | negotiable → შეთანხმებით
  priceMode: {
    type: String,
    enum: ['auto', 'custom', 'negotiable'],
    default: 'negotiable'
  },

  // 💰 სისტემის მიერ გამოთვლილი რეკომენდებული ფასი (სტატისტიკისთვის)
  recommendedPrice: {
    type: Number,
    default: null
  },

  notes: {
    type: String,
    default: ''
  },

  // ✅ გზავნილის ფოტოები (მაქს. 3, URL-ების მასივი)
  images: {
    type: [String],
    default: []
  },

  // Status Pipeline
  status: {
    type: String,
    enum: ['pending', 'accepted', 'in-transit', 'delivered', 'cancelled'],
    default: 'pending',
    index: true
  },

  // Driver Info (ერთხელ მძღოლმა მიიღო)
  acceptedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },
  acceptedTrip: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'DriverTrip',
    default: null
  },

  // Timestamps
  createdAt: {
    type: Date,
    default: Date.now,
    index: true
  },
  acceptedAt: {
    type: Date,
    default: null
  },
  deliveredAt: {
    type: Date,
    default: null
  },

  // ⏳ ვადის გასვლის შეტყობინებების დუბლირებისგან დასაცავად
  expiryWarnedAt: {
    type: Date,
    default: null
  },
  expiredNoticeAt: {
    type: Date,
    default: null
  }
}, {
  collection: 'parcels',
  timestamps: false
});

// ============================================
// DRIVER TRIP MODEL - მძღოლის ტრიპი
// ============================================

const DriverTripSchema = new mongoose.Schema({
  // Driver Info
  driverId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true
  },

  // Trip Details
  from: {
    type: String,
    required: true,
    index: true
  },
  to: {
    type: String,
    required: true,
    index: true
  },
  departureDate: {
    type: Date,
    required: true,
    index: true
  },
  // ⏰ გასვლის საათი "HH:MM" (თბილისის დრო) — შეხსენებისთვის   ✅ NEW
  departureTime: {
    type: String,
    default: ''
  },

  // Capacity
  availableSpace: {
    type: Number,
    required: true, // kg
    min: 1,
    max: 1000
  },
  pricePerKg: {
    type: Number,
    min: 0.1,
    default: null // ✅ სურვილისამებრ — null ნიშნავს "შეთანხმებით"
  },

  // Driver Contact
  personalNumber: {
    type: String,
    default: ''
  },
  senderPhone: {
    type: String,
    default: ''
  },

  // Vehicle Info
  carModel: {
    type: String,
    default: ''
  },
  carPlate: {
    type: String,
    default: ''
  },
  comments: {
    type: String,
    default: ''
  },

  // ✅ მანქანის ფოტოები (მაქს. 3, URL-ების მასივი)
  images: {
    type: [String],
    default: []
  },

  // Trip Status
  status: {
    type: String,
    enum: ['pending', 'active', 'in-progress', 'completed', 'cancelled'],
    default: 'pending',
    index: true
  },

  // Accepted Shippings
  acceptedShippings: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Parcel'
  }],

  // Timestamps
  createdAt: {
    type: Date,
    default: Date.now,
    index: true
  },
  startedAt: {
    type: Date,
    default: null
  },
  completedAt: {
    type: Date,
    default: null
  },

  // 🔔 რომელი გასვლის დროზე გაიგზავნა შეხსენება (დუბლირებისგან დასაცავად)   ✅ NEW
  reminderSentFor: {
    type: Date,
    default: null
  },
  expiredNoticeAt: {
    type: Date,
    default: null
  }
}, {
  collection: 'driver_trips',
  timestamps: false
});

// ============================================
// HANDOVER PHOTO (ქვესქემა) - აღების / ჩაბარების ფოტო
// ============================================
// 📸 stage: pickup (აღებისას) | delivery (ჩაბარებისას)
// 📸 by: ვინ გადაუღო — driver | sender
// createdAt სერვერზე იწერება, ამიტომ დავის დროს ატვირთვის დრო სანდოა.

const HandoverPhotoSchema = new mongoose.Schema({
  stage: {
    type: String,
    enum: ['pickup', 'delivery'],
    required: true
  },
  by: {
    type: String,
    enum: ['driver', 'sender'],
    required: true
  },
  url: {
    type: String,
    required: true
  },
  createdAt: {
    type: Date,
    default: Date.now
  }
}, {
  _id: false
});

// ============================================
// PICKUP OFFER MODEL - ნივთის წაღების მოთხოვნა
// ============================================
// მძღოლი ითხოვს კონკრეტული parcel-ის წაღებას → სენდერი
// ეთანხმება/არ ეთანხმება → მიწოდების პროცესი → ორმხრივი დადასტურება.

const PickupOfferSchema = new mongoose.Schema({
  parcelId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Parcel',
    required: true,
    index: true
  },
  driverId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true
  },
  senderId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true
  },

  // pending → (accepted/rejected) → in-transit → delivered
  // (cancelled — სარეზერვოდ, თუ მომავალში საჭირო გახდება მოთხოვნის გაუქმება)
  status: {
    type: String,
    enum: ['pending', 'accepted', 'rejected', 'in-transit', 'delivered', 'cancelled'],
    default: 'pending',
    index: true
  },

  driverConfirmedComplete: {
    type: Boolean,
    default: false
  },
  senderConfirmedComplete: {
    type: Boolean,
    default: false
  },

  // ⭐ ვინ უკვე შეაფასა მეორე მხარე ამ შეთავაზებაზე
  reviewedBySender: {
    type: Boolean,
    default: false
  },
  reviewedByDriver: {
    type: Boolean,
    default: false
  },

  // 📸 აღების / ჩაბარების ფოტოები (გამგზავნიც და მძღოლიც)
  handoverPhotos: {
    type: [HandoverPhotoSchema],
    default: []
  },

  createdAt: {
    type: Date,
    default: Date.now,
    index: true
  },
  respondedAt: {
    type: Date,
    default: null
  },
  completedAt: {
    type: Date,
    default: null
  }
}, {
  collection: 'pickup_offers',
  timestamps: false
});

// ============================================
// TRIP PICKUP REQUEST MODEL - გამგზავნის მოთხოვნა კონკრეტულ მგზავრობაზე
// ============================================
// გამგზავნი ხედავს მძღოლის უკვე გამოქვეყნებულ ტრიპს (trip-detail
// გვერდი) და ითხოვს იმ კონკრეტულ ტრიპზე თავისი ნივთის გაგზავნას.
// ეს არის PickupOffer-ის საწინააღმდეგო მიმართულება: იქ მძღოლი ითხოვს
// კონკრეტული parcel-ის წაღებას, აქ კი გამგზავნი ითხოვს კონკრეტულ trip-ზე ჩატვირთვას.

const TripPickupRequestSchema = new mongoose.Schema({
  tripId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'DriverTrip',
    required: true,
    index: true
  },
  driverId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true
  },
  senderId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true
  },
  message: {
    type: String,
    default: ''
  },

  // 📦 რომელი ნივთის გაგზავნა სურს გამგზავნს ამ მგზავრობაზე
  parcelId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Parcel',
    default: null,
    index: true
  },

  // pending → accepted/rejected
  status: {
    type: String,
    enum: ['pending', 'accepted', 'rejected'],
    default: 'pending',
    index: true
  },

  createdAt: {
    type: Date,
    default: Date.now,
    index: true
  },
  respondedAt: {
    type: Date,
    default: null
  }
}, {
  collection: 'trip_pickup_requests',
  timestamps: false
});

// ============================================
// REVIEW MODEL - შეფასება (გამგზავნი ↔ მძღოლი)
// ============================================

const ReviewSchema = new mongoose.Schema({
  offerId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'PickupOffer',
    required: true,
    index: true
  },
  reviewerId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  targetId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true
  },
  targetRole: {
    type: String,
    enum: ['driver', 'sender'],
    required: true
  },
  rating: {
    type: Number,
    required: true,
    min: 1,
    max: 5
  },
  comment: {
    type: String,
    default: '',
    maxlength: 500
  },
  createdAt: {
    type: Date,
    default: Date.now
  }
}, {
  collection: 'reviews',
  timestamps: false
});

// ============================================
// INDEXES (Performance Optimization)
// ============================================

ParcelSchema.index({ senderId: 1, status: 1 });
ParcelSchema.index({ from: 1, to: 1, shipDate: 1 });
ParcelSchema.index({ status: 1, createdAt: -1 }); // for public recent requests
ParcelSchema.index({ status: 1, shipDate: 1 });   // for expireParcels job

DriverTripSchema.index({ driverId: 1, status: 1 });
DriverTripSchema.index({ from: 1, to: 1, departureDate: 1 });
DriverTripSchema.index({ status: 1, createdAt: -1 }); // for public recent trips

PickupOfferSchema.index({ parcelId: 1, status: 1 });
PickupOfferSchema.index({ driverId: 1, status: 1 });
PickupOfferSchema.index({ senderId: 1, status: 1 });
// ✅ ერთ მძღოლს ერთ კონკრეტულ parcel-ზე ერთდროულად მხოლოდ ერთი
// "pending" მოთხოვნის გაგზავნა შეუძლია (დუბლირებული spam-ის თავიდან ასაცილებლად)
PickupOfferSchema.index(
  { parcelId: 1, driverId: 1, status: 1 },
  { unique: true, partialFilterExpression: { status: 'pending' } }
);

TripPickupRequestSchema.index({ tripId: 1, status: 1 });
TripPickupRequestSchema.index({ driverId: 1, status: 1 });
TripPickupRequestSchema.index({ senderId: 1, status: 1 });
// ✅ ერთ გამომგზავნს ერთ კონკრეტულ trip-ზე ერთდროულად მხოლოდ ერთი
// "pending" მოთხოვნის გაგზავნა შეუძლია
TripPickupRequestSchema.index(
  { tripId: 1, senderId: 1, status: 1 },
  { unique: true, partialFilterExpression: { status: 'pending' } }
);

// ⭐ ერთმა ადამიანმა ერთ შეთავაზებაზე მხოლოდ ერთხელ შეაფასოს
ReviewSchema.index({ offerId: 1, reviewerId: 1 }, { unique: true });

// ============================================
// EXPORTS
// ============================================

module.exports = {
  Parcel: mongoose.model('Parcel', ParcelSchema),
  DriverTrip: mongoose.model('DriverTrip', DriverTripSchema),
  PickupOffer: mongoose.model('PickupOffer', PickupOfferSchema),
  TripPickupRequest: mongoose.model('TripPickupRequest', TripPickupRequestSchema),
  Review: mongoose.model('Review', ReviewSchema) // ✅ NEW
};
