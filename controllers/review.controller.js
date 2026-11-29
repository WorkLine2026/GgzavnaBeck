// 📂 backend/controllers/review.controller.js

const mongoose = require('mongoose');
const { PickupOffer, Review } = require('../models');
const User = require('../models/User');

// ============================================
// ⭐ შეფასების გაგზავნა
// ============================================
// POST /api/parcels/pickup-offers/:offerId/review
// body: { rating: 1..5, comment?: string }
//
// გამგზავნი აფასებს მძღოლს, მძღოლი — გამგზავნს.
// შესაძლებელია მხოლოდ delivered სტატუსის შემდეგ და ერთხელ.

exports.submitOfferReview = async (req, res) => {
  try {
    const { offerId } = req.params;
    const rating = Number(req.body?.rating);
    const comment = String(req.body?.comment || '').trim().slice(0, 500);

    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      return res.status(400).json({
        success: false,
        message: 'შეფასება უნდა იყოს 1-დან 5-მდე'
      });
    }

    const offer = await PickupOffer.findById(offerId);
    if (!offer) {
      return res.status(404).json({
        success: false,
        message: 'შეთავაზება ვერ მოიძებნა'
      });
    }

    if (offer.status !== 'delivered') {
      return res.status(400).json({
        success: false,
        message: 'შეფასება შესაძლებელია მხოლოდ დასრულებული მიწოდების შემდეგ'
      });
    }

    const isDriver = offer.driverId.toString() === req.userId;
    const isSender = offer.senderId.toString() === req.userId;

    if (!isDriver && !isSender) {
      return res.status(403).json({
        success: false,
        message: 'თქვენ არ გაქვთ ამ შეთავაზების შეფასების უფლება'
      });
    }

    if ((isSender && offer.reviewedBySender) || (isDriver && offer.reviewedByDriver)) {
      return res.status(409).json({
        success: false,
        message: 'თქვენ უკვე შეაფასეთ'
      });
    }

    const targetId = isSender ? offer.driverId : offer.senderId;
    const targetRole = isSender ? 'driver' : 'sender';

    try {
      await Review.create({
        offerId: offer._id,
        reviewerId: req.userId,
        targetId,
        targetRole,
        rating,
        comment
      });
    } catch (err) {
      if (err.code === 11000) {
        return res.status(409).json({
          success: false,
          message: 'თქვენ უკვე შეაფასეთ'
        });
      }
      throw err;
    }

    if (isSender) {
      offer.reviewedBySender = true;
    } else {
      offer.reviewedByDriver = true;
    }
    await offer.save();

    // რეიტინგის ხელახალი გადათვლა ყველა შეფასებიდან
    const agg = await Review.aggregate([
      { $match: { targetId } },
      { $group: { _id: '$targetId', avg: { $avg: '$rating' }, count: { $sum: 1 } } }
    ]);

    const ratingAvg = agg[0] ? Math.round(agg[0].avg * 10) / 10 : 0;
    const ratingCount = agg[0] ? agg[0].count : 0;

    await User.findByIdAndUpdate(targetId, { ratingAvg, ratingCount });

    res.status(201).json({
      success: true,
      message: 'შეფასება წარმატებით გაიგზავნა'
    });
  } catch (error) {
    console.error('Error submitting review:', error);
    if (error.name === 'CastError') {
      return res.status(404).json({
        success: false,
        message: 'შეთავაზება ვერ მოიძებნა'
      });
    }
    res.status(500).json({
      success: false,
      message: 'შეფასების გაგზავნა ვერ მოხერხდა'
    });
  }
};

// ============================================
// ⭐ მომხმარებლის რეიტინგის სტატისტიკა
// ============================================
// GET /api/users/:userId/rating-stats

exports.getUserRatingStats = async (req, res) => {
  try {
    const user = await User.findById(req.params.userId)
      .select('ratingAvg ratingCount')
      .lean();

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'მომხმარებელი ვერ მოიძებნა'
      });
    }

    res.json({
      success: true,
      stats: {
        ratingAvg: user.ratingAvg || 0,
        ratingCount: user.ratingCount || 0
      }
    });
  } catch (error) {
    console.error('Error fetching rating stats:', error);
    if (error.name === 'CastError') {
      return res.status(404).json({
        success: false,
        message: 'მომხმარებელი ვერ მოიძებნა'
      });
    }
    res.status(500).json({
      success: false,
      message: 'რეიტინგის ჩატვირთვა ვერ მოხერხდა'
    });
  }
};

// ============================================
// 👤 საჯარო პროფილი (ორივე როლისთვის)
// ============================================
// GET /api/users/:userId/public-profile   (PUBLIC — auth არ სჭირდება)
//
// აბრუნებს მხოლოდ უსაფრთხო ინფორმაციას: სახელს, გვარის პირველ ასოს,
// რეგისტრაციის თარიღს და როლების მიხედვით რეიტინგს/მიწოდებებს/შეფასებებს.
// ტელეფონი, ელფოსტა, პირადი ნომერი, მართვის მოწმობა და სახელმწიფო ნომერი
// არ ბრუნდება.

exports.getPublicProfile = async (req, res) => {
  try {
    const { userId } = req.params;

    if (!mongoose.isValidObjectId(userId)) {
      return res.status(404).json({
        success: false,
        message: 'მომხმარებელი ვერ მოიძებნა'
      });
    }

    const oid = new mongoose.Types.ObjectId(userId);

    const user = await User.findById(oid)
      .select('firstName lastName phoneVerified carModel createdAt')
      .lean();

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'მომხმარებელი ვერ მოიძებნა'
      });
    }

    // role: 'driver' | 'sender' (Review.targetRole)
    // offerField: PickupOffer-ში ამ როლის ველი ('driverId' | 'senderId')
    const buildSide = async (role, offerField) => {
      const [agg, completed, reviews] = await Promise.all([
        Review.aggregate([
          { $match: { targetId: oid, targetRole: role } },
          { $group: { _id: null, avg: { $avg: '$rating' }, count: { $sum: 1 } } }
        ]),
        PickupOffer.countDocuments({ [offerField]: oid, status: 'delivered' }),
        Review.find({ targetId: oid, targetRole: role })
          .sort({ createdAt: -1 })
          .limit(5)
          .populate('reviewerId', 'firstName')
          .lean()
      ]);

      return {
        ratingAvg: agg[0] ? Math.round(agg[0].avg * 10) / 10 : 0,
        ratingCount: agg[0] ? agg[0].count : 0,
        completed,
        reviews: reviews.map(r => ({
          rating: r.rating,
          comment: r.comment || '',
          authorName: r.reviewerId?.firstName || 'მომხმარებელი',
          createdAt: r.createdAt
        }))
      };
    };

    const [driver, sender] = await Promise.all([
      buildSide('driver', 'driverId'),
      buildSide('sender', 'senderId')
    ]);

    res.json({
      success: true,
      data: {
        _id: user._id,
        firstName: user.firstName,
        lastInitial: (user.lastName || '').charAt(0),
        phoneVerified: !!user.phoneVerified,
        carModel: user.carModel || undefined,
        memberSince: user.createdAt,
        driver,
        sender
      }
    });
  } catch (error) {
    console.error('Error fetching public profile:', error);
    res.status(500).json({
      success: false,
      message: 'პროფილის ჩატვირთვა ვერ მოხერხდა'
    });
  }
};