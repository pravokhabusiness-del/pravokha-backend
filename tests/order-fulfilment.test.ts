/**
 * Order fulfilment tests: status transitions, seller-managed shipment details (courier or self
 * delivery), no simulated tracking, and notes-only saves, through the service and all three
 * status routes (whole-order status, item-level status, ship).
 *
 * Fully mocked: Prisma is an in-memory fake, email and Razorpay are stubbed. No database,
 * courier, message or payment provider is touched.
 */
import fs from 'fs';
import path from 'path';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import app from '../src/core/app';
import { OrderService } from '../src/feat/order/service';
import { FULFILMENT_TRANSITIONS } from '../src/feat/order/stateMachine';
import { parseShipmentDetails, SELF_DELIVERY_CARRIER } from '../src/feat/order/shipment-details';

const mockDb: any = { users: [], vendors: [], orders: [] };

function mockOrderTable() {
    const find = (where: any) => mockDb.orders.find((o: any) => o.id === where.id);
    return {
        findUnique: async ({ where }: any) => {
            const o = find(where);
            return o ? { ...o, items: [], statusHistory: [...o.history], vendor: null, customer: null } : null;
        },
        update: async ({ where, data }: any) => {
            const o = find(where);
            if (!o) throw new Error('order not found');
            const { statusHistory, version, ...fields } = data;
            Object.assign(o, fields);
            if (version?.increment) o.version += version.increment;
            if (statusHistory?.create) {
                if (!statusHistory.create.status) throw new Error('Argument `status` is missing.'); // NOT NULL column
                o.history.push(statusHistory.create);
            }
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
    id: 'order-1', orderNumber: 'ORD-1', customerId: 'cust-1', vendorId: 'vendor-1', status: 'CONFIRMED',
    paymentStatus: 'PAID', paymentMethod: 'RAZORPAY', totalAmount: 500, version: 1, deliveryOtp: null, otpExpiresAt: null,
    trackingNumber: null, trackingCarrier: null, shippedAt: null, deliveredAt: null, notes: null, history: [], ...overrides
});
const theOrder = () => mockDb.orders[0];
const flushEvents = () => new Promise(resolve => setImmediate(resolve));

const courier = { trackingCarrier: 'Delhivery', trackingNumber: '1234567890123' };
const selfDelivery = { shippingMethod: 'SELF_DELIVERY', deliveryReference: 'Delivered by our rider Ravi, bike KA01AB1234' };

const asSeller = (status: any, extra: any = {}) =>
    OrderService.updateOrderStatus('order-1', status, { userId: 'seller-1', role: 'SELLER', ...extra });
const asSuperAdmin = (status: any, extra: any = {}) =>
    OrderService.updateOrderStatus('order-1', status, { userId: 'super-1', role: 'SUPER_ADMIN', ...extra });

beforeEach(() => {
    mockDb.users = [
        user('cust-1', 'CUSTOMER'), user('seller-1', 'SELLER'), user('seller-2', 'SELLER'), user('super-1', 'SUPER_ADMIN')
    ];
    mockDb.vendors = [{ id: 'vendor-1', ownerId: 'seller-1' }, { id: 'vendor-2', ownerId: 'seller-2' }];
    mockDb.orders = [order()];
});

describe('status transitions (service)', () => {
    it.each([
        ['PENDING', 'CONFIRMED'],
        ['PENDING', 'PROCESSING'],
        ['CONFIRMED', 'PROCESSING'],
        ['CONFIRMED', 'PACKED'],
        ['PROCESSING', 'PACKED'],
        ['PROCESSING', 'PENDING'],
        ['SHIPPED', 'OUT_FOR_DELIVERY'],
        ['SHIPPED', 'DELIVERED']
    ])('allows %s -> %s', async (from, to) => {
        mockDb.orders = [order({ status: from })];

        await asSeller(to);

        expect(theOrder().status).toBe(to);
        expect(theOrder().history).toHaveLength(1);
    });

    it.each(['CONFIRMED', 'PROCESSING', 'PACKED'])('allows %s -> SHIPPED with shipment details', async (from) => {
        mockDb.orders = [order({ status: from })];

        await asSeller('SHIPPED', courier);

        expect(theOrder()).toMatchObject({ status: 'SHIPPED', trackingCarrier: 'Delhivery', trackingNumber: '1234567890123' });
        expect(theOrder().shippedAt).toBeInstanceOf(Date);
    });

    it.each([
        ['PENDING', 'DELIVERED'],
        ['CONFIRMED', 'DELIVERED'],
        ['PROCESSING', 'DELIVERED'],
        ['PACKED', 'DELIVERED'],
        ['PENDING', 'SHIPPED'],
        ['PACKED', 'OUT_FOR_DELIVERY'],
        ['PACKED', 'CONFIRMED'],
        ['DELIVERED', 'SHIPPED'],
        ['DELIVERED', 'OUT_FOR_DELIVERY'],
        ['DELIVERED', 'PENDING'],
        ['DELIVERED', 'PACKED'],
        ['CANCELLED', 'CONFIRMED'],
        ['CANCELLED', 'DELIVERED'],
        ['REFUNDED', 'SHIPPED']
    ])('refuses %s -> %s and changes nothing', async (from, to) => {
        const deliveredAt = from === 'DELIVERED' ? new Date('2026-10-01T10:00:00Z') : null;
        mockDb.orders = [order({ status: from, deliveredAt })];

        await expect(asSeller(to, courier)).rejects.toThrow(/Invalid status transition/);

        expect(theOrder()).toMatchObject({ status: from, deliveredAt, version: 1, trackingNumber: null });
        expect(theOrder().history).toHaveLength(0);
    });

    it('applies the same rules to a super admin', async () => {
        await expect(asSuperAdmin('DELIVERED')).rejects.toThrow(/Invalid status transition/);

        mockDb.orders = [order({ status: 'DELIVERED', deliveredAt: new Date('2026-10-01T10:00:00Z') })];
        await expect(asSuperAdmin('SHIPPED', courier)).rejects.toThrow(/Invalid status transition/);
        expect(theOrder().status).toBe('DELIVERED');
    });

    it('a delivered order cannot be moved back and forward to reset deliveredAt', async () => {
        const deliveredAt = new Date('2026-10-01T10:00:00Z');
        mockDb.orders = [order({ status: 'DELIVERED', deliveredAt })];

        await expect(asSeller('SHIPPED', courier)).rejects.toThrow(/Invalid status transition/);
        await expect(asSeller('OUT_FOR_DELIVERY')).rejects.toThrow(/Invalid status transition/);
        await asSeller('DELIVERED'); // idempotent repeat: no change

        expect(theOrder().deliveredAt).toBe(deliveredAt);
        expect(theOrder().history).toHaveLength(0);
    });

    it('rejects an unknown status value', async () => {
        await expect(asSeller('TELEPORTED')).rejects.toThrow(/Invalid status transition: unknown order status/);
        await expect(asSeller(42)).rejects.toThrow(/Invalid status transition/);
        expect(theOrder().status).toBe('CONFIRMED');
    });

    it('accepts status names case-insensitively', async () => {
        await asSeller('packed');

        expect(theOrder().status).toBe('PACKED');
    });

    it('DELIVERED is final in the transition table', () => {
        expect(FULFILMENT_TRANSITIONS.DELIVERED).toEqual([]);
        expect(FULFILMENT_TRANSITIONS.CANCELLED).toEqual([]);
        expect(FULFILMENT_TRANSITIONS.REFUNDED).toEqual([]);
    });
});

describe('shipment details', () => {
    it('records a courier shipment with the history note naming the courier', async () => {
        await asSeller('SHIPPED', courier);

        expect(theOrder()).toMatchObject({ trackingCarrier: 'Delhivery', trackingNumber: '1234567890123' });
        expect(theOrder().history[0]).toMatchObject({ status: 'SHIPPED', notes: 'Shipped via Delhivery (tracking: 1234567890123)' });
    });

    it('accepts a custom courier name (seller chose "Other" and typed it)', async () => {
        await asSeller('SHIPPED', { trackingCarrier: '  Professional   Couriers ', trackingNumber: 'PC-778899/01' });

        expect(theOrder()).toMatchObject({ trackingCarrier: 'Professional Couriers', trackingNumber: 'PC-778899/01' });
    });

    it('records a self delivery with its reference and never claims a courier', async () => {
        await asSeller('SHIPPED', selfDelivery);

        expect(theOrder()).toMatchObject({
            status: 'SHIPPED',
            trackingCarrier: SELF_DELIVERY_CARRIER,
            trackingNumber: 'Delivered by our rider Ravi, bike KA01AB1234'
        });
        expect(theOrder().history[0].notes).toBe('Shipped via Self delivery (reference: Delivered by our rider Ravi, bike KA01AB1234)');
    });

    it.each([
        ['nothing', {}],
        ['only a carrier', { trackingCarrier: 'Delhivery' }],
        ['only a tracking number', { trackingNumber: '1234567890' }],
        ['blank values', { trackingCarrier: '   ', trackingNumber: '  ' }],
        ['self delivery without a reference', { shippingMethod: 'SELF_DELIVERY' }]
    ])('refuses SHIPPED with %s', async (_label, details) => {
        await expect(asSeller('SHIPPED', details)).rejects.toThrow(/Required field missing/);

        expect(theOrder()).toMatchObject({ status: 'CONFIRMED', trackingNumber: null, trackingCarrier: null, shippedAt: null });
    });

    it.each([
        ['carrier "Other"', { trackingCarrier: 'Other', trackingNumber: '1234567890' }],
        ['carrier "N/A"', { trackingCarrier: 'N/A', trackingNumber: '1234567890' }],
        ['carrier "Self delivery" claimed as a courier', { trackingCarrier: 'Self delivery', trackingNumber: '1234567890' }],
        ['carrier of digits only', { trackingCarrier: '12345', trackingNumber: '1234567890' }],
        ['tracking with no digits', { trackingCarrier: 'Delhivery', trackingNumber: 'ABCDEF' }],
        ['tracking of one repeated digit', { trackingCarrier: 'Delhivery', trackingNumber: '0000000' }],
        ['tracking too short', { trackingCarrier: 'Delhivery', trackingNumber: '12' }],
        ['tracking with symbols', { trackingCarrier: 'Delhivery', trackingNumber: '#$%1234' }],
        ['tracking too long', { trackingCarrier: 'Delhivery', trackingNumber: '1'.padEnd(41, '2') }],
        ['a meaningless self-delivery reference', { shippingMethod: 'SELF_DELIVERY', deliveryReference: 'self delivery' }],
        ['a short self-delivery reference', { shippingMethod: 'SELF_DELIVERY', deliveryReference: 'ok done' }],
        ['a repeated-character self-delivery reference', { shippingMethod: 'SELF_DELIVERY', deliveryReference: 'aaaaaaaaaaaa' }],
        ['an unknown shipping method', { shippingMethod: 'DRONE', ...courier }]
    ])('refuses SHIPPED with %s', async (_label, details) => {
        await expect(asSeller('SHIPPED', details)).rejects.toThrow(/Invalid shipment details/);

        expect(theOrder()).toMatchObject({ status: 'CONFIRMED', trackingNumber: null, shippedAt: null });
    });

    it('ignores tracking fields sent with a non-shipping status change', async () => {
        await asSeller('PACKED', courier);

        expect(theOrder()).toMatchObject({ status: 'PACKED', trackingNumber: null, trackingCarrier: null });
    });

    it('a failed delivery attempt (OUT_FOR_DELIVERY -> SHIPPED) keeps the shipment, discards the OTP and keeps shippedAt', async () => {
        const shippedAt = new Date('2026-10-20T09:00:00Z');
        mockDb.orders = [order({
            status: 'OUT_FOR_DELIVERY', deliveryOtp: '123456', otpExpiresAt: new Date(Date.now() + 3600_000),
            trackingCarrier: 'Delhivery', trackingNumber: '1234567890123', shippedAt
        })];

        await asSeller('SHIPPED');

        expect(theOrder()).toMatchObject({
            status: 'SHIPPED', deliveryOtp: null, otpExpiresAt: null,
            trackingCarrier: 'Delhivery', trackingNumber: '1234567890123', shippedAt
        });
    });

    it('a failed delivery attempt can record corrected shipment details, which are validated', async () => {
        mockDb.orders = [order({ status: 'OUT_FOR_DELIVERY', deliveryOtp: '123456', otpExpiresAt: new Date(Date.now() + 3600_000) })];

        await expect(asSeller('SHIPPED', { trackingCarrier: 'Other', trackingNumber: '99887766' })).rejects.toThrow(/Invalid shipment details/);
        await asSeller('SHIPPED', { trackingCarrier: 'BlueDart', trackingNumber: '99887766' });

        expect(theOrder()).toMatchObject({ status: 'SHIPPED', trackingCarrier: 'BlueDart', trackingNumber: '99887766' });
    });

    it('parseShipmentDetails defaults to courier shipping', () => {
        expect(parseShipmentDetails(courier)).toEqual({ method: 'COURIER', carrier: 'Delhivery', reference: '1234567890123' });
        expect(parseShipmentDetails({ shippingMethod: 'self-delivery', deliveryReference: 'Store van, driver Suresh' }))
            .toEqual({ method: 'SELF_DELIVERY', carrier: SELF_DELIVERY_CARRIER, reference: 'Store van, driver Suresh' });
    });
});

describe('no simulated tracking', () => {
    it('the simulated AWB/Shiprocket service no longer exists', () => {
        expect(fs.existsSync(path.join(__dirname, '../src/feat/order/shipping.service.ts'))).toBe(false);
        const listeners = fs.readFileSync(path.join(__dirname, '../src/shared/listeners/marketplace.listeners.ts'), 'utf8');
        expect(listeners).not.toMatch(/autoAssignAwb|generateAwb|Shiprocket/);
    });

    it('nothing assigns a tracking number after a shipment without one (failed-attempt path)', async () => {
        mockDb.orders = [order({ status: 'OUT_FOR_DELIVERY', deliveryOtp: '123456', otpExpiresAt: new Date(Date.now() + 3600_000) })];

        await asSeller('SHIPPED');
        await flushEvents();
        await flushEvents();

        expect(theOrder()).toMatchObject({ status: 'SHIPPED', trackingNumber: null, trackingCarrier: null });
    });

    it('the seller-entered tracking number is stored exactly and never replaced', async () => {
        await asSeller('SHIPPED', courier);
        await flushEvents();
        await flushEvents();

        expect(theOrder()).toMatchObject({ trackingCarrier: 'Delhivery', trackingNumber: '1234567890123' });
    });
});

describe('notes-only updates', () => {
    const patchAs = (asUser: string, body: any) =>
        request(app).patch('/api/orders/order-1/status').set('Authorization', `Bearer ${token(asUser)}`).send(body);

    it('saves the notes without changing status, dates or history', async () => {
        const deliveredAt = new Date('2026-10-01T10:00:00Z');
        mockDb.orders = [order({ status: 'DELIVERED', deliveredAt, shippedAt: new Date('2026-09-29T10:00:00Z') })];

        const res = await patchAs('seller-1', { packingNotes: '  Fragile: double boxed  ', version: 1 });

        expect(res.status).toBe(200);
        expect(res.body.message).toBe('Order notes saved');
        expect(theOrder()).toMatchObject({ status: 'DELIVERED', deliveredAt, notes: 'Fragile: double boxed', version: 2 });
        expect(theOrder().history).toHaveLength(0);
    });

    it('can clear the notes', async () => {
        mockDb.orders = [order({ notes: 'old note' })];

        const res = await patchAs('seller-1', { packingNotes: '' });

        expect(res.status).toBe(200);
        expect(theOrder()).toMatchObject({ status: 'CONFIRMED', notes: null });
    });

    it('rejects notes longer than the column allows and changes nothing', async () => {
        const res = await patchAs('seller-1', { packingNotes: 'x'.repeat(192) });

        expect(res.status).toBe(400);
        expect(theOrder()).toMatchObject({ notes: null, version: 1 });
    });

    it('rejects a body with neither a status nor notes', async () => {
        const res = await patchAs('seller-1', { version: 1 });

        expect(res.status).toBe(400);
        expect(theOrder()).toMatchObject({ status: 'CONFIRMED', version: 1 });
        expect(theOrder().history).toHaveLength(0);
    });

    it('another seller cannot save notes on the order', async () => {
        const res = await patchAs('seller-2', { packingNotes: 'hijack' });

        expect(res.status).toBe(403);
        expect(theOrder().notes).toBeNull();
    });

    it('the notes stay private: the customer never receives them, the seller does', async () => {
        mockDb.orders = [order({ notes: 'Customer was rude on the phone' })];
        const getAs = (asUser: string) => request(app).get('/api/orders/order-1').set('Authorization', `Bearer ${token(asUser)}`);

        const asCustomer = await getAs('cust-1');
        expect(asCustomer.status).toBe(200);
        expect(asCustomer.body.data).not.toHaveProperty('notes');
        expect(JSON.stringify(asCustomer.body)).not.toContain('rude');

        const asOwner = await getAs('seller-1');
        expect(asOwner.status).toBe(200);
        expect(asOwner.body.data.notes).toBe('Customer was rude on the phone');
    });

    it('a stale version is a 409 and changes nothing', async () => {
        mockDb.orders = [order({ version: 3 })];

        const res = await patchAs('seller-1', { packingNotes: 'note', version: 2 });

        expect(res.status).toBe(409);
        expect(theOrder()).toMatchObject({ notes: null, version: 3 });
    });
});

describe('HTTP status routes enforce the same rules', () => {
    const send = (method: 'patch' | 'post', url: string, asUser: string, body: any) =>
        request(app)[method](url).set('Authorization', `Bearer ${token(asUser)}`).send(body);

    it('PATCH /status: a seller cannot jump from CONFIRMED to DELIVERED', async () => {
        const res = await send('patch', '/api/orders/order-1/status', 'seller-1', { status: 'DELIVERED', version: 1 });

        expect(res.status).toBe(400);
        expect(res.body.message).toMatch(/cannot move from CONFIRMED to DELIVERED/);
        expect(theOrder()).toMatchObject({ status: 'CONFIRMED', deliveredAt: null });
    });

    it('PATCH /status: SHIPPED without shipment details is a 400', async () => {
        const res = await send('patch', '/api/orders/order-1/status', 'seller-1', { status: 'SHIPPED' });

        expect(res.status).toBe(400);
        expect(theOrder().status).toBe('CONFIRMED');
    });

    it('PATCH /status: SHIPPED with self-delivery details', async () => {
        const res = await send('patch', '/api/orders/order-1/status', 'seller-1', { status: 'SHIPPED', ...selfDelivery });

        expect(res.status).toBe(200);
        expect(theOrder()).toMatchObject({ status: 'SHIPPED', trackingCarrier: SELF_DELIVERY_CARRIER });
    });

    it('POST /ship: a seller ships with a courier', async () => {
        const res = await send('post', '/api/orders/order-1/ship', 'seller-1', { ...courier, version: 1 });

        expect(res.status).toBe(200);
        expect(theOrder()).toMatchObject({ status: 'SHIPPED', trackingCarrier: 'Delhivery' });
    });

    it('POST /ship: a super admin can ship (no vendor lookup on the admin account)', async () => {
        const res = await send('post', '/api/orders/order-1/ship', 'super-1', selfDelivery);

        expect(res.status).toBe(200);
        expect(theOrder()).toMatchObject({ status: 'SHIPPED', trackingCarrier: SELF_DELIVERY_CARRIER });
    });

    it('POST /ship: missing tracking is a 400 and another seller is refused', async () => {
        expect((await send('post', '/api/orders/order-1/ship', 'seller-1', { trackingCarrier: 'Delhivery' })).status).toBe(400);
        expect((await send('post', '/api/orders/order-1/ship', 'seller-2', courier)).status).toBe(403);
        expect(theOrder().status).toBe('CONFIRMED');
    });

    it('item route: refuses CONFIRMED -> DELIVERED and SHIPPED without details', async () => {
        const url = '/api/orders/order-1/items/item-1/status';

        expect((await send('patch', url, 'seller-1', { status: 'DELIVERED' })).status).toBe(400);
        expect((await send('patch', url, 'seller-1', { status: 'SHIPPED' })).status).toBe(400);
        expect(theOrder()).toMatchObject({ status: 'CONFIRMED', deliveredAt: null });
    });

    it('item route: ships with details and then delivers', async () => {
        const url = '/api/orders/order-1/items/item-1/status';

        expect((await send('patch', url, 'seller-1', { status: 'SHIPPED', ...courier })).status).toBe(200);
        expect((await send('patch', url, 'seller-1', { status: 'DELIVERED' })).status).toBe(200);
        expect(theOrder().status).toBe('DELIVERED');
        expect(theOrder().deliveredAt).toBeInstanceOf(Date);
    });

    it('item route: an OTP-protected order needs the OTP, which the route passes through', async () => {
        mockDb.orders = [order({ status: 'OUT_FOR_DELIVERY', deliveryOtp: '123456', otpExpiresAt: new Date(Date.now() + 3600_000) })];
        const url = '/api/orders/order-1/items/item-1/status';

        const missing = await send('patch', url, 'seller-1', { status: 'DELIVERED' });
        expect(missing.status).toBe(400);
        expect(missing.body.code).toBe('DELIVERY_OTP_INVALID');

        expect((await send('patch', url, 'seller-1', { status: 'DELIVERED', otp: '123456' })).status).toBe(200);
        expect(theOrder().status).toBe('DELIVERED');
    });
});
