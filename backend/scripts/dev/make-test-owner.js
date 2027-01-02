/**
 * Hand the seeded "Local test" spots to an account you can actually log in as.
 *
 *   node scripts/dev/make-test-owner.js you@example.com
 *
 * The seed creates owner@parkstop.test as a database row only. Passwords live
 * in Firebase, so that account has no way to sign in -- which makes its spots
 * untestable. This moves them to a real account you registered yourself, and
 * marks that account approved so its spots show up in search.
 *
 * Local development only. It refuses to run against a production database.
 */
const prisma = require('../../src/config/prisma');

async function main() {
  const email = (process.argv[2] || '').trim().toLowerCase();
  if (!email) {
    console.log('Usage: node scripts/dev/make-test-owner.js <your email>');
    process.exit(1);
  }

  const url = process.env.DATABASE_URL || '';
  if (process.env.NODE_ENV === 'production' || /railway|amazonaws|supabase/i.test(url)) {
    console.log('Refusing to run: this looks like a production database.');
    process.exit(1);
  }

  // Firebase holds the password and is shared with production, so an account
  // can exist there while this local database has never heard of it. Sign-up
  // then refuses ("already exists") and sign-in refuses too ("no account"),
  // which leaves no way in. Create the row here instead.
  let user = await prisma.users.findUnique({ where: { email } });
  if (!user) {
    user = await prisma.users.create({
      data: {
        email,
        name: process.argv[3] || email.split('@')[0],
        phone: process.argv[4] || null,
        role: 'SPOTTER',
      },
    });
    console.log(`Created a local account for ${email} (user #${user.id}).`);
  }

  await prisma.users.update({
    where: { id: user.id },
    data: {
      verification_status: 'approved',
      is_spotter_registered: true,
      // Spots are hidden when the owner owes more than 500, so clear any debt
      // carried over from earlier testing.
      balance: user.balance < 0 ? 0 : user.balance,
    },
  });

  const moved = await prisma.parking_spots.updateMany({
    where: { title: { startsWith: 'Local test' } },
    data: { spotter_id: user.id },
  });

  console.log(`\n${email} is now an approved spot owner (user #${user.id}).`);
  console.log(`${moved.count} "Local test" spots moved across.`);
  console.log('Sign in on the web app, switch to Spot owner, and they are yours.\n');
}

main()
  .catch((e) => { console.error(e.message); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
