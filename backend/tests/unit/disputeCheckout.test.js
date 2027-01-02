/**
 * The owner's answer when the car has not actually left.
 *
 * Confirming was the only answer an owner had. "Not yet" merely hid the banner
 * and the 15-minute sweep confirmed for them anyway, so a driver could tap
 * "End session" from anywhere, wait out a sleeping owner, and keep the bay
 * with the meter stopped and the bill frozen at the moment they tapped.
 *
 * What these pin down:
 *   - the session goes back on the clock
 *   - actual_end_time is CLEARED, so the early price is void and the next
 *     checkout bills the time actually used (the whole point)
 *   - the driver is told, by socket and by push, because they are walking away
 *   - only the spot's own owner can do it, and only from checkout_pending
 *   - it is capped, so an owner cannot run a driver's bill up at will
 */
jest.mock('../../src/models/Booking', () => ({ findById: jest.fn() }));
jest.mock('../../src/models/ParkingSpot', () => ({ findById: jest.fn() }));
jest.mock('../../src/config/prisma', () => ({ bookings: { update: jest.fn() } }));
jest.mock('../../src/config/socket', () => ({ emitToUser: jest.fn() }));
jest.mock('../../src/services/notificationService', () => ({ sendPushNotification: jest.fn(() => Promise.resolve()) }));
jest.mock('../../src/utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
// The controller pulls in the whole payment stack, which builds a live
// Razorpay client at require time. None of it is exercised here.
jest.mock('../../src/services/paymentService', () => ({ computePayable: jest.fn() }));
jest.mock('../../src/services/payments/PayoutService', () => ({ processBookingPayout: jest.fn() }));
jest.mock('../../src/services/payments/BookingSettlementService', () => ({ settleCompletedBooking: jest.fn() }));
jest.mock('../../src/services/BookingRefundService', () => ({}));

const Booking = require('../../src/models/Booking');
const ParkingSpot = require('../../src/models/ParkingSpot');
const prisma = require('../../src/config/prisma');
const { emitToUser } = require('../../src/config/socket');
const NotificationService = require('../../src/services/notificationService');
const BookingController = require('../../src/controllers/bookingController');

const OWNER = { id: 7, role: 'SPOTTER', is_spotter_registered: true };
const DRIVER_ID = 5;

const res = () => {
  const r = {};
  r.status = jest.fn(() => r);
  r.json = jest.fn(() => r);
  return r;
};

/** The booking as it sits while the owner decides. */
const pending = (over = {}) => ({
  id: 100,
  user_id: DRIVER_ID,
  spot_id: 22,
  status: 'checkout_pending',
  actual_end_time: new Date('2027-01-01T10:00:00Z'),
  checkout_disputes: 0,
  ...over,
});

const dataOf = () => prisma.bookings.update.mock.calls[0][0].data;

beforeEach(() => {
  jest.clearAllMocks();
  ParkingSpot.findById.mockResolvedValue({ id: 22, spotter_id: OWNER.id, title: 'Jayanagar driveway' });
  prisma.bookings.update.mockImplementation(async ({ data }) => ({
    ...pending(), status: data.status, actual_end_time: data.actual_end_time, checkout_disputes: 1,
  }));
});

describe('sending the driver back', () => {
  test('puts the session back on the clock', async () => {
    Booking.findById.mockResolvedValue(pending());
    const r = res();

    await BookingController.disputeCheckout({ user: OWNER, params: { id: '100' } }, r);

    expect(dataOf().status).toBe('active');
    expect(r.status).not.toHaveBeenCalledWith(400);
  });

  test('clears the price written when the driver asked to leave', async () => {
    // Leaving actual_end_time in place is the loophole itself: the bill stays
    // frozen at the early tap while the car keeps the bay.
    Booking.findById.mockResolvedValue(pending());

    await BookingController.disputeCheckout({ user: OWNER, params: { id: '100' } }, res());

    expect(dataOf().actual_end_time).toBeNull();
  });

  test('counts the refusal', async () => {
    Booking.findById.mockResolvedValue(pending());

    await BookingController.disputeCheckout({ user: OWNER, params: { id: '100' } }, res());

    expect(dataOf().checkout_disputes).toEqual({ increment: 1 });
  });

  test('tells the driver, by socket and by push', async () => {
    Booking.findById.mockResolvedValue(pending());

    await BookingController.disputeCheckout({ user: OWNER, params: { id: '100' } }, res());

    expect(emitToUser).toHaveBeenCalledWith(DRIVER_ID, 'booking:checkout_disputed', expect.objectContaining({ id: 100 }));
    expect(NotificationService.sendPushNotification).toHaveBeenCalledWith(DRIVER_ID, expect.objectContaining({
      data: expect.objectContaining({ type: 'checkout_disputed' }),
    }));
  });
});

describe('who may do it, and when', () => {
  test('not a driver', async () => {
    Booking.findById.mockResolvedValue(pending());
    const r = res();

    await BookingController.disputeCheckout({ user: { id: 5, role: 'FINDER', is_spotter_registered: false }, params: { id: '100' } }, r);

    expect(r.status).toHaveBeenCalledWith(403);
    expect(prisma.bookings.update).not.toHaveBeenCalled();
  });

  test('not another spot owner', async () => {
    Booking.findById.mockResolvedValue(pending());
    ParkingSpot.findById.mockResolvedValue({ id: 22, spotter_id: 999, title: 'Someone else' });
    const r = res();

    await BookingController.disputeCheckout({ user: OWNER, params: { id: '100' } }, r);

    expect(r.status).toHaveBeenCalledWith(403);
    expect(prisma.bookings.update).not.toHaveBeenCalled();
  });

  test('not on a session that is still running', async () => {
    // Nothing has been asked of the owner yet, so there is nothing to refuse.
    Booking.findById.mockResolvedValue(pending({ status: 'active', actual_end_time: null }));
    const r = res();

    await BookingController.disputeCheckout({ user: OWNER, params: { id: '100' } }, r);

    expect(r.status).toHaveBeenCalledWith(400);
    expect(prisma.bookings.update).not.toHaveBeenCalled();
  });

  test('not on a session already closed', async () => {
    Booking.findById.mockResolvedValue(pending({ status: 'completed' }));
    const r = res();

    await BookingController.disputeCheckout({ user: OWNER, params: { id: '100' } }, r);

    expect(r.status).toHaveBeenCalledWith(400);
  });
});

describe('the cap', () => {
  test('refuses once the owner has used it up', async () => {
    // Otherwise the owner holds the driver in a running session for as long as
    // they like, which is the same abuse pointing the other way.
    Booking.findById.mockResolvedValue(pending({ checkout_disputes: 2 }));
    const r = res();

    await BookingController.disputeCheckout({ user: OWNER, params: { id: '100' } }, r);

    expect(r.status).toHaveBeenCalledWith(400);
    expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'DISPUTE_LIMIT_REACHED' }));
    expect(prisma.bookings.update).not.toHaveBeenCalled();
  });

  test('still allows the last one', async () => {
    Booking.findById.mockResolvedValue(pending({ checkout_disputes: 1 }));
    const r = res();

    await BookingController.disputeCheckout({ user: OWNER, params: { id: '100' } }, r);

    expect(prisma.bookings.update).toHaveBeenCalled();
    expect(r.status).not.toHaveBeenCalledWith(400);
  });
});
