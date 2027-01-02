/**
 * Why is this spot not showing up in search?
 *
 *   node scripts/dev/why-hidden.js rublox
 *   node scripts/dev/why-hidden.js rublox 13.0468 77.5124
 *
 * ParkingSpot.findNearby only returns a spot when ALL of these hold:
 *   - the spot itself is active
 *   - the owner's verification is approved
 *   - the owner's balance is at or above -500 (unpaid dues under 500)
 *   - it is inside the search radius
 *
 * Any one of them hides it silently, which is the problem: the driver's app
 * just shows nothing. This prints each condition separately so you can see
 * which one is failing rather than guessing.
 */
const prisma = require('../../src/config/prisma');

const DUES_FLOOR = -500;
const tick = (ok) => (ok ? '  OK  ' : ' FAIL ');

async function main() {
  const [name, latArg, lngArg] = process.argv.slice(2);
  if (!name) {
    console.log('Usage: node scripts/dev/why-hidden.js <part of the spot title> [lat] [lng]');
    process.exit(1);
  }

  const spots = await prisma.parking_spots.findMany({
    where: { title: { contains: name, mode: 'insensitive' } },
    include: { users: true },
  });

  if (!spots.length) {
    console.log(`No spot has "${name}" in its title. Check the spelling, or it was never saved.`);
    return;
  }

  for (const s of spots) {
    const owner = s.users;
    const balance = Number(owner?.balance ?? 0);

    console.log(`\n=== #${s.id}  ${s.title} ===`);
    console.log(`${tick(s.is_active)} spot is active            is_active = ${s.is_active}`);
    console.log(`${tick(owner?.verification_status === 'approved')} owner approved            ${owner?.verification_status ?? 'no owner row'}`);
    console.log(`${tick(balance >= DUES_FLOOR)} owner dues under 500      balance = ${balance}`);

    const hasPin = s.latitude != null && s.longitude != null;
    console.log(`${tick(hasPin)} spot has coordinates      ${s.latitude}, ${s.longitude}`);

    if (latArg && lngArg && hasPin) {
      const { metresBetween } = require('../../src/utils/geo');
      const km = metresBetween(Number(latArg), Number(lngArg), Number(s.latitude), Number(s.longitude)) / 1000;
      console.log(`${tick(km <= 10)} within the 10 km radius   ${km.toFixed(2)} km from you`);
    }

    console.log(`       owner: #${owner?.id} ${owner?.email ?? ''}`);
    console.log(`       slots: ${s.available_slots} available`);
  }
}

main()
  .catch((e) => { console.error(e.message); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
