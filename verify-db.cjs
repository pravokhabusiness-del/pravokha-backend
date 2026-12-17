const { PrismaClient } = require("@prisma/client");

const prisma = new PrismaClient();

async function main() {
  const checks = {
    users: () => prisma.user.count(),
    vendors: () => prisma.vendor.count(),
    products: () => prisma.product.count(),
    categories: () => prisma.category.count(),
    orders: () => prisma.order.count(),
    payments: () => prisma.paymentTransaction.count(),
    payouts: () => prisma.payout.count(),
  };

  for (const [name, count] of Object.entries(checks)) {
    try {
      console.log(`${name}: ${await count()}`);
    } catch (error) {
      console.log(`${name}: ERROR - ${error.message}`);
    }
  }
}

main().finally(() => prisma.$disconnect());
