/**
 * Cash on Delivery collection: delivery and cash collection are separate events. A COD order is
 * UNPAID (transaction PENDING) until an authorised administrator confirms the cash was collected;
 * only then is it PAID and, after the existing 7-day hold and return rules, payable to the seller.
 * COD-paid orders are never refunded through Razorpay.
 *
 * Fully mocked: the PrismaClient constructor returns one in-memory fake (so the real
 * PermissionService, which builds its own client, uses it too); Razorpay and email are stubbed.
 * No database, payment provider or mail server is touched.
 */
import request from 'supertest';
import jwt from 'jsonwebtoken';
import app from '../src/core/app';
import { RazorpayService } from '../src/feat/payment/razorpay.service';
import { PayoutService } from '../src/feat/payout/service';
import { OrderService } from '../src/feat/order/service';
import { returnService } from '../src/feat/return/service';

const DAY = 24 * 60 * 60 * 1000;
const mockDb: any = {};
const mockRefund = jest.fn(async () => { throw new Error('Razorpay must not be called for a COD order'); });

function mockMatch(rec: any, where: any = {}): boolean {
    return Object.entries(where).every(([key, cond]: [string, any]) => {
        if (key === 'returnRequests') {
            const blocking: string[] = cond?.none?.status?.in || [];
            return !mockDb.returns.some((r: any) => r.orderId === rec.id && blocking.includes(r.status));
        }
        if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
            if ('in' in cond) return cond.in.includes(rec[key]);
            if ('lte' in cond) return rec[key] != null && rec[key].getTime() <= cond.lte.getTime();
            if ('not' in cond) return rec[key] !== cond.not;
        }
        return rec[key] === cond;
    });
}

// eslint-disable-next-line no-var
var mockClientInstance: any;
function mockClient(): any {
    return mockClientInstance ||= mockBuildClient();
}
function mockBuildClient(): any {
    const client: any = {
        user: {
            findUnique: async ({ where }: any) => {
                const u = mockDb.users.find((x: any) => x.id === where.id);
                return u ? { ...u, vendor: null } : null;
            }
        },
        vendor: {
            findUnique: async ({ where }: any) =>
                mockDb.vendors.find((v: any) => (where.id ? v.id === where.id : v.ownerId === where.ownerId)) || null
        },
        adminPermission: {
            findUnique: async ({ where }: any) => mockDb.adminPermissions.find((p: any) => p.adminId === where.adminId) || null
        },
        order: {
            findUnique: async ({ where }: any) => {
                const o = mockDb.orders.find((x: any) => x.id === where.id);
                return o ? { ...o, items: [] } : null;
            },
            findMany: async ({ where, select }: any) => mockDb.orders.filter((o: any) => mockMatch(o, where))
                .map((o: any) => (select ? Object.fromEntries(Object.keys(select).map(k => [k, o[k]])) : { ...o })),
            updateMany: async ({ where, data }: any) => {
                mockDb.log.push('order.updateMany');
                const rows = mockDb.orders.filter((o: any) => mockMatch(o, where));
                rows.forEach((o: any) => Object.assign(o, data));
                return { count: rows.length };
            }
        },
        paymentTransaction: {
            findMany: async ({ where }: any) => mockDb.transactions.filter((t: any) => mockMatch(t, where)).map((t: any) => ({ ...t })),
            updateMany: async ({ where, data }: any) => {
                const rows = mockDb.transactions.filter((t: any) => mockMatch(t, where));
                rows.forEach((t: any) => Object.assign(t, data));
                return { count: rows.length };
            },
            create: async ({ data }: any) => {
                const t = { id: `txn-${mockDb.transactions.length + 1}`, createdAt: new Date(), ...data };
                mockDb.transactions.push(t);
                return { ...t };
            }
        },
        orderStatusHistory: {
            create: async ({ data }: any) => { mockDb.history.push(data); return data; }
        },
        auditLog: {
            create: async ({ data }: any) => {
                if (data.changes != null && typeof data.changes !== 'string') throw new Error('AuditLog.changes must be a string');
                mockDb.auditLogs.push(data);
                return data;
            }
        },
        returnRequest: {
            findUnique: async ({ where }: any) => {
                const r = mockDb.returns.find((x: any) => x.id === where.id);
                return r ? { ...r, order: { ...mockDb.orders.find((o: any) => o.id === r.orderId) } } : null;
            },
            updateMany: async ({ where, data }: any) => {
                const rows = mockDb.returns.filter((r: any) => mockMatch(r, where));
                rows.forEach((r: any) => Object.assign(r, data));
                return { count: rows.length };
            }
        },
        $connect: async () => { throw new Error('Real database connections are not allowed in these tests'); },
        $disconnect: async () => undefined
    };
    client.$transaction = async (cb: any, options?: any) => {
        mockDb.txOptions.push(options);
        // Roll back on failure, like a real transaction
        const snapshot = JSON.stringify({ orders: mockDb.orders, transactions: mockDb.transactions, history: mockDb.history, auditLogs: mockDb.auditLogs, returns: mockDb.returns });
        try {
            return await cb(client);
        } catch (error) {
            const s = JSON.parse(snapshot, (k, v) => (typeof v === 'string' && /^\d{4}-\d\d-\d\dT/.test(v) ? new Date(v) : v));
            Object.assign(mockDb, s);
            throw error;
        }
    };
    return client;
}

jest.mock('@prisma/client', () => ({
    ...jest.requireActual('@prisma/client'),
    PrismaClient: jest.fn(() => mockClient())
}));

jest.mock('../src/infra/payment/razorpay', () => ({
    razorpayInstance: {
        orders: { create: async () => { throw new Error('disabled in tests'); } },
        payments: { fetch: async () => { throw new Error('disabled in tests'); }, refund: (...args: any[]) => (mockRefund as any)(...args) }
    },
    verifyRazorpaySignature: () => false,
    verifyWebhookSignature: () => false
}));

jest.mock('../src/feat/email/service', () => ({
    emailService: new Proxy({}, { get: () => async () => ({ success: true, accepted: true }) })
}));
jest.mock('../src/shared/service/email.service', () => ({
    EmailService: new Proxy({}, { get: () => async () => undefined })
}));

const token = (id: string) => jwt.sign({ id }, process.env.JWT_SECRET as string);
const user = (id: string, role: string) => ({ id, email: `${id}@example.com`, name: id, role, status: 'active' });
const collect = (orderId: string, asUser: string, body: any = {}) =>
    request(app).post(`/api/payments/cod/${orderId}/collect`).set('Authorization', `Bearer ${token(asUser)}`).send(body);
const order = (id = 'order-1') => mockDb.orders.find((o: any) => o.id === id);
const codTxns = (orderId = 'order-1') => mockDb.transactions.filter((t: any) => t.orderId === orderId);

function seedOrder(overrides: any = {}) {
    const o = {
        id: 'order-1', orderNumber: 'ORD-1', vendorId: 'vendor-1', customerId: 'cust-1',
        paymentMethod: 'COD', paymentStatus: 'UNPAID', status: 'DELIVERED',
        totalAmount: 1180, platformFee: 100, vendorEarnings: 1080, refundedAmount: null,
        paymentIntentId: null, paidAt: null, deliveredAt: new Date(Date.now() - 2 * DAY), ...overrides
    };
    mockDb.orders.push(o);
    if (o.paymentMethod === 'COD' && overrides.withTransaction !== false) {
        mockDb.transactions.push({ id: `txn-${o.id}`, orderId: o.id, amount: o.totalAmount, status: 'PENDING', paymentMethod: 'COD', createdAt: new Date() });
    }
    delete (o as any).withTransaction;
    return o;
}

beforeEach(() => {
    Object.assign(mockDb, {
        users: [user('super-1', 'SUPER_ADMIN'), user('admin-fin', 'ADMIN'), user('admin-plain', 'ADMIN'), user('admin-none', 'ADMIN'),
            user('seller-1', 'SELLER'), user('seller-2', 'SELLER'), user('cust-1', 'CUSTOMER')],
        vendors: [{ id: 'vendor-1', ownerId: 'seller-1' }, { id: 'vendor-2', ownerId: 'seller-2' }],
        adminPermissions: [
            { adminId: 'admin-fin', canManageFinancials: true, canViewAllOrders: true },
            { adminId: 'admin-plain', canManageFinancials: false, canViewAllOrders: true, canIssueRefunds: true }
        ],
        orders: [], transactions: [], history: [], auditLogs: [], returns: [], log: [], txOptions: []
    });
    mockRefund.mockClear();
});

describe('COD order before collection', () => {
    it('a new COD order’s transaction starts PENDING (the order itself starts UNPAID)', async () => {
        const txn = await RazorpayService.handleCODPayment('order-9', 499);

        expect(txn).toMatchObject({ orderId: 'order-9', amount: 499, status: 'PENDING', paymentMethod: 'COD' });
    });

    it('a delivered COD order stays UNPAID and is not payable to the seller', async () => {
        seedOrder({ deliveredAt: new Date(Date.now() - 30 * DAY) });

        expect(order()).toMatchObject({ status: 'DELIVERED', paymentStatus: 'UNPAID', paidAt: null });
        expect(await PayoutService.getEligibleEarnings('vendor-1')).toBe(0);
    });
});

describe('POST /api/payments/cod/:orderId/collect', () => {
    it('a Super Admin records the collection: order and transaction PAID, paidAt set, history and audit written, in one transaction', async () => {
        seedOrder();

        const res = await collect('order-1', 'super-1');

        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ success: true, alreadyCollected: false });
        expect(order()).toMatchObject({ paymentStatus: 'PAID', status: 'DELIVERED' });
        expect(order().paidAt).toBeInstanceOf(Date);
        expect(codTxns()).toEqual([expect.objectContaining({ id: 'txn-order-1', status: 'PAID', amount: 1180 })]);
        expect(mockDb.history).toEqual([expect.objectContaining({ orderId: 'order-1', notes: expect.stringMatching(/Cash on Delivery payment of ₹1180\.00 collected/) })]);
        expect(mockDb.auditLogs).toEqual([expect.objectContaining({
            performedBy: 'super-1', performerRole: 'SUPER_ADMIN', action: 'COD_PAYMENT_COLLECTED', entity: 'Order', entityId: 'order-1'
        })]);
        expect(JSON.parse(mockDb.auditLogs[0].changes)).toEqual({ from: 'UNPAID', to: 'PAID', amount: 1180 });
        expect(mockDb.txOptions).toEqual([{ isolationLevel: 'ReadCommitted' }]);
    });

    it('an Admin with the financial-management permission can record it', async () => {
        seedOrder();

        expect((await collect('order-1', 'admin-fin')).status).toBe(200);
        expect(order().paymentStatus).toBe('PAID');
    });

    it.each([['admin-plain', 'an Admin without the financial-management permission'], ['admin-none', 'an Admin with no permissions at all']])(
        '%s (%s) cannot', async (asUser) => {
            seedOrder();

            const res = await collect('order-1', asUser);

            expect(res.status).toBe(403);
            expect(order()).toMatchObject({ paymentStatus: 'UNPAID', paidAt: null });
            expect(codTxns()[0].status).toBe('PENDING');
        });

    it.each([
        ['seller-1', 'the seller who owns the order'],
        ['seller-2', 'another seller'],
        ['cust-1', 'the customer']
    ])('%s (%s) cannot', async (asUser) => {
        seedOrder();

        const res = await collect('order-1', asUser);

        expect(res.status).toBe(403);
        expect(order().paymentStatus).toBe('UNPAID');
        expect(mockDb.auditLogs).toHaveLength(0);
    });

    it('requires authentication', async () => {
        seedOrder();
        expect((await request(app).post('/api/payments/cod/order-1/collect')).status).toBe(401);
    });

    it('is idempotent: a repeat changes nothing and says it was already collected', async () => {
        seedOrder();
        await collect('order-1', 'super-1');
        const paidAt = order().paidAt;

        const again = await collect('order-1', 'super-1');

        expect(again.status).toBe(200);
        expect(again.body.alreadyCollected).toBe(true);
        expect(order().paidAt).toBe(paidAt);
        expect(codTxns()).toHaveLength(1);
        expect(mockDb.auditLogs).toHaveLength(1);
        expect(mockDb.history).toHaveLength(1);
    });

    it('two confirmations at the same moment record one collection', async () => {
        seedOrder();

        const results = await Promise.all([collect('order-1', 'super-1'), collect('order-1', 'admin-fin')]);

        expect(results.map(r => r.status)).toEqual([200, 200]);
        expect(results.filter(r => r.body.alreadyCollected === false)).toHaveLength(1);
        expect(codTxns()).toEqual([expect.objectContaining({ status: 'PAID' })]);
        expect(mockDb.auditLogs).toHaveLength(1);
    });

    it('ignores any amount sent by the client and records the stored order total', async () => {
        seedOrder();

        await collect('order-1', 'super-1', { amount: 1, totalAmount: 1, paymentStatus: 'REFUNDED' });

        expect(order()).toMatchObject({ totalAmount: 1180, paymentStatus: 'PAID' });
        expect(codTxns()[0].amount).toBe(1180);
        expect(JSON.parse(mockDb.auditLogs[0].changes).amount).toBe(1180);
    });

    it.each([['online', 'PAID'], ['online', 'UNPAID']])('refuses a non-COD (%s, %s) order and changes nothing', async (paymentMethod, paymentStatus) => {
        seedOrder({ paymentMethod, paymentStatus, paymentIntentId: paymentStatus === 'PAID' ? 'pay_1' : null });

        const res = await collect('order-1', 'super-1');

        expect(res.status).toBe(400);
        expect(res.body.code).toBe('NOT_COD_ORDER');
        expect(order()).toMatchObject({ paymentMethod, paymentStatus });
        expect(mockDb.auditLogs).toHaveLength(0);
    });

    it.each(['PENDING', 'CONFIRMED', 'SHIPPED', 'OUT_FOR_DELIVERY', 'CANCELLED'])('refuses a COD order that is %s (not delivered)', async (status) => {
        seedOrder({ status, deliveredAt: null });

        const res = await collect('order-1', 'super-1');

        expect(res.status).toBe(409);
        expect(res.body.code).toBe('ORDER_NOT_DELIVERED');
        expect(order()).toMatchObject({ paymentStatus: 'UNPAID', paidAt: null });
        expect(codTxns()[0].status).toBe('PENDING');
    });

    it.each(['REFUND_PENDING', 'REFUNDED', 'FAILED'])('refuses an order whose payment is %s', async (paymentStatus) => {
        seedOrder({ paymentStatus });

        const res = await collect('order-1', 'super-1');

        expect(res.status).toBe(409);
        expect(res.body.code).toBe('PAYMENT_STATE_INVALID');
        expect(order().paymentStatus).toBe(paymentStatus);
    });

    it('an unknown order is a 404', async () => {
        expect((await collect('missing', 'super-1')).status).toBe(404);
    });

    it('refuses, and rolls everything back, when the COD transaction amount does not match the order total', async () => {
        seedOrder();
        codTxns()[0].amount = 999;

        const res = await collect('order-1', 'super-1');

        expect(res.status).toBe(409);
        expect(res.body.code).toBe('AMOUNT_MISMATCH');
        expect(order()).toMatchObject({ paymentStatus: 'UNPAID', paidAt: null });
        expect(codTxns()[0].status).toBe('PENDING');
        expect(mockDb.auditLogs).toHaveLength(0);
    });

    it('records one PAID transaction for the order total when an older COD order has none', async () => {
        seedOrder({ withTransaction: false });

        expect((await collect('order-1', 'super-1')).status).toBe(200);
        expect(codTxns()).toEqual([expect.objectContaining({ orderId: 'order-1', amount: 1180, status: 'PAID', paymentMethod: 'COD' })]);
    });

    it('refuses when a COD payment is already recorded on an unpaid order (manual reconciliation)', async () => {
        seedOrder();
        codTxns()[0].status = 'PAID';

        const res = await collect('order-1', 'super-1');

        expect(res.status).toBe(409);
        expect(res.body.code).toBe('RECONCILIATION_REQUIRED');
        expect(order().paymentStatus).toBe('UNPAID');
    });
});

describe('payouts after COD collection', () => {
    const NOW = new Date('2026-11-11T12:00:00Z');
    const collectOnOrder = (id: string) => RazorpayService.confirmCodCollection(id, { id: 'super-1', role: 'SUPER_ADMIN' });

    it('a COD order counts only once PAID, and only after the 7-day hold from delivery', async () => {
        seedOrder({ id: 'order-1', deliveredAt: new Date(NOW.getTime() - 3 * DAY) });
        seedOrder({ id: 'order-2', deliveredAt: new Date(NOW.getTime() - 8 * DAY), vendorEarnings: 500, totalAmount: 560 });

        expect(await PayoutService.getEligibleEarnings('vendor-1', undefined, NOW)).toBe(0);

        await collectOnOrder('order-1');
        await collectOnOrder('order-2');

        // order-1 is PAID but still inside the 7-day hold; order-2 is past it
        expect(await PayoutService.getEligibleEarnings('vendor-1', undefined, NOW)).toBe(500);
        expect(await PayoutService.getEligibleEarnings('vendor-1', undefined, new Date(NOW.getTime() + 5 * DAY))).toBe(1580);
    });

    it('an open return still blocks a collected COD order', async () => {
        seedOrder({ deliveredAt: new Date(NOW.getTime() - 10 * DAY) });
        await collectOnOrder('order-1');
        mockDb.returns.push({ id: 'ret-1', orderId: 'order-1', status: 'REQUESTED', refundAmount: 1180 });

        expect(await PayoutService.getEligibleEarnings('vendor-1', undefined, NOW)).toBe(0);
    });

    it('another seller’s collected COD order never counts for this seller', async () => {
        seedOrder({ vendorId: 'vendor-2', deliveredAt: new Date(NOW.getTime() - 10 * DAY) });
        await collectOnOrder('order-1');

        expect(await PayoutService.getEligibleEarnings('vendor-1', undefined, NOW)).toBe(0);
        expect(await PayoutService.getEligibleEarnings('vendor-2', undefined, NOW)).toBe(1080);
    });
});

describe('refunds for a collected COD order never go to Razorpay', () => {
    beforeEach(async () => {
        seedOrder();
        await RazorpayService.confirmCodCollection('order-1', { id: 'super-1', role: 'SUPER_ADMIN' });
    });

    it('an order refund is refused before anything changes', async () => {
        await expect(OrderService.refundOrder('order-1', 'super-1', 'SUPER_ADMIN', { reason: 'Customer returned it' }))
            .rejects.toMatchObject({ statusCode: 409, code: 'NO_PAYMENT_REFERENCE' });

        expect(mockRefund).not.toHaveBeenCalled();
        expect(order()).toMatchObject({ paymentStatus: 'PAID', status: 'DELIVERED' });
    });

    it('the HTTP refund endpoint is refused too', async () => {
        const res = await request(app).post('/api/payments/refund/order-1').set('Authorization', `Bearer ${token('super-1')}`).send({});

        expect(res.status).toBe(409);
        expect(mockRefund).not.toHaveBeenCalled();
        expect(order().paymentStatus).toBe('PAID');
    });

    it('a received return’s refund is refused and the return stays open (so the seller is not paid for it)', async () => {
        mockDb.returns.push({ id: 'ret-1', orderId: 'order-1', status: 'RECEIVED', refundAmount: 1180 });

        await expect(returnService.processRefund('ret-1')).rejects.toMatchObject({ statusCode: 409, code: 'NO_PAYMENT_REFERENCE' });

        expect(mockRefund).not.toHaveBeenCalled();
        expect(mockDb.returns[0].status).toBe('RECEIVED');
        expect(order().paymentStatus).toBe('PAID');
        expect(await PayoutService.getEligibleEarnings('vendor-1', undefined, new Date(Date.now() + 30 * DAY))).toBe(0);
    });
});
