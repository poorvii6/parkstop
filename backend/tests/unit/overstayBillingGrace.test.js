/**
 * The overstay billing grace, and what it means for the money.
 *
 * Parking is paid for at booking. Leaving a few minutes late should cost
 * nothing — nobody should be billed for being slow back to the car — but a
 * real overstay is billed, from the booked end and not from the end of the
 * grace. These tests pin that boundary, because it is the line between "we
 * were reasonable" and "we quietly charged for ten minutes nobody used".
 *
 * Runs with NO database.
 */
const Policy = require('../../src/services/BookingRefundPolicy');

const BOOKED_END = new Date('2027-01-01T16:00:00+05:30');
const at = (minsAfterBookedEnd) => new Date(BOOKED_END.getTime() + minsAfterBookedEnd * 60 * 1000);

describe('billableEndFor', () => {
  it('bills to the booked end when the car leaves exactly on time', () => {
    expect(Policy.billableEndFor(BOOKED_END, BOOKED_END).getTime()).toBe(BOOKED_END.getTime());
  });

  it('bills to the real time when the car leaves early — the prepaid amount is the floor, handled separately', () => {
    const early = at(-45);
    expect(Policy.billableEndFor(early, BOOKED_END).getTime()).toBe(early.getTime());
  });

  it('forgives an overstay inside the grace', () => {
    expect(Policy.billableEndFor(at(1), BOOKED_END).getTime()).toBe(BOOKED_END.getTime());
    expect(Policy.billableEndFor(at(9), BOOKED_END).getTime()).toBe(BOOKED_END.getTime());
  });

  it('forgives an overstay at exactly the grace', () => {
    expect(Policy.billableEndFor(at(10), BOOKED_END).getTime()).toBe(BOOKED_END.getTime());
  });

  it('bills the WHOLE overstay once the grace is passed, not just the part beyond it', () => {
    // 11 minutes over is billed as 11 minutes, not 1. The grace forgives
    // lateness; it is not ten free minutes everyone may use.
    const late = at(11);
    expect(Policy.billableEndFor(late, BOOKED_END).getTime()).toBe(late.getTime());
  });

  it('bills a long overstay to the real time', () => {
    const late = at(95);
    expect(Policy.billableEndFor(late, BOOKED_END).getTime()).toBe(late.getTime());
  });

  it('is ten minutes by default', () => {
    expect(Policy.OVERSTAY_BILLING_GRACE_MS).toBe(10 * 60 * 1000);
  });
});

describe('what is still owed when a session ends', () => {
  // finalChargeFor treats what was prepaid as a floor and reports what is
  // left to collect. These are the four cases the checkout gate turns into
  // "End session" or "Pay and end session".
  it('prepaid and inside the window: nothing to pay', () => {
    const r = Policy.finalChargeFor({ amountPaid: 120, actualCharge: 120, advanceFee: 0 });
    expect(r.outstanding).toBe(0);
    expect(r.total).toBe(120);
  });

  it('prepaid and left early: nothing to pay, and nothing handed back', () => {
    const r = Policy.finalChargeFor({ amountPaid: 120, actualCharge: 60, advanceFee: 0 });
    expect(r.outstanding).toBe(0);
    expect(r.total).toBe(120);
  });

  it('prepaid and overstayed: only the difference is owed', () => {
    const r = Policy.finalChargeFor({ amountPaid: 120, actualCharge: 180, advanceFee: 0 });
    expect(r.total).toBe(180);
    expect(r.outstanding).toBe(60);
  });

  it('never paid: the whole thing is owed', () => {
    const r = Policy.finalChargeFor({ amountPaid: 0, actualCharge: 150, advanceFee: 0 });
    expect(r.outstanding).toBe(150);
  });

  it('the advance fee is not double counted against a prepaid booking', () => {
    // amountPaid carries the advance fee; actualCharge is parking alone.
    const r = Policy.finalChargeFor({ amountPaid: 170, actualCharge: 120, advanceFee: 50 });
    expect(r.total).toBe(120);
    expect(r.outstanding).toBe(0);
  });
});
