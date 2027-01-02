const prisma = require('../config/prisma');
const logger = require('../utils/logger');
const PricingService = require('../services/PricingService');
const ParkingSpot = require('./ParkingSpot');
const BookingRefundPolicy = require('../services/BookingRefundPolicy');
const { isVisibleToDrivers } = require('../constants/spotVerification');

// The entry and exit codes belong to the driver: they hand them over at the
// gate to prove they are there. An owner who could read them could check a
// driver in or out without them. Every response an owner sees goes through
// this.
const OWNER_HIDDEN_FIELDS = ['otp_code', 'checkout_otp'];

class Booking {

  static forOwner(booking) {
    if (!booking || typeof booking !== 'object') return booking;
    const copy = { ...booking };
    for (const f of OWNER_HIDDEN_FIELDS) delete copy[f];
    return copy;
  }

  static async create({ user_id, spot_id, start_time, end_time, vehicle_type = 'car', vehicle_subtype = null, slot_name = null }) {
    // ParkStop is online-only: the driver pays in the app (Razorpay) when the
    // session ends. There is no cash option.
    const payment_mode = 'online';
    return prisma.$transaction(async (tx) => {
      // One parking at a time, and the last one must be paid for first.
      // Payment happens after the owner confirms checkout, so without this a
      // driver could leave without paying and simply book again.
      const open = await tx.bookings.findFirst({
        where: {
          user_id: parseInt(user_id),
          OR: [
            { status: { in: ['reserved', 'active', 'checkout_pending'] } },
            { status: 'completed', payment_mode: 'online', payment_status: { not: 'paid' } },
          ],
        },
        select: { id: true, status: true },
      });
      if (open) {
        throw new Error(open.status === 'completed'
          ? 'Please pay for your last parking before booking again.'
          : 'You already have a parking in progress. Finish it before booking again.');
      }

      // 1. Get spot with lock
      await tx.$executeRaw`
        SELECT id FROM "parking_spots"
        WHERE id = ${parseInt(spot_id)}
        FOR UPDATE
      `;

      const spot = await tx.parking_spots.findUnique({
        where: { id: parseInt(spot_id) }
      });

      if (!spot || !spot.is_active) throw new Error('Parking spot not found');

      // Only spots of verified owners can be booked (search already hides the
      // rest; this stops direct bookings by spot id).
      const owner = await tx.users.findUnique({
        where: { id: spot.spotter_id },
        select: { verification_status: true }
      });
      if (owner?.verification_status !== 'approved') {
        throw new Error('This parking spot is not available for booking yet.');
      }

      // And the SPOT's own address has to be verified, not just the person.
      // The finder hides an unverified spot; this is what stops a booking made
      // by spot id — a deep link, a saved spot, a stale list on a phone that
      // has not refreshed. Read off the row we hold the lock on, so it cannot
      // change between the check and the insert.
      if (!isVisibleToDrivers(spot.spot_verification_status)) {
        throw new Error('This parking spot is not available for booking yet.');
      }

      // Count what is actually holding a bay, rather than trusting the counter.
      //
      // available_slots is maintained by the booking lifecycle, so it is only
      // as correct as the last code path that touched it — and cash and
      // arrears checkouts used to close a booking without giving the slot
      // back. A drifted counter is not cosmetic here: too low and a spot
      // refuses bookings it could honour, too high and it takes bookings it
      // cannot. This runs inside the FOR UPDATE above, so the count cannot
      // change under a concurrent booking for the same spot.
      const takenNow = await tx.bookings.count({
        where: {
          spot_id: parseInt(spot_id),
          status: { in: ['reserved', 'active', 'checkout_pending'] },
        },
      });
      const freeNow = Math.max(0, (spot.total_slots || 0) - takenNow);

      // Self-heal: we hold the row lock and know the truth, so correct the
      // stored counter in passing. Drift accumulated before the leaks were
      // fixed is otherwise permanent, and every spot repaired here is one the
      // owner stops losing capacity on.
      if (spot.available_slots !== freeNow) {
        logger.warn(
          `Spot ${spot_id} slot counter drifted: stored ${spot.available_slots}, actual ${freeNow} — correcting`
        );
      }

      // Check specific vehicle slots
      if (vehicle_type === 'car') {
        if (spot.car_slots !== null && spot.car_slots <= 0 && freeNow <= 0) {
          logger.error(`Booking failed: No car slots available for spot ${spot_id}`);
          throw new Error('No car slots available');
        }
      } else if (vehicle_type === 'bike') {
        if (spot.bike_slots !== null && spot.bike_slots <= 0 && freeNow <= 0) {
          logger.error(`Booking failed: No bike slots available for spot ${spot_id}`);
          throw new Error('No bike slots available');
        }
      }

      if (freeNow <= 0) {
        logger.error(`Booking failed: No total slots available for spot ${spot_id}`);
        throw new Error('No total slots available');
      }

      const start = new Date(start_time);
      const end = new Date(end_time);
      if (end <= start) throw new Error('Invalid booking duration');

      // How far ahead a booking may be made depends on how it is paid for.
      // Online is prepaid, so the finder has real money committed and can book
      // days out. Cash is settled in person against nothing but a promise, so
      // it is capped at an hour — otherwise a cash booking for next week would
      // hold a bay all week for free.
      const lead = BookingRefundPolicy.validateLeadTime(start, new Date(), payment_mode);
      if (!lead.ok) throw new Error(lead.reason);

      const diffMs = end - start;
      const hours = Math.max(1, Math.ceil(diffMs / (1000 * 60)) / 60);

      // Calculate Pricing & Commission
      let pricing;
      try {
        pricing = await PricingService.calculatePrice({
          basePrice: Number(spot.price_per_hour),
          locationType: spot.location_type || 'urban',
          spotId: spot.id
        });
      } catch (err) {
        logger.error('Pricing calculation failed, using fallback', err);
        pricing = { finalPrice: Number(spot.price_per_hour) };
      }

      const total_price = Number((hours * pricing.finalPrice).toFixed(2));

      // Booking well ahead takes a bay out of circulation while it sits empty.
      // The flat fee compensates the owner for that, which is what makes them
      // willing to accept advance bookings at all. Cash never reaches the
      // threshold because it cannot be booked more than an hour out.
      const advance_fee = BookingRefundPolicy.advanceFeeFor(start, new Date(), payment_mode);

      // Provisional, and normally replaced by complete() once the real time is
      // known -- but not always: if the booking is paid before it ends (the
      // owner's QR screen), _finalizeClaimedBooking pays the owner whatever
      // spotter_earning says at that moment. So it is worked out by the same
      // function the final split uses, advance fee included, rather than by
      // commissioning the parking alone and leaving the owner's share of the
      // fee out of it.
      const commission = BookingRefundPolicy.completionSplitFor({
        spotFee: total_price,
        advanceFee: advance_fee,
        locationType: spot.location_type || 'urban'
      });

      // Online bookings are paid in full at booking time; cash is collected at
      // the spot, so nothing is banked yet. amount_paid is the floor used at
      // checkout — see finalChargeFor.
      const amount_paid = 0;

      const otp_code = Math.floor(100000 + Math.random() * 900000).toString();
      const checkout_otp = Math.floor(100000 + Math.random() * 900000).toString();
      // The hold runs from when the rider is due to arrive, not from when they
      // tapped Book. Today those are the same thing (the app always sends
      // start_time = now), so this changes nothing in practice — but it means a
      // scheduled booking would get a sane window instead of being expired
      // before its own start time.
      const HOLD_MS = 30 * 60 * 1000;
      const holdFrom = Math.max(Date.now(), start.getTime());
      const otp_expires_at = new Date(holdFrom + HOLD_MS);

      logger.info(`Creating booking record: user=${user_id}, spot=${spot_id}, price=${total_price}`);

      const booking = await tx.bookings.create({
        data: {
          user_id: parseInt(user_id),
          spot_id: parseInt(spot_id),
          vehicle_type,
          vehicle_subtype,
          slot_name,
          start_time: start,
          end_time: end,
          status: 'reserved',
          total_price,
          hours,
          otp_code,
          checkout_otp,
          otp_expires_at,
          platform_fee: commission.platformFee,
          spotter_earning: commission.spotterEarning,
          payment_mode,
          payment_status: 'pending',
          advance_fee,
          amount_paid
        }
      });

      // 2. Decrease slots — by SETTING the counted truth minus this booking,
      //    not by decrementing whatever was there.
      //
      //    Decrementing preserves any existing drift forever; writing the
      //    counted value repairs it. This is the self-heal: every booking made
      //    against a drifted spot leaves that spot correct afterwards, so the
      //    damage from the old checkout leaks drains away as spots get used
      //    rather than needing a migration.
      const remaining = Math.max(0, freeNow - 1);
      const updateData = {
        available_slots: remaining,
        is_available: remaining > 0
      };
      
      if (vehicle_type === 'car' && spot.car_slots > 0) updateData.car_slots = { decrement: 1 };
      else if (vehicle_type === 'bike' && spot.bike_slots > 0) updateData.bike_slots = { decrement: 1 };

      await tx.parking_spots.update({
        where: { id: parseInt(spot_id) },
        data: updateData
      });

      logger.info(`Booking created successfully: ${booking.id}`);
      return booking;
    });
  }

  static async verifyOTP(bookingId, otp) {
    return prisma.$transaction(async (tx) => {
      const booking = await tx.bookings.findUnique({
        where: { id: parseInt(bookingId) }
      });

      if (!booking) throw new Error('Booking not found');
      if (booking.status !== 'reserved') throw new Error('Booking is not reserved');

      const attempts = booking.otp_attempts || 0;
      if (attempts >= 3) {
        throw new Error('Too many failed OTP attempts. Booking locked.');
      }

      if (new Date() > new Date(booking.otp_expires_at)) throw new Error('OTP expired');

      const crypto = require('crypto');
      const hashA = crypto.createHash('sha256').update(booking.otp_code || '').digest();
      const hashB = crypto.createHash('sha256').update(otp || '').digest();
      const isValid = crypto.timingSafeEqual(hashA, hashB);

      if (!isValid) {
        await tx.bookings.update({
          where: { id: parseInt(bookingId) },
          data: { otp_attempts: attempts + 1 }
        });
        throw new Error('Invalid OTP');
      }

      // The parking (and the bill) starts when the owner checks the car in, not
      // when it was booked. Move start_time to now and keep the booked length,
      // so end_time and the final charge (computed from start_time in
      // complete()) both count from check-in.
      const checkedInAt = new Date();
      const bookedMs = booking.end_time
        ? Math.max(0, new Date(booking.end_time).getTime() - new Date(booking.start_time).getTime())
        : 0;
      return tx.bookings.update({
        where: { id: parseInt(bookingId) },
        data: {
          status: 'active',
          otp_attempts: 0,
          start_time: checkedInAt,
          end_time: bookedMs ? new Date(checkedInAt.getTime() + bookedMs) : booking.end_time,
          updated_at: checkedInAt
        }
      });
    });
  }

  static async verifyCheckoutOTP(bookingId, otp) {
    await prisma.$transaction(async (tx) => {
      const booking = await tx.bookings.findUnique({
        where: { id: parseInt(bookingId) }
      });

      if (!booking) throw new Error('Booking not found');
      if (booking.status !== 'active') throw new Error('Booking is not active');

      const attempts = booking.otp_attempts || 0;
      if (attempts >= 3) {
        throw new Error('Too many failed OTP attempts. Booking locked.');
      }

      const crypto = require('crypto');
      const hashA = crypto.createHash('sha256').update(booking.checkout_otp || '').digest();
      const hashB = crypto.createHash('sha256').update(otp || '').digest();
      const isValid = crypto.timingSafeEqual(hashA, hashB);

      if (!isValid) {
        await tx.bookings.update({
          where: { id: parseInt(bookingId) },
          data: { otp_attempts: attempts + 1 }
        });
        throw new Error('Invalid Checkout OTP');
      }

      await tx.bookings.update({
        where: { id: parseInt(bookingId) },
        data: { otp_attempts: 0 }
      });
    });

    return this.complete(bookingId);
  }

  /**
   * Price a stay that ends at `endTime`, in one place.
   *
   * complete() bills from it, and requestCheckout writes it onto the booking
   * the moment the finder asks to leave — so the figure the driver is shown,
   * the figure they are charged, and the figure the owner is settled on are
   * the same number, derived once. They used to be derived twice, which is
   * how a screen and a payment route can quietly disagree.
   *
   * An overstay inside the billing grace is priced as if the car left on
   * time; see billableEndFor.
   */
  static async priceForStay(booking, endTime) {
    const spot = booking.parking_spots;
    const billableEnd = booking.end_time
      ? BookingRefundPolicy.billableEndFor(endTime, booking.end_time)
      : new Date(endTime);

    let diffMs = billableEnd - new Date(booking.start_time);
    if (diffMs < 0) diffMs = 60 * 1000;
    const hours = Math.max(1, Math.ceil(diffMs / (1000 * 60)) / 60);

    const pricing = await PricingService.calculatePrice({
      basePrice: Number(spot.price_per_hour),
      locationType: spot.location_type || 'urban',
      spotId: booking.spot_id
    });

    return { hours, actualCharge: Number((hours * pricing.finalPrice).toFixed(2)), billableEnd };
  }

  static async complete(bookingId, checkoutOtp = null) {
    return prisma.$transaction(async (tx) => {
      // Lock the row: the owner's confirmation and the automatic sweep can
      // both try to close the same booking. The second one must see
      // 'completed' and stop, not hand the slot back a second time.
      await tx.$executeRaw`SELECT id FROM bookings WHERE id = ${parseInt(bookingId)} FOR UPDATE`;

      const booking = await tx.bookings.findUnique({
        where: { id: parseInt(bookingId) },
        include: {
          parking_spots: {
            include: { users: true }
          }
        }
      });

      if (!booking) throw new Error('Booking not found');
      if (booking.status !== 'active' && booking.status !== 'checkout_pending') throw new Error('Booking not active');

      if (checkoutOtp) {
        const crypto = require('crypto');
        const hashA = crypto.createHash('sha256').update(booking.checkout_otp || '').digest();
        const hashB = crypto.createHash('sha256').update(checkoutOtp || '').digest();
        if (!crypto.timingSafeEqual(hashA, hashB)) {
          throw new Error('Invalid Check-Out OTP');
        }
      }

      // Bill to the finder's end-of-session time (recorded when they tapped End
      // Session and checkout was requested) rather than the owner's confirmation
      // time — a slow owner must never inflate the finder's charge.
      const endTime = booking.actual_end_time ? new Date(booking.actual_end_time) : new Date();
      const { hours, actualCharge } = await Booking.priceForStay(booking, endTime);

      // A prepaid booking is a floor, never a ceiling. This line used to write
      // the elapsed-time price straight over total_price, which for a finder
      // who paid for 2pm–6pm and left at 4 would have quietly reduced the
      // charge below what they had already been billed — the owner losing the
      // window they sold. Overstaying still bills the difference.
      const { total: finalPrice, outstanding } = BookingRefundPolicy.finalChargeFor({
        amountPaid: Number(booking.amount_paid) || 0,
        actualCharge,
        advanceFee: Number(booking.advance_fee) || 0
      });

      // One definition of the split, shared with BookingSettlementService.
      // finalPrice is parking alone; the advance fee splits by its own ratio.
      const commission = BookingRefundPolicy.completionSplitFor({
        spotFee: finalPrice,
        advanceFee: Number(booking.advance_fee) || 0,
        locationType: booking.parking_spots.location_type || 'urban'
      });

      const updated = await tx.bookings.update({
        where: { id: parseInt(bookingId) },
        data: {
          status: 'completed',
          actual_end_time: endTime,
          total_price: finalPrice,
          hours: hours,
          platform_fee: commission.platformFee,
          spotter_earning: commission.spotterEarning,
          // Fully prepaid and within the booked window: nothing left to collect,
          // so the settlement path can pay the owner out immediately instead of
          // waiting on a checkout payment that will never come.
          //
          // Overstaying is the opposite case and must NOT stay 'paid'. Both
          // payment routes refuse a booking that is already paid, so the driver
          // was told to pay the extra time and then physically could not — while
          // the owner was credited on the higher figure, out of money that was
          // never collected. 'pending' reopens payment for the difference, and
          // holds the owner credit until it actually arrives.
          payment_status: outstanding > 0
            ? 'pending'
            : (Number(booking.amount_paid) > 0 ? 'paid' : booking.payment_status),
          updated_at: new Date()
        }
      });

      // Increase slots
      const updateData = {
        available_slots: { 
          set: Math.min(booking.parking_spots.available_slots + 1, booking.parking_spots.total_slots) 
        },
        is_available: true,
        updated_at: new Date()
      };

      if (booking.vehicle_type === 'car') {
        updateData.car_slots = { increment: 1 };
      } else if (booking.vehicle_type === 'bike') {
        updateData.bike_slots = { increment: 1 };
      }

      await tx.parking_spots.update({
        where: { id: booking.spot_id },
        data: updateData
      });

      // Payment is collected afterwards in the app (Razorpay), once the owner
      // has confirmed checkout. Nothing is charged here.

      return updated;
    });
  }

  static async expire(bookingId) {
    return prisma.$transaction(async (tx) => {
      const booking = await tx.bookings.findUnique({
        where: { id: parseInt(bookingId) },
        include: { parking_spots: true }
      });

      if (!booking) throw new Error('Booking not found');
      if (booking.status !== 'reserved') throw new Error('Only reserved bookings can be expired');

      await tx.bookings.update({
        where: { id: parseInt(bookingId) },
        data: {
          status: 'expired',
          updated_at: new Date()
        }
      });

      const updateData = {
        available_slots: { increment: 1 },
        is_available: true
      };

      if (booking.vehicle_type === 'car') updateData.car_slots = { increment: 1 };
      else if (booking.vehicle_type === 'bike') updateData.bike_slots = { increment: 1 };

      await tx.parking_spots.update({
        where: { id: booking.spot_id },
        data: updateData
      });
    });
  }

  static async extend(bookingId, userId, additionalHours) {
    return prisma.$transaction(async (tx) => {
      const booking = await tx.bookings.findFirst({
        where: {
          id: parseInt(bookingId),
          user_id: parseInt(userId)
        },
        include: {
          parking_spots: true
        }
      });

      if (!booking) throw new Error('Booking not found or unauthorized');
      if (booking.status !== 'active') throw new Error('Only active bookings can be extended');

      const hoursToAdd = Number(additionalHours);
      const newHours = Number(booking.hours) + hoursToAdd;
      
      const pricing = await PricingService.calculatePrice({
        basePrice: Number(booking.parking_spots.price_per_hour),
        locationType: booking.parking_spots.location_type || 'urban',
        spotId: booking.spot_id
      });
      
      const additionalPrice = Number((hoursToAdd * pricing.finalPrice).toFixed(2));
      const newTotalPrice = Number(booking.total_price) + additionalPrice;
      const newEndTime = new Date(new Date(booking.end_time).getTime() + (hoursToAdd * 60 * 60 * 1000));

      return tx.bookings.update({
        where: { id: parseInt(bookingId) },
        data: {
          hours: newHours,
          total_price: newTotalPrice,
          end_time: newEndTime,
          updated_at: new Date()
        }
      });
    });
  }

  static async cancel(bookingId, userId) {
    return prisma.$transaction(async (tx) => {
      const booking = await tx.bookings.findFirst({
        where: {
          id: parseInt(bookingId),
          user_id: parseInt(userId)
        },
        include: { parking_spots: true }
      });

      if (!booking) throw new Error('Booking not found');
      if (booking.status !== 'reserved') throw new Error('You can only cancel before the owner checks you in.');

      // Claim with a status guard: if the owner checked the driver in a
      // moment ago, this changes nothing instead of cancelling a live session.
      const claimed = await tx.bookings.updateMany({
        where: { id: parseInt(bookingId), status: 'reserved' },
        data: {
          status: 'cancelled',
          cancellation_reason: 'finder_cancelled',
          updated_at: new Date()
        }
      });
      if (claimed.count === 0) throw new Error('You can only cancel before the owner checks you in.');

      const updateData = {
        available_slots: { increment: 1 },
        is_available: true
      };

      if (booking.vehicle_type === 'car') updateData.car_slots = { increment: 1 };
      else if (booking.vehicle_type === 'bike') updateData.bike_slots = { increment: 1 };

      await tx.parking_spots.update({
        where: { id: booking.spot_id },
        data: updateData
      });
    });
  }

  static async findById(id) {
    return prisma.bookings.findUnique({
      where: { id: parseInt(id) },
      include: {
        parking_spots: true,
        users: {
          select: {
            full_name: true,
            email: true
          }
        }
      }
    });
  }

  static async findByUser(userId) {
    return prisma.bookings.findMany({
      where: { user_id: parseInt(userId) },
      include: {
        parking_spots: true
      },
      orderBy: {
        created_at: 'desc'
      }
    });
  }

  static async findBySpotter(spotterId) {
    const rows = await prisma.bookings.findMany({
      where: {
        parking_spots: {
          spotter_id: parseInt(spotterId)
        }
      },
      include: {
        parking_spots: true,
        users: {
          select: {
            full_name: true
          }
        }
      },
      orderBy: {
        created_at: 'desc'
      }
    });
    return rows.map((b) => Booking.forOwner(b));
  }
}

module.exports = Booking;