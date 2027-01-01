-- The owner can answer a checkout request with "the car is still here",
-- which puts the session back on the clock. Counted, so it cannot be used
-- to hold a driver in a running session indefinitely.
ALTER TABLE "bookings" ADD COLUMN "checkout_disputes" INTEGER DEFAULT 0;
