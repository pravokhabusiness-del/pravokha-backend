/**
 * Delivery OTP tests: generation, visibility (owning customer only, only while out for delivery),
 * and verification when an order is marked DELIVERED.
 *
 * Fully mocked: Prisma is an in-memory fake, email and Razorpay are stubbed. No database,
 * message or payment provider is touched.
 */
import request from 'supertest';
import jwt from 'jsonwebtoken';
import app from '../src/core/app';
import { OrderService } from '../src/feat/order/service';
import { redactDeliveryOtp, isDeliveryOtpMatch, generateDeliveryOtp } from '../src/feat/order/delivery-otp';
import { marketplaceEmitter, MARKETPLACE_EVENTS } from '../src/shared/util/events';

const mockDb: any = { users: [], vendors: [], orders: [] };

function mockOrderTable() {
    const find = (where: any) => mockDb.orders.find((o: any) => o.id === where.id);
    return {
        findUnique: async ({ where }: any) => {
            const o = find(where);
            return o ? { ...o, items: [], statusHistory: [], vendor: null, customer: null } : null;
        },
        update: async ({ where, data }: any) => {
            const o = find(where);
            if (!o) throw new Error('order not found');
            const { statusHistory, version, ...fields } = data;
            Object.assign(o, fields);
            if (version?.increment) o.version += version.increment;
            if (statusHistory?.create) o.history.push(statusHistory.create);
            return { ...o, items: [] };
        }
    };
}

function mockClient(): any {
    return {
        user: { findUnique: async ({ where }: any) => mockDb.users.find((u: any) => u.id === where.id) || null },
        vendor: {
            findUnique: async ({ where }: any) =>
                mockDb.vendors.find((v: any) => (where.ownerId ? v.ownerId === where.ownerId : v.id === where.id)) || null
        },
        order: mockOrderTable(),
        $transaction: async (cb: any) => cb(mockClient()),
        $connect: async () => { throw new Error('Real database connections are not allowed in these tests'); }
    };
}

jest.mock('../src/infra/database/client', () => ({ prisma: mockClient() }));

jest.mock('../src/infra/payment/razorpay', () => ({
    razorpayInstance: {
        orders: { create: async () => { throw new Error('disabled in tests'); } },
        payments: {
            fetch: async () => { throw new Error('disabled in tests'); },
            refund: async () => { throw new Error('disabled in tests'); }
        }
    },
    verifyRazorpaySignature: () => false,
    verifyWebhookSignature: () => false
}));

jest.mock('../src/feat/email/service', () => ({
    emailService: new Proxy({}, { get: () => async () => ({ success: true, accepted: true }) })
}));

const token = (id: string) => jwt.sign({ id }, process.env.JWT_SECRET as string);
const user = (id: string, role: string) => ({ id, email: `${id}@example.com`, name: id, role, status: 'active', vendor: null });
const order = (overrides: any = {}) => ({
    id: 'order-1', orderNumber: 'ORD-1', customerId: 'cust-1', vendorId: 'vendor-1', status: 'SHIPPED',
    paymentStatus: 'UNPAID', paymentMethod: 'COD', totalAmount: 500, version: 1, deliveryOtp: null, otpExpiresAt: null,
    deliveredAt: null, history: [], ...overrides
});
const theOrder = () => mockDb.orders[0];
/** A still-valid OTP expiry (OTPs are valid for 24 hours) */
const inOneHour = () => new Date(Date.now() + 60 * 60 * 1000);

beforeEach(() => {
    mockDb.users = [
        user('cust-1', 'CUSTOMER'), user('cust-2', 'CUSTOMER'), user('seller-1', 'SELLER'),
        user('seller-2', 'SELLER'), user('admin-1', 'ADMIN'), user('super-1', 'SUPER_ADMIN')
    ];
    mockDb.vendors = [{ id: 'vendor-1', ownerId: 'seller-1' }, { id: 'vendor-2', ownerId: 'seller-2' }];
    mockDb.orders = [order()];
});

describe('delivery OTP helpers', () => {
    it('generates 6-digit codes', () => {
        for (let i = 0; i < 50; i++) expect(generateDeliveryOtp()).toMatch(/^\d{6}$/);
    });

    it('matches only the exact code (string or number input, surrounding spaces ignored)', () => {
        expect(isDeliveryOtpMatch('123456', '123456')).toBe(true);
        expect(isDeliveryOtpMatch('123456', ' 123456 ')).toBe(true);
        expect(isDeliveryOtpMatch('123456', 123456)).toBe(true);
        expect(isDeliveryOtpMatch('123456', '123457')).toBe(false);
        expect(isDeliveryOtpMatch('123456', '12345')).toBe(false);
        expect(isDeliveryOtpMatch('012345', 12345)).toBe(false);
        expect(isDeliveryOtpMatch('123456', undefined)).toBe(false);
        expect(isDeliveryOtpMatch('123456', { otp: '123456' })).toBe(false);
    });

    const ofd = { id: 'o', customerId: 'cust-1', status: 'OUT_FOR_DELIVERY', deliveryOtp: '123456', otpExpiresAt: new Date() };

    it('shows the OTP only to the owning customer while the order is out for delivery', () => {
        expect(redactDeliveryOtp(ofd, { userId: 'cust-1', role: 'CUSTOMER' })).toHaveProperty('deliveryOtp', '123456');
        expect(redactDeliveryOtp(ofd, { userId: 'cust-1', role: 'customer' })).toHaveProperty('deliveryOtp', '123456');
    });

    it.each([
        ['another customer', { userId: 'cust-2', role: 'CUSTOMER' }],
        ['the seller', { userId: 'seller-1', role: 'SELLER' }],
        ['an admin', { userId: 'admin-1', role: 'ADMIN' }],
        ['a super admin', { userId: 'super-1', role: 'SUPER_ADMIN' }],
        ['no viewer', undefined]
    ])('hides the OTP from %s', (_label, viewer) => {
        const out: any = redactDeliveryOtp(ofd, viewer as any);
        expect(out).not.toHaveProperty('deliveryOtp');
        expect(out).not.toHaveProperty('otpExpiresAt');
    });

    it('hides the OTP from the owner once the order is no longer out for delivery', () => {
        expect(redactDeliveryOtp({ ...ofd, status: 'DELIVERED' }, { userId: 'cust-1', role: 'CUSTOMER' })).not.toHaveProperty('deliveryOtp');
    });
});

describe('OrderService.updateOrderStatus — OTP generation and verification', () => {
    const asSeller = (status: string, extra: any = {}) =>
        OrderService.updateOrderStatus('order-1', status as any, { userId: 'seller-1', role: 'SELLER', ...extra });

    it('generates and stores an OTP when the order goes out for delivery', async () => {
        await asSeller('OUT_FOR_DELIVERY');

        expect(theOrder().status).toBe('OUT_FOR_DELIVERY');
        expect(theOrder().deliveryOtp).toMatch(/^\d{6}$/);
        expect(theOrder().otpExpiresAt).toBeInstanceOf(Date);
    });

    it('delivering a COD order does not mark it paid (cash collection is a separate, explicit step)', async () => {
        mockDb.orders = [order({ status: 'OUT_FOR_DELIVERY', deliveryOtp: '123456', otpExpiresAt: inOneHour() })];

        await asSeller('DELIVERED', { otp: '123456' });

        expect(theOrder()).toMatchObject({ status: 'DELIVERED', paymentMethod: 'COD', paymentStatus: 'UNPAID' });
        expect(theOrder().paidAt).toBeUndefined();
    });

    it('rejects DELIVERED without the OTP', async () => {
        mockDb.orders = [order({ status: 'OUT_FOR_DELIVERY', deliveryOtp: '123456', otpExpiresAt: inOneHour() })];

        await expect(asSeller('DELIVERED')).rejects.toThrow('Delivery OTP is required');
        expect(theOrder().status).toBe('OUT_FOR_DELIVERY');
    });

    it('rejects DELIVERED with a wrong OTP', async () => {
        mockDb.orders = [order({ status: 'OUT_FOR_DELIVERY', deliveryOtp: '123456', otpExpiresAt: inOneHour() })];

        await expect(asSeller('DELIVERED', { otp: '654321' })).rejects.toThrow('Invalid delivery verification code (OTP)');
        expect(theOrder()).toMatchObject({ status: 'OUT_FOR_DELIVERY', deliveredAt: null, deliveryOtp: '123456' });
    });

    it('accepts the correct OTP, records delivery and clears the OTP', async () => {
        mockDb.orders = [order({ status: 'OUT_FOR_DELIVERY', deliveryOtp: '123456', otpExpiresAt: inOneHour() })];

        await asSeller('DELIVERED', { otp: '123456' });

        expect(theOrder().status).toBe('DELIVERED');
        expect(theOrder().deliveredAt).toBeInstanceOf(Date);
        expect(theOrder().deliveryOtp).toBeNull();
        expect(theOrder().otpExpiresAt).toBeNull();
    });

    it('emits the status event only after a successful update', async () => {
        mockDb.orders = [order({ status: 'OUT_FOR_DELIVERY', deliveryOtp: '123456', otpExpiresAt: inOneHour() })];
        const listener = jest.fn();
        marketplaceEmitter.on(MARKETPLACE_EVENTS.ORDER_STATUS_CHANGED, listener);
        try {
            await expect(asSeller('DELIVERED', { otp: '000000' })).rejects.toThrow();
            expect(listener).not.toHaveBeenCalled();

            await asSeller('DELIVERED', { otp: '123456' });
            expect(listener).toHaveBeenCalledTimes(1);
            expect(listener.mock.calls[0][0]).toMatchObject({ orderId: 'order-1', newStatus: 'DELIVERED' });
        } finally {
            marketplaceEmitter.off(MARKETPLACE_EVENTS.ORDER_STATUS_CHANGED, listener);
        }
    });

    it('does not write the OTP to the server log', async () => {
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        try {
            await asSeller('OUT_FOR_DELIVERY');
            await new Promise(resolve => setImmediate(resolve));
            const logged = logSpy.mock.calls.map(args => args.map(String).join(' ')).join('\n');
            expect(logged).not.toContain(theOrder().deliveryOtp);
        } finally {
            logSpy.mockRestore();
        }
    });
});

describe('HTTP — OTP visibility and submission', () => {
    const getAs = (asUser: string) => request(app).get('/api/orders/order-1').set('Authorization', `Bearer ${token(asUser)}`);
    const patchAs = (asUser: string, body: any) =>
        request(app).patch('/api/orders/order-1/status').set('Authorization', `Bearer ${token(asUser)}`).send(body);

    beforeEach(() => { mockDb.orders = [order({ status: 'OUT_FOR_DELIVERY', deliveryOtp: '123456', otpExpiresAt: inOneHour() })]; });

    it('the owning customer sees the OTP on their order', async () => {
        const res = await getAs('cust-1');

        expect(res.status).toBe(200);
        expect(res.body.data.deliveryOtp).toBe('123456');
    });

    it('another customer cannot open the order at all', async () => {
        const res = await getAs('cust-2');

        expect(res.status).toBe(403);
        expect(JSON.stringify(res.body)).not.toContain('123456');
    });

    it.each(['seller-1', 'admin-1', 'super-1'])('%s does not receive the OTP', async (id) => {
        const res = await getAs(id);

        expect(res.status).toBe(200);
        expect(res.body.data).not.toHaveProperty('deliveryOtp');
        expect(JSON.stringify(res.body)).not.toContain('123456');
    });

    it('the order list never includes the OTP', async () => {
        jest.spyOn(OrderService, 'listOrders').mockResolvedValueOnce({ orders: [{ ...theOrder() }], total: 1 } as any);

        const res = await request(app).get('/api/orders').set('Authorization', `Bearer ${token('cust-1')}`);

        expect(res.status).toBe(200);
        expect(JSON.stringify(res.body)).not.toContain('123456');
    });

    it('the seller completes delivery with the correct OTP; the response does not echo it', async () => {
        const res = await patchAs('seller-1', { status: 'DELIVERED', otp: '123456' });

        expect(res.status).toBe(200);
        expect(theOrder().status).toBe('DELIVERED');
        expect(JSON.stringify(res.body)).not.toContain('123456');
    });

    it('a wrong OTP is a 400 with a clear message and changes nothing', async () => {
        const res = await patchAs('seller-1', { status: 'DELIVERED', otp: '111111' });

        expect(res.status).toBe(400);
        expect(res.body).toMatchObject({ success: false, code: 'DELIVERY_OTP_INVALID', message: 'Invalid delivery verification code (OTP)' });
        expect(theOrder().status).toBe('OUT_FOR_DELIVERY');
    });

    it('a missing OTP is a 400 with a clear message and changes nothing', async () => {
        const res = await patchAs('seller-1', { status: 'DELIVERED' });

        expect(res.status).toBe(400);
        expect(res.body.message).toBe('Delivery OTP is required to mark this order as delivered');
        expect(theOrder().status).toBe('OUT_FOR_DELIVERY');
    });

    it("another seller cannot mark the order delivered even with the right OTP", async () => {
        const res = await patchAs('seller-2', { status: 'DELIVERED', otp: '123456' });

        expect(res.status).toBe(403);
        expect(theOrder().status).toBe('OUT_FOR_DELIVERY');
    });

    it('the customer cannot use the status route to confirm their own delivery', async () => {
        const res = await patchAs('cust-1', { status: 'DELIVERED', otp: '123456' });

        expect(res.status).toBe(403);
        expect(theOrder().status).toBe('OUT_FOR_DELIVERY');
    });
});

describe('Delivery OTP is optional, but an issued OTP must be valid and unexpired', () => {
    const asSeller = (status: string, extra: any = {}) =>
        OrderService.updateOrderStatus('order-1', status as any, { userId: 'seller-1', role: 'SELLER', ...extra });
    const patchAs = (asUser: string, body: any) =>
        request(app).patch('/api/orders/order-1/status').set('Authorization', `Bearer ${token(asUser)}`).send(body);

    it('an order with no OTP (seller-managed courier) is delivered without one', async () => {
        mockDb.orders = [order({ status: 'SHIPPED' })];

        await asSeller('DELIVERED');

        expect(theOrder().status).toBe('DELIVERED');
        expect(theOrder().deliveredAt).toBeInstanceOf(Date);
    });

    it('shipping does not generate an OTP; only the optional out-for-delivery step does', async () => {
        mockDb.orders = [order({ status: 'PACKED' })];

        await asSeller('SHIPPED', { trackingCarrier: 'Delhivery', trackingNumber: '1234567890' });

        expect(theOrder()).toMatchObject({ status: 'SHIPPED', deliveryOtp: null, otpExpiresAt: null });
    });

    it('an OTP is valid for 24 hours from going out for delivery', async () => {
        const before = Date.now();
        await asSeller('OUT_FOR_DELIVERY');

        const ttl = new Date(theOrder().otpExpiresAt).getTime() - before;
        expect(ttl).toBeGreaterThanOrEqual(24 * 60 * 60 * 1000 - 1000);
        expect(ttl).toBeLessThanOrEqual(24 * 60 * 60 * 1000 + 1000);
    });

    it('rejects the correct OTP once it has expired, and changes nothing', async () => {
        mockDb.orders = [order({ status: 'OUT_FOR_DELIVERY', deliveryOtp: '123456', otpExpiresAt: new Date(Date.now() - 1000) })];

        await expect(asSeller('DELIVERED', { otp: '123456' })).rejects.toThrow(/delivery OTP has expired/);
        expect(theOrder()).toMatchObject({ status: 'OUT_FOR_DELIVERY', deliveredAt: null, deliveryOtp: '123456' });
    });

    it('treats an OTP with no recorded expiry as expired', async () => {
        mockDb.orders = [order({ status: 'OUT_FOR_DELIVERY', deliveryOtp: '123456', otpExpiresAt: null })];

        await expect(asSeller('DELIVERED', { otp: '123456' })).rejects.toThrow(/expired/);
        expect(theOrder().status).toBe('OUT_FOR_DELIVERY');
    });

    it('an expired OTP is a 400 DELIVERY_OTP_INVALID over HTTP', async () => {
        mockDb.orders = [order({ status: 'OUT_FOR_DELIVERY', deliveryOtp: '123456', otpExpiresAt: new Date(Date.now() - 1000) })];

        const res = await patchAs('seller-1', { status: 'DELIVERED', otp: '123456' });

        expect(res.status).toBe(400);
        expect(res.body.code).toBe('DELIVERY_OTP_INVALID');
        expect(res.body.message).toMatch(/expired/);
        expect(theOrder().status).toBe('OUT_FOR_DELIVERY');
    });

    it('after an expired OTP, a new attempt (SHIPPED -> OUT_FOR_DELIVERY) issues a fresh OTP that works', async () => {
        mockDb.orders = [order({
            status: 'OUT_FOR_DELIVERY', deliveryOtp: '123456', otpExpiresAt: new Date(Date.now() - 1000),
            trackingCarrier: 'Delhivery', trackingNumber: '1234567890'
        })];

        await asSeller('SHIPPED');
        expect(theOrder()).toMatchObject({ status: 'SHIPPED', deliveryOtp: null });

        await asSeller('OUT_FOR_DELIVERY');
        const freshOtp = theOrder().deliveryOtp;
        expect(freshOtp).toMatch(/^\d{6}$/);

        await asSeller('DELIVERED', { otp: freshOtp });
        expect(theOrder().status).toBe('DELIVERED');
    });

    it('a super admin also needs a stored OTP to deliver', async () => {
        mockDb.orders = [order({ status: 'OUT_FOR_DELIVERY', deliveryOtp: '123456', otpExpiresAt: inOneHour() })];

        await expect(OrderService.updateOrderStatus('order-1', 'DELIVERED' as any, { userId: 'super-1', role: 'SUPER_ADMIN' }))
            .rejects.toThrow('Delivery OTP is required');
        expect(theOrder().status).toBe('OUT_FOR_DELIVERY');
    });
});
