const Booking = require('../models/Booking');
const { hasRole } = require('../utils/roles');
const ParkingSpot = require('../models/ParkingSpot');
const logger = require('../utils/logger');
const { emitToUser } = require('../config/socket');
const NotificationService = require('../services/notificationService');
const PaymentService = require('../services/paymentService');
const BookingRefundPolicy = require('../services/BookingRefundPolicy');
const CommissionService = require('../services/CommissionService');
const PayoutService = require('../services/payments/PayoutService');
const BookingSettlementService = require('../services/payments/BookingSettlementService');
const BookingRefundService = require('../services/BookingRefundService');
const { metresBetween } = require('../utils/geo');

/**
 * How many times one owner may send a driver back to the spot before it stops
 * being a mistake and becomes a dispute for ParkStop to settle. Each refusal
 * restarts the driver's meter, so this cannot be unlimited.
 */
const MAX_CHECKOUT_DISPUTES = Number(process.env.MAX_CHECKOUT_DISPUTES || 2);

/**
 * How far from the spot a driver may be and still end their session, in
 * metres. Generous on purpose: a phone's fix drifts, driveways sit behind
 * buildings, and refusing an honest driver standing at the gate is worse than
 * letting one stand across the road.
 */
const CHECKOUT_RADIUS_M = Number(process.env.CHECKOUT_RADIUS_M || 250);

/**
 * What to tell a driver who just cancelled. "Booking cancelled successfully"
 * on a refund that failed told them nothing was owed; they need to know the
 * money is still coming.
 */
function cancelMessage(refund) {
  if (!refund || !(refund.refundAmount > 0)) return 'Booking cancelled successfully';
  const amt = `₹${refund.refundAmount}`;
  switch (refund.status) {
    case 'processed':
      return `Booking cancelled. ${amt} will be returned to your original payment method.`;
    case 'failed':
      return `Booking cancelled. Your ${amt} refund did not go through yet. We are retrying it automatically and will notify you when it is on its way.`;
    case 'needs_review':
      return `Booking cancelled. Your ${amt} refund needs a manual check. Our team has been told and will process it.`;
    default:
      return `Booking cancelled. Your ${amt} refund is being processed.`;
  }
}

class BookingController {

  /**
   * CREATE BOOKING (Finder Only)
   */
  static async createBooking(req, res) {
    try {
      if (!hasRole(req.user, 'FINDER')) {
        return res.status(403).json({
          success: false,
          message: 'Only finders can create bookings'
        });
      }

      // Payment is always online (Razorpay). Any payment_mode the app sends is ignored.
      const { spot_id, start_time, end_time, slot_name, vehicle_type, vehicle_subtype } = req.body;

      const booking = await Booking.create({
        user_id: req.user.id,
        spot_id,
        start_time,
        end_time,
        slot_name: slot_name || null,
        vehicle_type: vehicle_type || 'car',
        vehicle_subtype: vehicle_subtype || null
      });

      // Real-time notification to Spotter (and confirmation to the Finder)
      try {
        const spot = await ParkingSpot.findById(spot_id);
        if (spot && spot.spotter_id) {
          booking.finder_name = req.user.name || 'A driver';
          await NotificationService.notifyNewBooking(spot.spotter_id, booking);
        }
        // Confirm the reservation to the finder (their check-in OTP is in-app).
        await NotificationService.notifyBookingConfirmed(req.user.id, booking);
      } catch (err) {
        logger.error('Notification error in createBooking:', err);
      }

      res.status(201).json({
        success: true,
        message: 'Booking reserved. Share OTP with spotter.',
        data: booking
      });

    } catch (error) {
      logger.error('Create booking error details:', {
        message: error.message,
        stack: error.stack,
        user: req.user
      });

      res.status(400).json({
        success: false,
        message: error.message || 'Booking process encountered an unexpected error'
      });
    }
  }

  /**
   * VERIFY OTP (Spotter Only)
   */
  static async verifyOTP(req, res) {
    try {
      if (!hasRole(req.user, 'SPOTTER')) {
        return res.status(403).json({
          success: false,
          message: 'Only spotters can verify OTP'
        });
      }

      const { bookingId, otp } = req.body;

      if (!bookingId || !otp) {
        return res.status(400).json({
          success: false,
          message: 'Booking ID and OTP are required'
        });
      }

      // Ensure spot belongs to this spotter
      const booking = await Booking.findById(bookingId);

      if (!booking) {
        return res.status(404).json({
          success: false,
          message: 'Booking not found'
        });
      }

      const spot = await ParkingSpot.findById(booking.spot_id);

      if (!spot || spot.spotter_id !== req.user.id) {
        return res.status(403).json({
          success: false,
          message: 'Unauthorized to verify this booking'
        });
      }

      // The bay is not given up until the money is in.
      //
      // Parking is paid for at booking now, so an unpaid booking reaching
      // check-in means the payment did not go through. Letting it in anyway is
      // how an owner ends up having sold two hours of their driveway and being
      // credited nothing: settlement refuses to pay out a booking that was
      // never paid, and the debt only ever lands back on the finder's wallet.
      if (booking.payment_status !== 'paid') {
        return res.status(402).json({
          success: false,
          code: 'PAYMENT_REQUIRED',
          message: 'This booking has not been paid for yet. Ask the driver to pay in the ParkStop app, then check them in.'
        });
      }

      const updatedBooking = await Booking.verifyOTP(bookingId, otp);

      // Instantly tell the FINDER they're checked in so their screen advances
      // to the active session immediately (the 3s poll is a fallback, and was
      // also silently broken by a string-vs-number booking id mismatch).
      try { emitToUser(booking.user_id, 'booking:checkedin', updatedBooking); } catch (e) { logger.warn('checkedin emit failed:', e?.message); }

      res.json({
        success: true,
        message: 'Booking activated successfully',
        data: Booking.forOwner(updatedBooking)
      });

    } catch (error) {
      logger.error('OTP verification error:', error);

      res.status(400).json({
        success: false,
        message: error.message || 'OTP verification failed'
      });
    }
  }

  /**
   * VERIFY CHECKOUT OTP (Spotter Only)
   */
  static async verifyCheckoutOTP(req, res) {
    try {
      if (!hasRole(req.user, 'SPOTTER')) {
        return res.status(403).json({
          success: false,
          message: 'Only spotters can verify checkout OTP'
        });
      }

      const { bookingId, otp } = req.body;

      if (!bookingId || !otp) {
        return res.status(400).json({
          success: false,
          message: 'Booking ID and OTP are required'
        });
      }

      // Confirm this spotter actually owns the spot, exactly as verifyOTP does.
      // Without it any authenticated spotter could burn another booking's three
      // OTP attempts and lock its checkout permanently — the finder would then
      // be unable to end their session at all.
      const target = await Booking.findById(bookingId);
      if (!target) {
        return res.status(404).json({
          success: false,
          message: 'Booking not found'
        });
      }

      const targetSpot = await ParkingSpot.findById(target.spot_id);
      if (!targetSpot || targetSpot.spotter_id !== req.user.id) {
        return res.status(403).json({
          success: false,
          message: 'Unauthorized to verify this booking'
        });
      }

      const completedBooking = await Booking.verifyCheckoutOTP(bookingId, otp);

      // 💰 Settle commission + payout (unified — see BookingSettlementService)
      const settledBooking = await Booking.findById(bookingId);
      if (settledBooking) {
        await BookingSettlementService.settleCompletedBooking(
          settledBooking,
          settledBooking.parking_spots
        );
      }

      res.json({
        success: true,
        message: 'Checkout verified and booking completed',
        data: Booking.forOwner(completedBooking)
      });

    } catch (error) {
      logger.error('Checkout verification error:', error);
      res.status(400).json({
        success: false,
        message: error.message || 'Checkout verification failed'
      });
    }
  }

  /**
   * FINDER CHECKOUT — RETIRED.
   *
   * This used to let a finder call Booking.complete() on their own booking
   * directly: no checkout OTP, and — more importantly — no owner confirmation.
   * That is the entire thing request-checkout / confirm-checkout exists to
   * enforce. A rider could close the session themselves, the bay would free up
   * and the billable end time would lock, with the spot owner never asked
   * whether the car had actually left.
   *
   * Nothing calls it. The finder app uses request-checkout (index.tsx:4621,
   * 4669) and the spotter app confirms it (spotter/_layout.tsx:101). If an
   * owner never responds, bookingExpiryService.autoCompleteBooking closes the
   * session on a timer — so removing this leaves no one stranded.
   *
   * The route is kept, answering 409, rather than deleted: an older build
   * still calling it gets a message that says what to do instead of a bare
   * 404 that looks like the server is broken.
   */
  static async finderCheckout(req, res) {
    return res.status(409).json({
      success: false,
      code: 'CHECKOUT_REQUIRES_OWNER',
      message: 'Ending a session now needs the spot owner to confirm. Please update the app and use "End session".'
    });
  }

  /**
   * REQUEST CHECKOUT (Finder only)
   * Finder taps "End Session": lock the billable end time to NOW and move the
   * booking into the owner-confirmation gate. Payment stays locked until the spot
   * owner confirms (strict). Calling again while already pending just re-notifies
   * the owner (the "Nudge owner" button).
   */
  static async requestCheckout(req, res) {
    try {
      if (!hasRole(req.user, 'FINDER')) {
        return res.status(403).json({ success: false, message: 'Only finders can end their session' });
      }

      const bookingId = req.params.id;
      // Reassigned below: stamping the end of the session re-reads the row, and
      // the balance check must see the freshly priced figures, not the ones
      // from before the meter stopped.
      let booking = await Booking.findById(bookingId);
      if (!booking) {
        return res.status(404).json({ success: false, message: 'Booking not found' });
      }
      if (booking.user_id !== req.user.id) {
        return res.status(403).json({ success: false, message: 'Unauthorized' });
      }
      // Judge "already closed" by the session, not by the money.
      //
      // This used to refuse any booking whose payment_status was 'paid'. That
      // was safe while payment could only happen at checkout, but the owner's
      // QR screen can collect at any time, including before the car leaves. A
      // driver whose booking was paid early then tapped End Session and was
      // told "This session is already closed" -- with no way out until the
      // two-hour sweep closed it for them.
      if (booking.status === 'completed') {
        return res.status(400).json({ success: false, message: 'This session is already closed' });
      }

      const spot = await ParkingSpot.findById(booking.spot_id);
      if (!spot) {
        return res.status(404).json({ success: false, message: 'Spot not found' });
      }

      // The driver has to actually be at the spot.
      //
      // The app already refuses to send this from more than 250 m away -- but
      // that check runs on the driver's own phone, so the server never sees it
      // and anything calling the API directly walks straight past it. A driver
      // could end their session from home, wait out an owner who was asleep,
      // and have the 15-minute sweep close it for them with the car still in
      // the bay: meter stopped, bill frozen at the tap, spot back on the map
      // as free. The owner's "Car is still here" answer only helps an owner
      // who is looking at their phone.
      //
      // Checked BEFORE the meter is stopped below. A refused attempt must not
      // leave an actual_end_time behind, or a driver too far away still gets
      // to freeze their price and go on parking against it.
      //
      // This is not proof -- coordinates come from the driver's phone and a
      // determined faker can send whatever they like. It closes the easy door.
      // The owner's refusal and the checkout PIN are what stand behind it.
      //
      // Skipped while already checkout_pending: that call is the app
      // re-notifying a silent owner, and a driver waiting by their car should
      // not be refused a nudge because their fix drifted.
      const spotLat = spot.latitude == null ? null : Number(spot.latitude);
      const spotLng = spot.longitude == null ? null : Number(spot.longitude);
      const hasSpotPin = Number.isFinite(spotLat) && Number.isFinite(spotLng);

      if (booking.status === 'active' && hasSpotPin) {
        const lat = Number(req.body?.lat ?? req.body?.latitude);
        const lng = Number(req.body?.lng ?? req.body?.longitude);

        if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
          // Allowing this would make the whole check optional: anyone wanting
          // past it would simply leave the coordinates out. The driver is not
          // stuck -- the owner can end the session at the spot with the
          // checkout PIN, and the two-hour sweep closes a forgotten one.
          return res.status(403).json({
            success: false,
            code: 'LOCATION_REQUIRED',
            message: 'Turn on location so we can confirm you are at the spot, then end your session again. The owner can also end it with your checkout PIN.'
          });
        }

        const away = Math.round(metresBetween(lat, lng, spotLat, spotLng));
        if (away > CHECKOUT_RADIUS_M) {
          return res.status(403).json({
            success: false,
            code: 'TOO_FAR_FROM_SPOT',
            distance_m: away,
            message: `You are about ${away >= 1000 ? `${(away / 1000).toFixed(1)} km` : `${away} m`} from the spot. Go back to your vehicle to end the session.`
          });
        }
      }

      const prisma = require('../config/prisma');
      let updated = booking;

      // Stop the meter the FIRST time they ask to leave, and price it then.
      //
      // Two reasons it is stamped here rather than at completion. The finder
      // must be quoted a figure that does not move while they are paying it —
      // a total that crept up between the quote and the payment would leave a
      // few rupees outstanding and bounce them back out of checkout. And the
      // charge must not depend on how quickly the owner gets round to
      // confirming. Re-asking later does not move it: the stamp is only taken
      // when there isn't one.
      if (booking.status === 'active' && !booking.actual_end_time) {
        const endedAt = new Date();
        const { hours, actualCharge } = await Booking.priceForStay(booking, endedAt);
        const { total } = BookingRefundPolicy.finalChargeFor({
          amountPaid: Number(booking.amount_paid) || 0,
          actualCharge,
          advanceFee: Number(booking.advance_fee) || 0
        });
        booking = await prisma.bookings.update({
          where: { id: parseInt(bookingId) },
          data: { actual_end_time: endedAt, total_price: total, hours, updated_at: endedAt },
          include: { parking_spots: true }
        });
      }

      // Settle up before the session closes.
      //
      // Inside the booked window, or within the overstay grace, this is zero
      // and the driver goes straight through. Past the grace it is the
      // overstay, and the app shows "Pay and end session" instead of "End
      // session". The amount is already frozen by the stamp above, so paying
      // it clears it.
      const payer = booking.user_id
        ? await prisma.users.findUnique({ where: { id: booking.user_id } })
        : null;
      const { total: amountDue } = PaymentService.computePayable(booking, payer);
      if (amountDue > 0) {
        return res.status(402).json({
          success: false,
          code: 'PAYMENT_REQUIRED',
          amount_due: amountDue,
          message: `Please pay \u20B9${amountDue} for the extra time before ending this session.`
        });
      }

      if (booking.status === 'active') {
        updated = await prisma.bookings.update({
          where: { id: parseInt(bookingId) },
          data: { status: 'checkout_pending', updated_at: new Date() }
        });
      } else if (booking.status !== 'checkout_pending') {
        return res.status(400).json({ success: false, message: 'Session cannot be checked out from its current state' });
      }
      // else already checkout_pending -> fall through and just re-notify (nudge)

      try {
        emitToUser(spot.spotter_id, 'booking:checkout_requested', {
          id: updated.id,
          spot_id: updated.spot_id,
          spot_title: spot.title,
          slot_name: updated.slot_name,
          total_price: updated.total_price,
          requested_at: new Date()
        });
      } catch (e) { logger.warn('checkout_requested emit failed:', e?.message); }

      // Also a push, so the owner hears about it with the app closed. If they
      // do not confirm within 15 minutes, the server confirms for them.
      Promise.resolve()
        .then(() => NotificationService.sendPushNotification(spot.spotter_id, {
          title: 'Driver is leaving',
          body: `Confirm the car has left ${spot.title || 'your spot'} so the driver can pay.`,
          data: { bookingId: updated.id, type: 'checkout_requested' }
        }))
        .catch((e) => logger.warn('checkout_requested push failed:', e?.message));

      return res.json({
        success: true,
        message: 'Waiting for the spot owner to confirm your checkout',
        data: updated
      });
    } catch (error) {
      logger.error('Request checkout error:', error);
      return res.status(500).json({ success: false, message: 'Failed to request checkout' });
    }
  }

  /**
   * DISPUTE CHECKOUT (Spotter only)
   *
   * The owner's answer when the car has NOT actually gone.
   *
   * Confirming was the only answer an owner had, and "Not yet" only hid the
   * banner -- the 15-minute sweep then confirmed for them anyway. So a driver
   * could tap "End session" from anywhere, wait out a sleeping owner, and have
   * the session closed with their car still in the bay: the meter stopped, the
   * bill fixed at that moment, and the spot shown as free while it was not.
   * The app checks the driver's distance from the spot, but that check runs on
   * the driver's own phone and decides nothing.
   *
   * This puts the session back on the clock. Clearing actual_end_time is the
   * whole point: the price was written when the driver asked to leave, and
   * leaving it there would let them freeze the bill early and keep parking.
   * Cleared, the next checkout prices the time they actually used.
   *
   * Capped, because this cuts both ways -- an owner who could dispute forever
   * would be running a driver's bill up at will.
   */
  static async disputeCheckout(req, res) {
    try {
      if (!hasRole(req.user, 'SPOTTER')) {
        return res.status(403).json({ success: false, message: 'Only the spot owner can answer a checkout request' });
      }

      const bookingId = req.params.id;
      const booking = await Booking.findById(bookingId);
      if (!booking) {
        return res.status(404).json({ success: false, message: 'Booking not found' });
      }

      const spot = await ParkingSpot.findById(booking.spot_id);
      if (!spot || spot.spotter_id !== req.user.id) {
        return res.status(403).json({ success: false, message: 'Unauthorized to answer this checkout' });
      }
      if (booking.status !== 'checkout_pending') {
        return res.status(400).json({ success: false, message: 'This booking is not awaiting your confirmation' });
      }

      const used = Number(booking.checkout_disputes || 0);
      if (used >= MAX_CHECKOUT_DISPUTES) {
        return res.status(400).json({
          success: false,
          code: 'DISPUTE_LIMIT_REACHED',
          message: `You have already sent this driver back ${used} times. Please report a problem so ParkStop can look into it.`
        });
      }

      const prisma = require('../config/prisma');
      const updated = await prisma.bookings.update({
        where: { id: parseInt(bookingId) },
        data: {
          status: 'active',
          // The meter runs again, and the next checkout reprices from scratch.
          actual_end_time: null,
          checkout_disputes: { increment: 1 },
          updated_at: new Date()
        }
      });

      const left = MAX_CHECKOUT_DISPUTES - Number(updated.checkout_disputes || 0);

      try {
        emitToUser(booking.user_id, 'booking:checkout_disputed', {
          id: updated.id,
          spot_title: spot.title,
          disputes_left: left
        });
      } catch (e) { logger.warn('checkout_disputed emit failed:', e?.message); }

      // The driver is very likely walking away from the spot, so a push is the
      // only thing that reaches them.
      Promise.resolve()
        .then(() => NotificationService.sendPushNotification(booking.user_id, {
          title: 'Your car is still at the spot',
          body: `${spot.title || 'The spot owner'} says your vehicle has not left yet. Move it, then end your session from the spot. Your parking time is still running.`,
          data: { bookingId: updated.id, type: 'checkout_disputed' }
        }))
        .catch((e) => logger.warn('checkout_disputed push failed:', e?.message));

      logger.info(`Owner ${req.user.id} disputed checkout for booking ${bookingId} (${updated.checkout_disputes} of ${MAX_CHECKOUT_DISPUTES})`);

      return res.json({
        success: true,
        message: 'The driver has been told their car is still at your spot. Their parking time keeps running.',
        disputes_left: left,
        data: updated
      });
    } catch (error) {
      logger.error('Dispute checkout error:', error);
      return res.status(500).json({ success: false, message: 'Failed to answer this checkout request' });
    }
  }

  /**
   * CONFIRM CHECKOUT (Spotter only)
   * Owner confirms the finder has left. Finalises the session (same path as
   * finderCheckout) and unlocks the finder's payment screen via socket. Only
   * allowed from checkout_pending, so a finder can never self-checkout.
   */
  static async confirmCheckout(req, res) {
    try {
      if (!hasRole(req.user, 'SPOTTER')) {
        return res.status(403).json({ success: false, message: 'Only the spot owner can confirm checkout' });
      }

      const bookingId = req.params.id;
      const booking = await Booking.findById(bookingId);
      if (!booking) {
        return res.status(404).json({ success: false, message: 'Booking not found' });
      }

      const spot = await ParkingSpot.findById(booking.spot_id);
      if (!spot || spot.spotter_id !== req.user.id) {
        return res.status(403).json({ success: false, message: 'Unauthorized to confirm this checkout' });
      }
      if (booking.status !== 'checkout_pending') {
        return res.status(400).json({ success: false, message: 'This booking is not awaiting your confirmation' });
      }

      const completedBooking = await Booking.complete(bookingId);

      const settledBooking = await Booking.findById(bookingId);
      if (settledBooking) {
        await BookingSettlementService.settleCompletedBooking(
          settledBooking,
          settledBooking.parking_spots
        );
      }

      try { emitToUser(booking.user_id, 'booking:checkout_confirmed', completedBooking); } catch (e) { logger.warn('checkout_confirmed emit failed:', e?.message); }

      return res.json({
        success: true,
        message: 'Checkout confirmed',
        data: Booking.forOwner(completedBooking)
      });
    } catch (error) {
      logger.error('Confirm checkout error:', error);
      return res.status(500).json({ success: false, message: error.message || 'Failed to confirm checkout' });
    }
  }

  /**
   * COMPLETE BOOKING (Spotter Only)
   */
  static async completeBooking(req, res) {
    try {
      if (!hasRole(req.user, 'SPOTTER')) {
        return res.status(403).json({
          success: false,
          message: 'Only spotters can complete bookings'
        });
      }

      const bookingId = req.params.id;
      const { otp } = req.body;

      const booking = await Booking.findById(bookingId);

      if (!booking) {
        return res.status(404).json({
          success: false,
          message: 'Booking not found'
        });
      }

      const spot = await ParkingSpot.findById(booking.spot_id);

      if (!spot || spot.spotter_id !== req.user.id) {
        return res.status(403).json({
          success: false,
          message: 'Unauthorized to complete this booking'
        });
      }

      const completedBooking = await Booking.complete(bookingId, otp);

      // 💰 Settle commission + payout (unified — see BookingSettlementService)
      const settledData = await Booking.findById(bookingId);
      if (settledData) {
        await BookingSettlementService.settleCompletedBooking(
          settledData,
          settledData.parking_spots
        );
      }

      res.json({
        success: true,
        message: 'Booking completed successfully',
        data: Booking.forOwner(completedBooking)
      });

    } catch (error) {
      logger.error('Complete booking error:', error);
      res.status(400).json({
        success: false,
        message: error.message || 'Failed to complete booking'
      });
    }
  }

  /**
   * GET CHECKOUT AMOUNT (Spotter or Finder)
   * Calculates the final amount including arrears for the QR Code display
   */
  static async getCheckoutAmount(req, res) {
    try {
      const bookingId = req.params.id;
      const booking = await Booking.findById(bookingId);

      if (!booking) {
        return res.status(404).json({ success: false, message: 'Booking not found' });
      }

      // Only the two people with business here.
      //
      // This endpoint had NO authorization at all — any authenticated user
      // could read any booking's price by guessing an id, and with it the
      // rider's arrears, which is their negative wallet balance across the
      // whole platform. Role alone is not enough either: being a spotter does
      // not entitle you to another spotter's bookings.
      const spot = await ParkingSpot.findById(booking.spot_id);
      const isFinder = booking.user_id === req.user.id;
      const isOwner = !!spot && spot.spotter_id === req.user.id;

      if (!isFinder && !isOwner) {
        return res.status(403).json({ success: false, message: 'Not your booking' });
      }

      // Quote exactly what the driver will be charged.
      //
      // This read total_price and added arrears by hand, which no longer
      // matches what the payment routes take. PaymentService.computePayable
      // also adds the advance fee, which lives in its own column, and takes
      // off anything already collected -- so after an overstay this screen
      // showed the whole new price while the QR charged only the difference.
      // One definition, shared with the order and QR routes.
      const finder = booking.user_id
        ? await require('../config/prisma').users.findUnique({ where: { id: booking.user_id } })
        : null;
      const { base: basePrice, arrears, total } = PaymentService.computePayable(booking, finder);

      // The owner is told the total to collect, but not the breakdown.
      //
      // They legitimately need the figure — it is what the QR charges — but
      // the arrears line says "this person owes money elsewhere on ParkStop",
      // which is the rider's business and nobody else's. The finder sees their
      // own breakdown in full.
      res.json({
        success: true,
        data: isFinder
          ? {
              booking_id: booking.id,
              base_price: basePrice,
              arrears,
              total_amount: total
            }
          : {
              booking_id: booking.id,
              base_price: basePrice,
              includes_arrears: arrears > 0,
              total_amount: total
            }
      });

    } catch (error) {
      logger.error('Get checkout amount error:', error);
      res.status(500).json({ success: false, message: 'Failed to calculate amount' });
    }
  }

  /**
   * EXTEND BOOKING (Finder Only)
   */
  static async extendBooking(req, res) {
    try {
      if (!hasRole(req.user, 'FINDER')) {
        return res.status(403).json({
          success: false,
          message: 'Only finders can extend bookings'
        });
      }

      const bookingId = req.params.id;
      const { additionalHours, additionalMinutes } = req.body;

      // Accept either minutes (preferred, for 5/10/20/30-min top-ups) or whole
      // hours, and normalise to fractional hours so every extension shares one
      // path. Pricing and end_time math already handle fractional hours.
      let totalMinutes = Number(additionalMinutes);
      if (!Number.isFinite(totalMinutes) || totalMinutes <= 0) {
        totalMinutes = Number(additionalHours) * 60;
      }
      totalMinutes = Math.round(totalMinutes);

      if (!Number.isFinite(totalMinutes) || totalMinutes <= 0) {
        return res.status(400).json({
          success: false,
          message: 'A valid extension duration is required'
        });
      }
      if (totalMinutes > 1440) {
        return res.status(400).json({
          success: false,
          message: 'You can extend by at most 24 hours at a time'
        });
      }

      const extendedBooking = await Booking.extend(bookingId, req.user.id, totalMinutes / 60);

      res.json({
        success: true,
        message: 'Booking extended successfully',
        data: extendedBooking
      });

    } catch (error) {
      logger.error('Extend booking error:', error);

      res.status(400).json({
        success: false,
        message: error.message || 'Error extending booking'
      });
    }
  }

  /**
 * CANCEL BOOKING (Finder Only)
 */
  static async cancelBooking(req, res) {
    try {

      if (!hasRole(req.user, 'FINDER')) {
        return res.status(403).json({
          success: false,
          message: 'Only finders can cancel bookings'
        });
      }

      const bookingId = req.params.id;
      const booking = await Booking.findById(bookingId);

      await Booking.cancel(bookingId, req.user.id);

      let refund = null;

      // Notify Spotter
      if (booking) {
        const spot = await ParkingSpot.findById(booking.spot_id);

        try {
          if (spot) {
            emitToUser(spot.spotter_id, 'booking:cancelled', { bookingId });

            // Push Notification
            await NotificationService.sendPushNotification(spot.spotter_id, {
              title: 'Booking Cancelled ❌',
              body: `Booking #${bookingId} has been cancelled by the driver.`,
              data: { bookingId: parseInt(bookingId), type: 'booking_cancelled' }
            });
          }
        } catch (err) {
          logger.error('Notification error in cancelBooking:', err);
        }

        // Refund according to the ladder, not in full. Cancelling still costs
        // the owner a bay they held and could not sell, so they keep a share —
        // 30% if there was more than half an hour's notice, 50% if not. The
        // advance fee is never returned.
        if (Number(booking.amount_paid) > 0) {
          try {
            refund = await BookingRefundService.refundBooking(booking, spot, {
              reason: 'finder_cancelled'
            });
          } catch (refundErr) {
            // The booking IS cancelled and the bay IS released — that already
            // committed. Failing the response here would tell the finder the
            // cancellation didn't work and invite them to try again.
            logger.error(`Refund failed for cancelled booking ${bookingId}:`, refundErr);
          }
        }
      }

      res.json({
        success: true,
        message: cancelMessage(refund),
        data: refund
          ? {
              refund_amount: refund.refundAmount,
              refund_status: refund.status,
              withheld_amount: refund.withheldAmount,
              tier: refund.tier
            }
          : undefined
      });

    } catch (error) {
      logger.error('Cancel booking error:', error);

      res.status(400).json({
        success: false,
        message: error.message
      });
    }
  }

  /**
   * GET FINDER BOOKINGS
   */
  static async getUserBookings(req, res) {
    try {
      if (!hasRole(req.user, 'FINDER')) {
        return res.status(403).json({
          success: false,
          message: 'Only finders can view their bookings'
        });
      }

      const bookings = await Booking.findByUser(req.user.id);

      res.json({
        success: true,
        data: bookings
      });

    } catch (error) {
      logger.error('Get user bookings error:', error);

      res.status(500).json({
        success: false,
        message: 'Error fetching bookings'
      });
    }
  }

  /**
   * GET SPOTTER BOOKINGS
   */
  static async getSpotterBookings(req, res) {
    try {
      if (!hasRole(req.user, 'SPOTTER')) {
        return res.status(403).json({
          success: false,
          message: 'Only spotters can access this'
        });
      }

      const bookings = await Booking.findBySpotter(req.user.id);

      res.json({
        success: true,
        data: bookings
      });

    } catch (error) {
      logger.error('Get spotter bookings error:', error);

      res.status(500).json({
        success: false,
        message: 'Error fetching bookings'
      });
    }
  }

  /**
   * CALCULATE UPFRONT DYNAMIC PRICE
   */
  static async calculateUpfrontPrice(req, res) {
    try {
      const { spot_id, start_time, end_time } = req.body;

      if (!spot_id || !start_time || !end_time) {
        return res.status(400).json({ success: false, message: 'Missing required fields' });
      }

      const spot = await ParkingSpot.findById(spot_id);
      if (!spot) {
        return res.status(404).json({ success: false, message: 'Spot not found' });
      }

      const start = new Date(start_time);
      const end = new Date(end_time);
      if (end <= start) {
        return res.status(400).json({ success: false, message: 'Invalid duration' });
      }

      const diffMs = end - start;
      const hours = Math.max(1, Math.ceil(diffMs / (1000 * 60)) / 60);

      const PricingService = require('../services/PricingService');
      const pricing = await PricingService.calculatePrice({
        basePrice: Number(spot.price_per_hour),
        locationType: spot.location_type || 'urban',
        spotId: spot.id
      });

      const total_price = Number((hours * pricing.finalPrice).toFixed(2));

      res.json({
        success: true,
        data: {
          hours,
          pricing,
          total_price
        }
      });

    } catch (error) {
      logger.error('Error calculating upfront price:', error);
      res.status(500).json({ success: false, message: 'Error calculating price' });
    }
  }

  /**
   * CLAIM NO-SHOW REFUND (Finder Only)
   *
   * A finder who never arrived is owed half their spot fee, but deliberately
   * has to ask — the sweep only marks it claimable. This is where it is
   * actually paid, and it is the only caller that passes force, because every
   * other path must respect the "requires a claim" flag.
   */
  static async claimRefund(req, res) {
    try {
      if (!hasRole(req.user, 'FINDER')) {
        return res.status(403).json({
          success: false,
          message: 'Only finders can claim a refund'
        });
      }

      const bookingId = req.params.id;
      const booking = await Booking.findById(bookingId);

      if (!booking) {
        return res.status(404).json({ success: false, message: 'Booking not found' });
      }

      if (booking.user_id !== req.user.id) {
        return res.status(403).json({ success: false, message: 'Not your booking' });
      }

      if (booking.refund_status === 'processed') {
        // Not an error — someone tapping twice should see the outcome, not a
        // failure that makes them think it did not work.
        return res.json({
          success: true,
          message: 'This refund has already been paid.',
          data: { refund_amount: Number(booking.refund_amount) || 0, refund_status: 'processed' }
        });
      }

      if (booking.refund_status === 'needs_review') {
        return res.json({
          success: true,
          message: 'Your refund is being checked by our team. We will be in touch.',
          data: { refund_amount: Number(booking.refund_amount) || 0, refund_status: 'needs_review' }
        });
      }

      if (booking.refund_status === 'processing') {
        return res.json({
          success: true,
          message: 'Your refund is already being processed.',
          data: { refund_amount: Number(booking.refund_amount) || 0, refund_status: 'processing' }
        });
      }

      // 'failed' is retried here too, not just by the sweep. retryRefund pays
      // the amount already on the booking and checks with Razorpay first, so
      // a refund that secretly went through is recorded, not paid again.
      if (booking.refund_status !== 'claimable' && booking.refund_status !== 'failed') {
        return res.status(400).json({
          success: false,
          message: 'There is no refund to claim on this booking'
        });
      }

      const spot = await ParkingSpot.findById(booking.spot_id);
      const refund = booking.refund_status === 'failed'
        ? await BookingRefundService.retryRefund(booking, spot, { notifyDriver: false })
        : await BookingRefundService.refundBooking(booking, spot, {
            reason: 'no_show',
            force: true
          });

      if (refund.status === 'failed') {
        return res.status(502).json({
          success: false,
          message: 'We could not reach the payment provider. We will keep trying automatically and let you know when it goes through.'
        });
      }

      if (refund.status === 'needs_review') {
        return res.json({
          success: true,
          message: 'Your refund needs a manual check. Our team has been told and will process it.',
          data: { refund_amount: refund.refundAmount, refund_status: 'needs_review' }
        });
      }

      if (refund.status === 'already_handled') {
        return res.json({
          success: true,
          message: 'Your refund is already being processed.',
          data: { refund_amount: refund.refundAmount, refund_status: 'processing' }
        });
      }

      return res.json({
        success: true,
        message: `₹${refund.refundAmount} is on its way back to your original payment method.`,
        data: {
          refund_amount: refund.refundAmount,
          refund_status: refund.status,
          withheld_amount: refund.withheldAmount
        }
      });

    } catch (error) {
      logger.error('Claim refund error:', error);
      return res.status(500).json({ success: false, message: 'Failed to claim refund' });
    }
  }

}

module.exports = BookingController;