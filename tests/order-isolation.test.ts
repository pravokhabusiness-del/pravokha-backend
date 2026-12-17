/**
 * Order Data Isolation Tests
 *
 * Validates strict multi-vendor data isolation: a SELLER only sees orders belonging to
 * their own Vendor (Order.vendorId), a CUSTOMER only sees their own orders, and platform
 * admins can see all orders.
 *
 * Current data model: a multi-seller checkout is split into one Order per vendor
 * (Order.vendorId); OrderItem has no seller field. The old "mixed order" (one order with
 * items from two sellers) is therefore modelled as two vendor orders from one checkout.
 *
 * Fully mocked: the PrismaClient constructor is replaced by an in-memory fake, so every
 * Prisma client in the app uses the fake. These tests never connect to or modify a real database.
 */
import { OrderService } from '../src/feat/order/service';
import { prisma } from '../src/infra/database/client';
import { Role, OrderStatus, PaymentStatus } from '../src/shared/domain/types';
import { requireSellerOrderAccess } from '../src/shared/middleware/ownership';
import orderRouter from '../src/feat/order/route';

// ---------------------------------------------------------------------------
// In-memory fake Prisma
// ---------------------------------------------------------------------------
const mockDb: Record<string, any[]> = {};

function mockMatches(rec: any, where: any = {}): boolean {
    return Object.entries(where).every(([key, cond]: [string, any]) => {
        if (key === 'OR') return (cond as any[]).some(sub => mockMatches(rec, sub));
        if (cond !== null && typeof cond === 'object' && !(cond instanceof Date)) {
            if ('in' in cond) return cond.in.includes(rec[key]);
            if ('not' in cond) return rec[key] !== cond.not;
            if ('contains' in cond) return typeof rec[key] === 'string' && rec[key].includes(cond.contains);
            return false;
        }
        return rec[key] === cond;
    });
}

function mockTable(name: string) {
    const rows = () => (mockDb[name] = mockDb[name] || []);
    return {
        findUnique: async ({ where }: any) => { const r = rows().find(x => mockMatches(x, where)); return r ? { ...r } : null; },
        findFirst: async ({ where }: any = {}) => { const r = rows().find(x => mockMatches(x, where)); return r ? { ...r } : null; },
        findMany: async ({ where }: any = {}) => rows().filter(x => mockMatches(x, where)).map(x => ({ ...x })),
        count: async ({ where }: any = {}) => rows().filter(x => mockMatches(x, where)).length
    };
}

/** Orders are returned with their items (and each item's product), like the real `include` */
function mockWithItems(order: any) {
    return {
        ...order,
        items: (mockDb.orderItems || [])
            .filter((i: any) => i.orderId === order.id)
            .map((i: any) => ({
                ...i,
                product: { ...(mockDb.products || []).find((p: any) => p.id === i.productId), images: [], variants: [] }
            }))
    };
}

function mockOrderTable() {
    const base = mockTable('orders');
    return {
        ...base,
        findUnique: async (args: any) => { const o = await base.findUnique(args); return o ? mockWithItems(o) : null; },
        aggregate: async ({ where }: any = {}) => ({
            _sum: { totalAmount: (await base.findMany({ where })).reduce((sum: number, o: any) => sum + o.totalAmount, 0) || null }
        }),
        findMany: async ({ where, skip = 0, take }: any = {}) => {
            const all = (await base.findMany({ where })).map(mockWithItems);
            return take === undefined ? all.slice(skip) : all.slice(skip, skip + take);
        }
    };
}

const MOCK_TABLES: Record<string, string> = {
    user: 'users', vendor: 'vendors', product: 'products', category: 'categories', orderItem: 'orderItems', adminPermission: 'adminPermissions'
};

/** Resolves a Prisma delegate lazily, so it can be used before this module's constants initialise */
function mockDelegate(prop: string | symbol): any {
    if (prop === '__isFakePrisma') return true;
    if (prop === 'order') return mockOrderTable();
    if (prop === '$transaction') return async (cb: any) => cb(mockPrismaProxy());
    if (prop === '$connect' || prop === '$disconnect') {
        return async () => { throw new Error('Real database connections are not allowed in these tests'); };
    }
    if (typeof prop === 'string' && MOCK_TABLES[prop]) return mockTable(MOCK_TABLES[prop]);
    return undefined;
}

function mockPrismaProxy(): any {
    return new Proxy({}, { get: (_t, prop) => mockDelegate(prop) });
}

// Every `new PrismaClient()` anywhere in the app returns the fake
jest.mock('@prisma/client', () => {
    const actual = jest.requireActual('@prisma/client');
    return { ...actual, PrismaClient: function MockPrismaClient() { return mockPrismaProxy(); } };
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
const sellerA = { id: 'user-seller-a', email: 'sellerA-order@test.com', name: 'Seller A', role: Role.SELLER };
const sellerB = { id: 'user-seller-b', email: 'sellerB-order@test.com', name: 'Seller B', role: Role.SELLER };
const sellerWithoutVendor = { id: 'user-seller-novendor', email: 'novendor-order@test.com', name: 'No Vendor', role: Role.SELLER };
const customer = { id: 'user-customer', email: 'customer-order@test.com', name: 'Test Customer', role: Role.CUSTOMER };
const anotherCustomer = { id: 'user-customer-2', email: 'another-customer@test.com', name: 'Another Customer', role: Role.CUSTOMER };
const admin = { id: 'user-admin', email: 'admin-order@test.com', name: 'Admin', role: Role.ADMIN };
const superAdmin = { id: 'user-super', email: 'super-order@test.com', name: 'Super Admin', role: Role.SUPER_ADMIN };

const vendorA = { id: 'vendor-a', ownerId: sellerA.id, storeName: 'Store A', slug: 'store-a', status: 'ACTIVE' };
const vendorB = { id: 'vendor-b', ownerId: sellerB.id, storeName: 'Store B', slug: 'store-b', status: 'ACTIVE' };

// Products belong to a subcategory (a category with a parent), matching the current schema/validation
const categoryRoot = { id: 'category-root', name: 'Test Root Category', slug: 'test-root-category', parentId: null };
const categorySub = { id: 'category-sub', name: 'Test Subcategory', slug: 'test-subcategory', parentId: categoryRoot.id };

const productA = {
    id: 'product-a', vendorId: vendorA.id, title: 'Product A', slug: 'product-a-slug', description: 'Test Product A',
    price: 100, status: 'ACTIVE', categoryId: categorySub.id
};
const productB = {
    id: 'product-b', vendorId: vendorB.id, title: 'Product B', slug: 'product-b-slug', description: 'Test Product B',
    price: 200, status: 'ACTIVE', categoryId: categorySub.id
};

let orderSeq = 0;
const order = (id: string, vendorId: string, customerId: string, total: number) => ({
    id, orderNumber: `ORD-TEST-${++orderSeq}`, vendorId, customerId, totalAmount: total,
    status: OrderStatus.PENDING, paymentStatus: PaymentStatus.UNPAID, paymentMethod: 'online',
    shippingAddress: '{}', customerName: 'Test Customer', customerEmail: 'customer-order@test.com',
    createdAt: new Date(2026, 0, orderSeq)
});
const item = (orderId: string, productId: string, price: number) =>
    ({ id: `item-${orderId}-${productId}`, orderId, productId, quantity: 1, priceAtPurchase: price, subtotal: price });

// One multi-seller checkout by `customer` => one order per vendor
const checkoutOrderA = 'order-checkout-vendor-a';
const checkoutOrderB = 'order-checkout-vendor-b';
// Orders containing ONLY Seller A products
const sellerAOnlyOrder = 'order-seller-a-only';
// Another customer's order from Seller B
const otherCustomerOrder = 'order-other-customer';

beforeEach(() => {
    orderSeq = 0;
    for (const key of Object.keys(mockDb)) delete mockDb[key];
    mockDb.users = [sellerA, sellerB, sellerWithoutVendor, customer, anotherCustomer, admin, superAdmin].map(u => ({ ...u }));
    mockDb.vendors = [{ ...vendorA }, { ...vendorB }];
    mockDb.categories = [{ ...categoryRoot }, { ...categorySub }];
    mockDb.products = [{ ...productA }, { ...productB }];
    mockDb.orders = [
        order(checkoutOrderA, vendorA.id, customer.id, 100),
        order(checkoutOrderB, vendorB.id, customer.id, 200),
        order(sellerAOnlyOrder, vendorA.id, customer.id, 100),
        order(otherCustomerOrder, vendorB.id, anotherCustomer.id, 200)
    ];
    mockDb.orderItems = [
        item(checkoutOrderA, productA.id, 100),
        item(checkoutOrderB, productB.id, 200),
        item(sellerAOnlyOrder, productA.id, 100),
        item(otherCustomerOrder, productB.id, 200)
    ];
});

const ids = (orders: any[]) => orders.map(o => o.id);

// Roles that are not one of the four platform roles, e.g. legacy or malformed data
const INVALID_ROLES = ['USER', 'DEALER', 'MODERATOR', '', 'not-a-role'];
const ZERO_STATS = { totalOrders: 0, pendingOrders: 0, deliveredOrders: 0, totalRevenue: 0 };

describe('Test isolation', () => {
    it('uses the in-memory fake Prisma client, never a real database', () => {
        expect((prisma as any).__isFakePrisma).toBe(true);
        const { PrismaClient } = jest.requireMock('@prisma/client');
        expect((new PrismaClient() as any).__isFakePrisma).toBe(true);
    });
});

describe('Order Data Isolation', () => {
    describe('List Orders - Seller Isolation', () => {
        it('SELLER A can view their share of a multi-seller checkout', async () => {
            const { orders } = await OrderService.listOrders(sellerA.id, Role.SELLER, {});
            expect(ids(orders)).toContain(checkoutOrderA);
        });

        it('SELLER B can view their share of a multi-seller checkout', async () => {
            const { orders } = await OrderService.listOrders(sellerB.id, Role.SELLER, {});
            expect(ids(orders)).toContain(checkoutOrderB);
        });

        it('SELLER A can view their exclusive orders', async () => {
            const { orders } = await OrderService.listOrders(sellerA.id, Role.SELLER, {});
            expect(ids(orders)).toContain(sellerAOnlyOrder);
        });

        it('SELLER B cannot view orders containing ONLY Seller A products', async () => {
            const { orders } = await OrderService.listOrders(sellerB.id, Role.SELLER, {});
            expect(ids(orders)).not.toContain(sellerAOnlyOrder);
            expect(ids(orders)).not.toContain(checkoutOrderA);
        });

        it("SELLER A never sees Seller B's share of the same checkout", async () => {
            const { orders, total } = await OrderService.listOrders(sellerA.id, Role.SELLER, {});
            expect(orders.every((o: any) => o.vendorId === vendorA.id)).toBe(true);
            expect(ids(orders).sort()).toEqual([checkoutOrderA, sellerAOnlyOrder].sort());
            expect(total).toBe(2);
        });

        it('a SELLER without a vendor profile sees no orders', async () => {
            const { orders, total } = await OrderService.listOrders(sellerWithoutVendor.id, Role.SELLER, {});
            expect(orders).toHaveLength(0);
            expect(total).toBe(0);
        });

        it('ADMIN can view all orders', async () => {
            const { orders, total } = await OrderService.listOrders(admin.id, Role.ADMIN, { limit: 50 });
            expect(orders.length).toBeGreaterThanOrEqual(2);
            expect(total).toBe(4);
        });

        it('CUSTOMER can only view their own orders', async () => {
            const { orders, total } = await OrderService.listOrders(customer.id, Role.CUSTOMER, { limit: 50 });
            expect(orders.length).toBeGreaterThan(0);
            expect(orders.every((o: any) => o.customerId === customer.id)).toBe(true);
            expect(ids(orders)).not.toContain(otherCustomerOrder);
            expect(total).toBe(3);
        });
    });

    describe('Get Order By ID - Access Control', () => {
        it('SELLER A can view their share of the multi-seller checkout', async () => {
            const result = await OrderService.getOrderById(checkoutOrderA, sellerA.id, Role.SELLER);
            expect(result).toBeTruthy();
            expect(result!.id).toBe(checkoutOrderA);
        });

        it('SELLER B cannot view a Seller A exclusive order', async () => {
            // Denied access returns null (the route responds 404 without revealing the order)
            const result = await OrderService.getOrderById(sellerAOnlyOrder, sellerB.id, Role.SELLER);
            expect(result).toBeNull();
        });

        it("SELLER B cannot view Seller A's share of the same checkout", async () => {
            const result = await OrderService.getOrderById(checkoutOrderA, sellerB.id, Role.SELLER);
            expect(result).toBeNull();
        });

        it('a SELLER without a vendor profile cannot view any order', async () => {
            const result = await OrderService.getOrderById(checkoutOrderA, sellerWithoutVendor.id, Role.SELLER);
            expect(result).toBeNull();
        });

        it('CUSTOMER can view their own order', async () => {
            const result = await OrderService.getOrderById(checkoutOrderA, customer.id, Role.CUSTOMER);
            expect(result).toBeTruthy();
        });

        it("CUSTOMER cannot view another customer's order", async () => {
            const result = await OrderService.getOrderById(checkoutOrderA, anotherCustomer.id, Role.CUSTOMER);
            expect(result).toBeNull();
        });

        it('ADMIN can view any order', async () => {
            const result = await OrderService.getOrderById(otherCustomerOrder, admin.id, Role.ADMIN);
            expect(result).toBeTruthy();
        });

        it('SUPER_ADMIN can view any order', async () => {
            const result = await OrderService.getOrderById(checkoutOrderB, superAdmin.id, Role.SUPER_ADMIN);
            expect(result).toBeTruthy();
        });

        it('an unknown order returns null', async () => {
            expect(await OrderService.getOrderById('order-missing', admin.id, Role.ADMIN)).toBeNull();
        });
    });

    describe('Deny by default - invalid and non-canonical roles', () => {
        it.each(INVALID_ROLES)('getOrderById denies role %p', async (role) => {
            expect(await OrderService.getOrderById(checkoutOrderA, customer.id, role)).toBeNull();
            expect(await OrderService.getOrderById(otherCustomerOrder, admin.id, role)).toBeNull();
        });

        it('getOrderById denies a missing role', async () => {
            expect(await OrderService.getOrderById(checkoutOrderA, customer.id, undefined as any)).toBeNull();
        });

        it('lowercase roles are normalised and still scoped to ownership', async () => {
            expect(await OrderService.getOrderById(checkoutOrderA, customer.id, 'customer')).toBeTruthy();
            expect(await OrderService.getOrderById(checkoutOrderA, anotherCustomer.id, 'customer')).toBeNull();
            expect(await OrderService.getOrderById(checkoutOrderA, sellerA.id, 'seller')).toBeTruthy();
            expect(await OrderService.getOrderById(checkoutOrderA, sellerB.id, 'seller')).toBeNull();
            expect(await OrderService.getOrderById(otherCustomerOrder, admin.id, 'admin')).toBeTruthy();
        });

        it.each(INVALID_ROLES)('listOrders returns no orders for role %p', async (role) => {
            const { orders, total } = await OrderService.listOrders(admin.id, role, { limit: 50 });
            expect(orders).toHaveLength(0);
            expect(total).toBe(0);
        });

        it.each(INVALID_ROLES)('getOrderStats returns zero statistics for role %p', async (role) => {
            expect(await OrderService.getOrderStats(admin.id, role)).toEqual(ZERO_STATS);
        });
    });

    describe('Order History - Access Control', () => {
        it('the owning CUSTOMER can read the order history', async () => {
            mockDb.orders.find((o: any) => o.id === checkoutOrderA).statusHistory = [{ status: OrderStatus.PENDING }];
            await expect(OrderService.getOrderHistory(checkoutOrderA, customer.id, Role.CUSTOMER))
                .resolves.toEqual([{ status: OrderStatus.PENDING }]);
        });

        it('another CUSTOMER cannot read the order history', async () => {
            await expect(OrderService.getOrderHistory(checkoutOrderA, anotherCustomer.id, Role.CUSTOMER))
                .rejects.toThrow('Order not found or access denied');
        });

        it('another SELLER cannot read the order history', async () => {
            await expect(OrderService.getOrderHistory(checkoutOrderA, sellerB.id, Role.SELLER))
                .rejects.toThrow('Order not found or access denied');
        });

        it('an unknown role cannot read the order history', async () => {
            await expect(OrderService.getOrderHistory(checkoutOrderA, customer.id, 'USER'))
                .rejects.toThrow('Order not found or access denied');
        });

        it('GET /:id/history is protected by requireSellerOrderAccess', () => {
            const layer = (orderRouter as any).stack.find((l: any) => l.route?.path === '/:id/history' && l.route.methods.get);
            expect(layer).toBeTruthy();
            expect(layer.route.stack.map((h: any) => h.handle)).toContain(requireSellerOrderAccess);
        });

        const runMiddleware = async (user: any, orderId: string) => {
            const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
            const next = jest.fn();
            await requireSellerOrderAccess({ user, params: { id: orderId } } as any, res, next);
            return { res, next };
        };

        it('the history route middleware rejects a non-owning CUSTOMER with 403', async () => {
            const { res, next } = await runMiddleware({ id: anotherCustomer.id, role: Role.CUSTOMER }, checkoutOrderA);
            expect(next).not.toHaveBeenCalled();
            expect(res.status).toHaveBeenCalledWith(403);
        });

        it('the history route middleware rejects a SELLER from another vendor with 403', async () => {
            const { res, next } = await runMiddleware({ id: sellerB.id, role: Role.SELLER }, checkoutOrderA);
            expect(next).not.toHaveBeenCalled();
            expect(res.status).toHaveBeenCalledWith(403);
        });

        it('the history route middleware rejects an unknown role with 403', async () => {
            const { res, next } = await runMiddleware({ id: customer.id, role: 'USER' }, checkoutOrderA);
            expect(next).not.toHaveBeenCalled();
            expect(res.status).toHaveBeenCalledWith(403);
        });

        it('the history route middleware allows the owner, the vendor and ADMIN', async () => {
            expect((await runMiddleware({ id: customer.id, role: Role.CUSTOMER }, checkoutOrderA)).next).toHaveBeenCalled();
            expect((await runMiddleware({ id: sellerA.id, role: Role.SELLER }, checkoutOrderA)).next).toHaveBeenCalled();
            expect((await runMiddleware({ id: admin.id, role: Role.ADMIN }, checkoutOrderA)).next).toHaveBeenCalled();
        });
    });

    describe('Conflicting service filters', () => {
        it("a CUSTOMER cannot widen their scope with another customer's customerId", async () => {
            const { orders, total } = await OrderService.listOrders(customer.id, Role.CUSTOMER, { customerId: anotherCustomer.id, limit: 50 });
            expect(ids(orders)).not.toContain(otherCustomerOrder);
            expect(orders.every((o: any) => o.customerId === customer.id)).toBe(true);
            expect(total).toBe(3);
        });

        it('a CUSTOMER cannot widen their scope with a vendorId', async () => {
            const { orders } = await OrderService.listOrders(anotherCustomer.id, Role.CUSTOMER, { vendorId: vendorA.id, limit: 50 });
            expect(ids(orders)).toEqual([otherCustomerOrder]);
        });

        it("a SELLER cannot widen their scope with another vendor's vendorId", async () => {
            const { orders, total } = await OrderService.listOrders(sellerA.id, Role.SELLER, { vendorId: vendorB.id, limit: 50 });
            expect(orders.every((o: any) => o.vendorId === vendorA.id)).toBe(true);
            expect(total).toBe(2);
        });

        it('a SELLER without a vendor cannot gain orders by passing a vendorId or customerId', async () => {
            const { orders, total } = await OrderService.listOrders(sellerWithoutVendor.id, Role.SELLER, { vendorId: vendorA.id, customerId: customer.id });
            expect(orders).toHaveLength(0);
            expect(total).toBe(0);
        });

        it('an unknown role cannot gain orders by passing a vendorId or customerId', async () => {
            const { orders, total } = await OrderService.listOrders(admin.id, 'USER', { vendorId: vendorA.id, customerId: customer.id });
            expect(orders).toHaveLength(0);
            expect(total).toBe(0);
        });

        it('ADMIN and SUPER_ADMIN can narrow results with vendorId and customerId filters', async () => {
            const byVendor = await OrderService.listOrders(admin.id, Role.ADMIN, { vendorId: vendorB.id, limit: 50 });
            expect(ids(byVendor.orders).sort()).toEqual([checkoutOrderB, otherCustomerOrder].sort());
            const byCustomer = await OrderService.listOrders(superAdmin.id, Role.SUPER_ADMIN, { customerId: anotherCustomer.id, limit: 50 });
            expect(ids(byCustomer.orders)).toEqual([otherCustomerOrder]);
        });

        it('pagination is preserved for scoped results', async () => {
            const page1 = await OrderService.listOrders(customer.id, Role.CUSTOMER, { page: 1, limit: 2 });
            const page2 = await OrderService.listOrders(customer.id, Role.CUSTOMER, { page: 2, limit: 2 });
            expect(page1.orders).toHaveLength(2);
            expect(page2.orders).toHaveLength(1);
            expect(page1.total).toBe(3);
            expect(page2.total).toBe(3);
        });
    });

    describe('Order Statistics - Scoping', () => {
        it('a SELLER without a vendor gets zero statistics, not platform totals', async () => {
            expect(await OrderService.getOrderStats(sellerWithoutVendor.id, Role.SELLER)).toEqual(ZERO_STATS);
        });

        it("a SELLER's statistics cover only their vendor's orders", async () => {
            const stats = await OrderService.getOrderStats(sellerA.id, Role.SELLER);
            expect(stats.totalOrders).toBe(2);
            expect(stats.pendingOrders).toBe(2);
        });

        it("a CUSTOMER's statistics cover only their own orders", async () => {
            mockDb.orders.find((o: any) => o.id === checkoutOrderA).paymentStatus = PaymentStatus.PAID;
            mockDb.orders.find((o: any) => o.id === otherCustomerOrder).paymentStatus = PaymentStatus.PAID;
            const stats = await OrderService.getOrderStats(customer.id, Role.CUSTOMER);
            expect(stats.totalOrders).toBe(3);
            expect(stats.totalRevenue).toBe(100);
        });

        it('ADMIN statistics cover all orders', async () => {
            const stats = await OrderService.getOrderStats(admin.id, Role.ADMIN);
            expect(stats.totalOrders).toBe(4);
        });
    });

    describe('Order Seller Tracking', () => {
        // Replaces the old OrderItem.sellerId check: ownership now lives on Order.vendorId
        it('each order of a multi-seller checkout belongs to exactly one vendor, and its items to that vendor', async () => {
            const orderA = await OrderService.getOrderById(checkoutOrderA, admin.id, Role.ADMIN);
            const orderB = await OrderService.getOrderById(checkoutOrderB, admin.id, Role.ADMIN);

            expect(orderA!.vendorId).toBe(vendorA.id);
            expect(orderB!.vendorId).toBe(vendorB.id);
            expect(orderA!.items.every((i: any) => i.product.vendorId === vendorA.id)).toBe(true);
            expect(orderB!.items.every((i: any) => i.product.vendorId === vendorB.id)).toBe(true);
        });
    });
});
