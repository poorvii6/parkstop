/**
 * A second payment on an already-paid booking must still be recorded.
 *
 * Prepayment makes this the normal case, not an edge one. The driver pays for
 * the booked window up front, so the booking is marked 'paid' before the car
 * arrives; if they then overstay past the grace, the extra time is a SECOND
 * payment against a booking whose payment_status already reads 'paid'.
 *
 * The atomic claim used to require payment_status: { not: 'paid' }, which
 * matched no rows in exactly that case. The payment was taken by Razorpay,
 * never written to the ledger, the driver was told it had not gone through,
 * and the owner was credited for none of the extra time.
 *
 * The existing settlement tests stub updateMany to return { count: 1 }
 * unconditionally, so they cannot see this: the where clause is never
 * evaluated against a row. These tests answer the mock the way Postgres
 * would — count 1 only if the booking actually matches the filter.
 */
jest.mock('../../src/config/prisma', () => ({
  bookings: { findUnique: jest.fn(), updateMany: jest.fn(), update: jest.fn() },
  users: { update: jest.fn() },
  payments: { findUnique: jest.fn(), create: jest.fn(), count: jest.fn() },
  $transaction: jest.fn(),
}));
jest.mock('../../src/services/payments/PayoutService', () => ({ processBookingPayout: jest.fn() }));
jest.mock('../../src/services/payments/RazorpayAdapter', () => ({
  verifyPaymentSignature: jest.fn(() => true), fetchPayment: jest.fn(), fetchOrder: jest.fn(),
}));
jest.mock('../../src/services/payments/StripeAdapter', () => ({}), { virtual: true });
jest.mock('../../src/services/payments/CashfreeAdapter', () => ({}), { virtual: true });
jest.mock('../../src/utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const prisma = require('../../src/config/prisma');
const PaymentService = require('../../src/services/paymentService');

/** Answers updateMany as the database would, against one stored row. */
const rowIs = (row) => {
  prisma.bookings.updateMany.mockImplementation(async ({ where }) => {
    const excludesPaid = where.payment_status && where.payment_status.not === 'paid';
    if (excludesPaid && row.payment_status === 'paid') return { count: 0 };
    return { count: 1 };
  });
};

const afterClaim = (over) => ({
  id: 100,
  status: 'active',
  user_id: 5,
  spotter_earning: 320,
  total_price: over ? 1200 : 400,
  advance_fee: 50,
  amount_paid: 450,
  users: { balance: 0 },
  parking_spots: { spotter_id: 7 },
});

beforeEach(() => {
  jest.clearAllMocks();
  prisma.payments.findUnique.mockResolvedValue(null);
  prisma.payments.create.mockResolvedValue({});
  prisma.payments.count.mockResolvedValue(1);
  prisma.$transaction.mockImplementation(async (fn) =>
    typeof fn === 'function' ? fn(prisma) : Promise.all(fn));
  prisma.users.update.mockResolvedValue({});
});

describe('an overstay top-up on a paid booking', () => {
  test('is claimed even though the booking already reads paid', async () => {
    // Prepaid 450 for the booked window, repriced to 1200 + 50 after an
    // overstay. The driver pays the 800 difference.
    prisma.bookings.findUnique
      .mockResolvedValueOnce({ total_price: 1200, advance_fee: 50, status: 'active', amount_paid: 450 })
      .mockResolvedValueOnce(afterClaim(true));
    rowIs({ payment_status: 'paid' });

    const out = await PaymentService._finalizeClaimedBooking(100, 'pay_topup', 0, 800);

    expect(out).not.toBeNull();
    expect(prisma.payments.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ razorpay_payment_id: 'pay_topup' }) })
    );
  });

  test('is written to the ledger for the amount that arrived', async () => {
    prisma.bookings.findUnique
      .mockResolvedValueOnce({ total_price: 1200, advance_fee: 50, status: 'active', amount_paid: 450 })
      .mockResolvedValueOnce(afterClaim(true));
    rowIs({ payment_status: 'paid' });

    await PaymentService._finalizeClaimedBooking(100, 'pay_topup', 0, 800);

    expect(prisma.bookings.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ amount_paid: { increment: 800 } }) })
    );
  });

  test('does not filter the claim on payment_status while money is owed', async () => {
    // The regression itself: any filter excluding paid bookings puts this
    // payment back where it was -- taken, and recorded nowhere.
    prisma.bookings.findUnique
      .mockResolvedValueOnce({ total_price: 1200, advance_fee: 50, status: 'active', amount_paid: 450 })
      .mockResolvedValueOnce(afterClaim(true));
    rowIs({ payment_status: 'paid' });

    await PaymentService._finalizeClaimedBooking(100, 'pay_topup', 0, 800);

    const { where } = prisma.bookings.updateMany.mock.calls[0][0];
    expect(where.payment_status).toBeUndefined();
  });
});

describe('a booking with nothing left to pay', () => {
  test('refuses a different payment once it is fully settled', async () => {
    // Paid in full. A NEW payment id arriving against it is not a top-up --
    // nothing is owed -- so the claim must still be refused.
    prisma.bookings.findUnique
      .mockResolvedValueOnce({ total_price: 400, advance_fee: 50, status: 'completed', amount_paid: 450 })
      .mockResolvedValueOnce(afterClaim(false));
    rowIs({ payment_status: 'paid' });

    const out = await PaymentService._finalizeClaimedBooking(100, 'pay_stray', 0, 450);

    expect(out).toBeNull();
    expect(prisma.payments.create).not.toHaveBeenCalled();
  });

  test('still claims a first payment on an unpaid booking', async () => {
    prisma.bookings.findUnique
      .mockResolvedValueOnce({ total_price: 400, advance_fee: 50, status: 'active', amount_paid: 0 })
      .mockResolvedValueOnce(afterClaim(false));
    rowIs({ payment_status: 'pending' });

    const out = await PaymentService._finalizeClaimedBooking(100, 'pay_first', 0, 450);

    expect(out).not.toBeNull();
  });

  test('the same payment arriving twice is still refused', async () => {
    // Idempotency does not move: the ledger check inside the transaction is
    // what stops a redelivered webhook, not the status filter.
    prisma.payments.findUnique.mockResolvedValue({ razorpay_payment_id: 'pay_topup' });
    prisma.bookings.findUnique
      .mockResolvedValueOnce({ total_price: 1200, advance_fee: 50, status: 'active', amount_paid: 450 });
    rowIs({ payment_status: 'paid' });

    const out = await PaymentService._finalizeClaimedBooking(100, 'pay_topup', 0, 800);

    expect(out).toBeNull();
    expect(prisma.bookings.updateMany).not.toHaveBeenCalled();
  });
});
