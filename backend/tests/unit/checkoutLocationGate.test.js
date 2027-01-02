/**
 * A session can only be ended from the spot.
 *
 * The finder screen already refuses to send a checkout from more than 250 m
 * away, but that check runs on the driver's own phone: the server never saw it
 * and anything calling the API directly walked past it. A driver could end
 * their session from home, say nothing, and let the 15-minute sweep close it
 * for them -- meter stopped, bill frozen at the tap, the bay still occupied
 * and the spot back on the map as free.
 *
 * The one that matters most here is the last group: a refused attempt must
 * leave no actual_end_time behind. If it did, a driver too far away would
 * still have frozen their price and could go on parking against it, which is
 * most of what the loophole was worth.
 *
 * This is not proof of presence. Coordinates come from the driver's phone.
 * It shuts the easy door; the owner's "Car is still here" and the checkout
 * PIN stand behind it.
 */
jest.mock('../../src/models/Booking', () => ({ findById: jest.fn(), priceForStay: jest.fn() }));
jest.mock('../../src/models/ParkingSpot', () => ({ findById: jest.fn() }));
jest.mock('../../src/config/prisma', () => ({
  bookings: { update: jest.fn() },
  users: { findUnique: jest.fn() },
}));
jest.mock('../../src/config/socket', () => ({ emitToUser: jest.fn() }));
jest.mock('../../src/services/notificationService', () => ({ sendPushNotification: jest.fn(() => Promise.resolve()) }));
jest.mock('../../src/utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../../src/services/paymentService', () => ({ computePayable: jest.fn(() => ({ base: 0, arrears: 0, total: 0 })) }));
jest.mock('../../src/services/payments/PayoutService', () => ({ processBookingPayout: jest.fn() }));
jest.mock('../../src/services/payments/BookingSettlementService', () => ({ settleCompletedBooking: jest.fn() }));
jest.mock('../../src/services/BookingRefundService', () => ({}));

const Booking = require('../../src/models/Booking');
const ParkingSpot = require('../../src/models/ParkingSpot');
const prisma = require('../../src/config/prisma');
const PaymentService = require('../../src/services/paymentService');
const BookingController = require('../../src/controllers/bookingController');

const DRIVER = { id: 5, role: 'FINDER', is_finder_registered: true };

// A real driveway in Jayanagar, and points measured out from it.
const SPOT = { id: 22, spotter_id: 7, title: 'Jayanagar driveway', latitude: 12.9250, longitude: 77.5938 };
const AT_THE_SPOT = { lat: 12.9250, lng: 77.5938 };
const ACROSS_THE_ROAD = { lat: 12.9256, lng: 77.5938 };   // ~66 m
const AT_HOME = { lat: 12.9716, lng: 77.5946 };           // ~5 km

const res = () => {
  const r = {};
  r.status = jest.fn(() => r);
  r.json = jest.fn(() => r);
  return r;
};

const live = (over = {}) => ({
  id: 100, user_id: DRIVER.id, spot_id: 22, status: 'active',
  actual_end_time: null, amount_paid: 400, advance_fee: 50, total_price: 400,
  ...over,
});

const call = (body, booking = live()) => {
  Booking.findById.mockResolvedValue(booking);
  const r = res();
  return BookingController.requestCheckout({ user: DRIVER, params: { id: '100' }, body }, r).then(() => r);
};

const codeOf = (r) => r.json.mock.calls[0][0].code;

beforeEach(() => {
  jest.clearAllMocks();
  ParkingSpot.findById.mockResolvedValue(SPOT);
  Booking.priceForStay.mockResolvedValue({ hours: 1, actualCharge: 400, billableEnd: new Date() });
  prisma.users.findUnique.mockResolvedValue({ id: 5, balance: 0 });
  prisma.bookings.update.mockImplementation(async ({ data }) => live({ ...data, status: 'active' }));
});

describe('ending from the spot', () => {
  test('standing at the vehicle goes through', async () => {
    const r = await call(AT_THE_SPOT);
    expect(r.status).not.toHaveBeenCalledWith(403);
  });

  test('across the road goes through', async () => {
    // A phone's fix drifts and driveways sit behind buildings. Refusing an
    // honest driver at the gate is worse than allowing one over the road.
    const r = await call(ACROSS_THE_ROAD);
    expect(r.status).not.toHaveBeenCalledWith(403);
  });
});

describe('ending from somewhere else', () => {
  test('from home is refused', async () => {
    const r = await call(AT_HOME);
    expect(r.status).toHaveBeenCalledWith(403);
    expect(codeOf(r)).toBe('TOO_FAR_FROM_SPOT');
  });

  test('says how far away they are', async () => {
    const r = await call(AT_HOME);
    expect(r.json.mock.calls[0][0].distance_m).toBeGreaterThan(4000);
  });

  test('with no coordinates at all is refused', async () => {
    // Otherwise the check is optional: anyone wanting past it just omits them.
    const r = await call({});
    expect(r.status).toHaveBeenCalledWith(403);
    expect(codeOf(r)).toBe('LOCATION_REQUIRED');
  });

  test('with junk coordinates is refused', async () => {
    const r = await call({ lat: 'here', lng: null });
    expect(r.status).toHaveBeenCalledWith(403);
    expect(codeOf(r)).toBe('LOCATION_REQUIRED');
  });
});

describe('a refused attempt leaves nothing behind', () => {
  test('the meter is not stopped', async () => {
    // The loophole was worth most of its value here: a frozen price the driver
    // could keep parking against.
    await call(AT_HOME);
    expect(prisma.bookings.update).not.toHaveBeenCalled();
  });

  test('nor when the coordinates are missing', async () => {
    await call({});
    expect(prisma.bookings.update).not.toHaveBeenCalled();
  });
});

describe('money is not collected here', () => {
  // Parking is paid at the end, to the owner, against the QR they raise when
  // the car is actually leaving. For a while it was collected at booking and
  // both check-in and checkout refused to move without it. Drivers here will
  // not pay for parking they have not had, so that came back out.
  //
  // These pin it, because the gates were easy to add and would be easy to add
  // again by accident -- and either one silently strands a driver mid-session.
  test('ending a session is allowed while the whole stay is still owed', async () => {
    PaymentService.computePayable.mockReturnValue({ base: 400, arrears: 0, total: 400 });
    const r = await call(AT_THE_SPOT);

    expect(r.status).not.toHaveBeenCalledWith(402);
    expect(prisma.bookings.update).toHaveBeenCalled();
  });

  test('and while old dues are carried over too', async () => {
    PaymentService.computePayable.mockReturnValue({ base: 400, arrears: 300, total: 700 });
    const r = await call(AT_THE_SPOT);

    expect(r.status).not.toHaveBeenCalledWith(402);
  });
});

describe('where the check does not apply', () => {
  test('a nudge to a silent owner is not refused', async () => {
    // Already checkout_pending: the app is re-notifying an owner who has not
    // answered. The driver waiting by their car should not be blocked because
    // their fix drifted.
    const r = await call({}, live({ status: 'checkout_pending', actual_end_time: new Date() }));
    expect(r.status).not.toHaveBeenCalledWith(403);
  });

  test('a spot with no pin cannot be measured against', async () => {
    ParkingSpot.findById.mockResolvedValue({ ...SPOT, latitude: null, longitude: null });
    const r = await call({});
    expect(r.status).not.toHaveBeenCalledWith(403);
  });
});
