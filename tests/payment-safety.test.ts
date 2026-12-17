/**
 * Payment safety tests (Phase 1 + safety-fix pass)
 *
 * Fully mocked: an in-memory fake replaces Prisma and the Razorpay client is stubbed,
 * so these tests never touch the database or the payment gateway.
 */
import request from 'supertest';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import app from '../src/core/app';
import { RazorpayService, RefundGatewayError } from '../src/feat/payment/razorpay.service';
import { OrderService } from '../src/feat/order/service';
import { returnService } from '../src/feat/return/service';
import { PermissionService } from '../src/feat/auth/permission.service';
import { findInsecurePaymentSecrets } from '../src/core/config/payment-secrets';

// ---------------------------------------------------------------------------
// In-memory fake database
// ---------------------------------------------------------------------------
const mockDb: any = {
    orders: [], transactions: [], webhookEvents: [], history: [], stock: {}, users: [], variants: [], sizes: [], returns: []
};
// Refund confirmation emails "sent" (EmailService is mocked)
const mockEmails: any[] = [];
// Optional behaviour of the refund-confirmation email (e.g. hang or fail); null = resolves at once
let mockEmailBehaviour: null | (() => Promise<void>) = null;
const mockSig = { payment: true, webhook: true };
// Gateway stub: tests replace `refund` to simulate Razorpay responses
const mockGateway: any = { refund: async () => { throw new Error('Real refunds are disabled in tests'); } };
// Test hooks to simulate concurrent changes and failures
const mockHooks: any = { afterOrderRead: null, failTransactionUpdate: false, rollback: false, txDepth: 0 };

function mockFieldMatch(value: any, cond: any): boolean {
    if (cond instanceof Date) {
        return value instanceof Date && value.getTime() === cond.getTime();
    }
    if (cond !== null && typeof cond === 'object' && !Array.isArray(cond)) {
        if ('contains' in cond) return typeof value === 'string' && value.includes(cond.contains);
        if ('in' in cond) return cond.in.includes(value);
        if ('notIn' in cond) return !cond.notIn.includes(value);
        if ('not' in cond) return value !== cond.not;
    }
    return value === cond;
}

function mockMatches(rec: any, where: any = {}): boolean {
    return Object.entries(where).every(([key, cond]) => {
        if (key === 'OR') {
            return (cond as any[]).some(sub => mockMatches(rec, sub));
        }
        if (key === 'order') {
            const order = mockDb.orders.find((o: any) => o.id === rec.orderId);
            return !!order && mockMatches(order, cond);
        }
        return mockFieldMatch(rec[key], cond);
    });
}

function mockApply(rec: any, data: any) {
    for (const [key, value] of Object.entries<any>(data)) {
        if (value && typeof value === 'object' && !(value instanceof Date) && 'increment' in value) {
            rec[key] = (rec[key] || 0) + value.increment;
        } else if (value !== undefined) {
            rec[key] = value;
        }
    }
    // Monotonic updatedAt, like @updatedAt
    const prev = rec.updatedAt instanceof Date ? rec.updatedAt.getTime() : 0;
    rec.updatedAt = new Date(Math.max(Date.now(), prev + 1));
}

function mockTable(name: string) {
    return {
        findUnique: async ({ where }: any) => {
            const rec = mockDb[name].find((r: any) => mockMatches(r, where));
            const copy = rec ? { ...rec } : null;
            if (name === 'orders' && mockHooks.afterOrderRead) {
                const hook = mockHooks.afterOrderRead;
                mockHooks.afterOrderRead = null;
                hook();
            }
            return copy;
        },
        findFirst: async ({ where }: any) => {
            const rec = mockDb[name].find((r: any) => mockMatches(r, where));
            return rec ? { ...rec } : null;
        },
        findMany: async ({ where }: any = {}) =>
            mockDb[name].filter((r: any) => mockMatches(r, where)).map((r: any) => ({ ...r })),
        updateMany: async ({ where, data }: any) => {
            if (name === 'transactions' && mockHooks.failTransactionUpdate) throw new Error('Database write failed');
            const recs = mockDb[name].filter((r: any) => mockMatches(r, where));
            recs.forEach((r: any) => mockApply(r, data));
            return { count: recs.length };
        },
        update: async ({ where, data }: any) => {
            const rec = mockDb[name].find((r: any) => mockMatches(r, where));
            if (!rec) throw new Error('Record not found');
            mockApply(rec, data);
            return { ...rec };
        }
    };
}

jest.mock('../src/infra/database/client', () => {
    const prisma: any = {
        user: { findUnique: async ({ where }: any) => mockDb.users.find((u: any) => u.id === where.id) || null },
        order: mockTable('orders'),
        paymentTransaction: mockTable('transactions'),
        orderStatusHistory: {
            create: async ({ data }: any) => { mockDb.history.push(data); return data; },
            findFirst: async ({ where }: any) => mockDb.history.find((h: any) => mockMatches(h, where)) || null
        },
        returnRequest: {
            ...mockTable('returns'),
            findUnique: async ({ where, include }: any) => {
                const rec = mockDb.returns.find((r: any) => mockMatches(r, where));
                if (!rec) return null;
                const copy: any = { ...rec };
                if (include?.order) {
                    const o = mockDb.orders.find((x: any) => x.id === rec.orderId);
                    copy.order = o ? { ...o, customer: mockDb.users.find((u: any) => u.id === o.customerId) || null } : null;
                }
                return copy;
            }
        },
        auditLog: { create: async () => ({}) },
        vendor: { findUnique: async ({ where }: any) => (mockDb.vendors || []).find((v: any) => mockMatches(v, where)) || null },
        product: {
            update: async ({ where, data }: any) => {
                mockDb.stock[where.id] = (mockDb.stock[where.id] || 0) + data.stock.increment;
                return {};
            }
        },
        productVariant: mockTable('variants'),
        productSize: mockTable('sizes'),
        webhookEvent: {
            ...mockTable('webhookEvents'),
            create: async ({ data }: any) => {
                if (mockDb.webhookEvents.some((e: any) => e.providerEventId === data.providerEventId)) {
                    throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
                }
                const rec = {
                    id: `we_${mockDb.webhookEvents.length + 1}`, processed: false, retryCount: 0, errorMessage: null,
                    ...data, updatedAt: new Date()
                };
                mockDb.webhookEvents.push(rec);
                return { ...rec };
            }
        }
    };
    // Optional rollback: restores the fake DB if the callback throws (enable per test;
    // not used with concurrent transactions, where a snapshot restore would be wrong)
    prisma.$transaction = async (cb: any) => {
        const snapshot = mockHooks.rollback ? JSON.parse(JSON.stringify(mockDb)) : null;
        mockHooks.txDepth++;
        try {
            return await cb(prisma);
        } catch (error) {
            if (snapshot) Object.keys(snapshot).forEach(k => { mockDb[k] = snapshot[k]; });
            throw error;
        } finally {
            mockHooks.txDepth--;
        }
    };
    return { prisma };
});

jest.mock('../src/infra/payment/razorpay', () => ({
    razorpayInstance: {
        orders: { create: async () => { throw new Error('Gateway disabled in tests'); } },
        payments: {
            refund: (...args: any[]) => mockGateway.refund(...args),
            fetch: (...args: any[]) => mockGateway.fetch(...args)
        }
    },
    verifyRazorpaySignature: () => mockSig.payment,
    verifyWebhookSignature: () => mockSig.webhook
}));

jest.mock('../src/feat/email/service', () => ({
    emailService: { sendOrderConfirmation: async () => undefined, sendPaymentSuccess: async () => undefined, sendEmail: async () => undefined }
}));

jest.mock('../src/shared/service/email.service', () => ({
    EmailService: {
        sendRefundConfirmation: (...args: any[]) => {
            mockEmails.push(args);
            return mockEmailBehaviour ? mockEmailBehaviour() : Promise.resolve();
        }
    }
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const CUSTOMER_ID = 'cust-1';
const OTHER_CUSTOMER_ID = 'cust-2';

const tokenFor = (id: string) => jwt.sign({ id }, process.env.JWT_SECRET as string);

function seedOrder(overrides: any) {
    mockDb.orders.push({
        status: 'PENDING',
        paymentStatus: 'UNPAID',
        totalAmount: 500,
        refundedAmount: null,
        paymentIntentId: null,
        vendorId: 'vendor-1',
        customerId: CUSTOMER_ID,
        items: [{ productId: 'prod-1', quantity: 2 }],
        ...overrides,
        orderNumber: `ORD-${overrides.id}`
    });
}

function seedTransaction(overrides: any = {}) {
    mockDb.transactions.push({
        id: 'txn-1',
        orderId: 'o1',
        razorpayOrderId: 'order_rzp_1',
        razorpayPaymentId: null,
        amount: 500,
        currency: 'INR',
        status: 'CREATED',
        metadata: null,
        ...overrides
    });
}

const order = (id: string) => mockDb.orders.find((o: any) => o.id === id);
const txn = (id = 'txn-1') => mockDb.transactions.find((t: any) => t.id === id);
const sizeRow = (id: string) => mockDb.sizes.find((s: any) => s.id === id);

const verify = (body: any, asUser = CUSTOMER_ID) =>
    request(app)
        .post('/api/payments/verify-payment')
        .set('Authorization', `Bearer ${tokenFor(asUser)}`)
        .send(body);

const validBody = (overrides: any = {}) => ({
    orderId: 'o1',
    razorpayOrderId: 'order_rzp_1',
    razorpayPaymentId: 'pay_1',
    razorpaySignature: 'valid-signature',
    ...overrides
});

const sendRawWebhook = (rawBody: string, eventId?: string) => {
    let req = request(app)
        .post('/api/webhook/razorpay')
        .set('Content-Type', 'application/json')
        .set('x-razorpay-signature', 'webhook-signature');
    if (eventId) req = req.set('x-razorpay-event-id', eventId);
    return req.send(rawBody);
};
const sendWebhook = (event: any, eventId?: string) => sendRawWebhook(JSON.stringify(event), eventId);

const capturedEvent = (paymentId = 'pay_1', razorpayOrderId = 'order_rzp_1', amount = 50000) => ({
    event: 'payment.captured',
    payload: { payment: { entity: { id: paymentId, order_id: razorpayOrderId, amount, currency: 'INR', status: 'captured', method: 'card' } } }
});

const refundEvent = (type: 'refund.processed' | 'refund.failed', overrides: any = {}) => ({
    event: type,
    payload: {
        refund: {
            entity: {
                id: 'rfnd_1',
                payment_id: 'pay_1',
                amount: 50000,
                status: type === 'refund.processed' ? 'processed' : 'failed',
                notes: { orderId: 'o1' },
                ...overrides
            }
        }
    }
});

const webhookEvent = (providerEventId: string) => mockDb.webhookEvents.find((e: any) => e.providerEventId === providerEventId);

beforeEach(() => {
    mockDb.orders = [];
    mockDb.transactions = [];
    mockDb.webhookEvents = [];
    mockDb.history = [];
    mockDb.stock = {};
    mockDb.variants = [];
    mockDb.sizes = [];
    mockDb.returns = [];
    mockDb.vendors = [];
    mockEmails.length = 0;
    mockEmailBehaviour = null;
    mockDb.users = [
        { id: CUSTOMER_ID, email: 'c1@example.com', name: 'Customer One', role: 'CUSTOMER', status: 'active', vendor: null },
        { id: OTHER_CUSTOMER_ID, email: 'c2@example.com', name: 'Customer Two', role: 'CUSTOMER', status: 'active', vendor: null }
    ];
    mockSig.payment = true;
    mockSig.webhook = true;
    mockGateway.refund = async () => { throw new Error('Real refunds are disabled in tests'); };
    // Default: Razorpay reports the payment captured for the expected order, amount and currency
    mockGateway.fetchCalls = 0;
    mockGateway.fetch = async (id: string) => {
        mockGateway.fetchCalls++;
        return { id, order_id: 'order_rzp_1', status: 'captured', amount: 50000, currency: 'INR' };
    };
    mockHooks.afterOrderRead = null;
    mockHooks.failTransactionUpdate = false;
    mockHooks.rollback = false;
});

// ---------------------------------------------------------------------------
// 1. Payment verification
// ---------------------------------------------------------------------------
describe('POST /api/payments/verify-payment', () => {
    it('marks the linked order PAID and CONFIRMED for a valid payment', async () => {
        seedOrder({ id: 'o1' });
        seedTransaction();

        const res = await verify(validBody());

        expect(res.status).toBe(200);
        expect(res.body.data.alreadyProcessed).toBe(false);
        expect(order('o1')).toMatchObject({ paymentStatus: 'PAID', status: 'CONFIRMED', paymentIntentId: 'pay_1' });
        expect(txn()).toMatchObject({ status: 'PAID', razorpayPaymentId: 'pay_1' });
        expect(mockDb.history).toHaveLength(1);
    });

    it('rejects a client orderId that is not linked to the Razorpay order', async () => {
        seedOrder({ id: 'o1' });
        seedOrder({ id: 'o-expensive', totalAmount: 99999 });
        seedTransaction();

        const res = await verify(validBody({ orderId: 'o-expensive' }));

        expect(res.status).toBe(400);
        expect(res.body.code).toBe('ORDER_MISMATCH');
        expect(order('o-expensive').paymentStatus).toBe('UNPAID');
        expect(order('o1').paymentStatus).toBe('UNPAID');
        expect(txn().status).toBe('CREATED');
    });

    it("rejects verification of another customer's order", async () => {
        seedOrder({ id: 'o1', customerId: OTHER_CUSTOMER_ID });
        seedTransaction();

        const res = await verify(validBody(), CUSTOMER_ID);

        expect(res.status).toBe(403);
        expect(res.body.code).toBe('NOT_ORDER_OWNER');
        expect(order('o1').paymentStatus).toBe('UNPAID');
        expect(txn().status).toBe('CREATED');
    });

    it('is idempotent when the same payment is verified again', async () => {
        seedOrder({ id: 'o1' });
        seedTransaction();

        const first = await verify(validBody());
        const second = await verify(validBody());

        expect(first.status).toBe(200);
        expect(second.status).toBe(200);
        expect(second.body.data.alreadyProcessed).toBe(true);
        expect(mockDb.history).toHaveLength(1);
        expect(order('o1').paymentStatus).toBe('PAID');
    });

    it('rejects a different payment for an already-paid transaction', async () => {
        seedOrder({ id: 'o1' });
        seedTransaction();
        await verify(validBody());

        const res = await verify(validBody({ razorpayPaymentId: 'pay_2' }));

        expect(res.status).toBe(409);
        expect(order('o1').paymentIntentId).toBe('pay_1');
    });

    it('marks every seller order in a multi-seller checkout PAID, using stored metadata', async () => {
        seedOrder({ id: 'o1', vendorId: 'vendor-1' });
        seedOrder({ id: 'o2', vendorId: 'vendor-2' });
        seedTransaction({ metadata: JSON.stringify({ otherOrderIds: ['o2'], itemsCount: 2 }) });

        // The client may reference the secondary order; it is cross-checked, not trusted
        const res = await verify(validBody({ orderId: 'o2' }));

        expect(res.status).toBe(200);
        expect(res.body.data.orderIds).toEqual(['o1', 'o2']);
        expect(order('o1')).toMatchObject({ paymentStatus: 'PAID', status: 'CONFIRMED' });
        expect(order('o2')).toMatchObject({ paymentStatus: 'PAID', status: 'CONFIRMED' });
        expect(mockDb.history).toHaveLength(2);
    });

    it('works without a client orderId (orders come from the transaction)', async () => {
        seedOrder({ id: 'o1' });
        seedTransaction();

        const res = await verify(validBody({ orderId: undefined }));

        expect(res.status).toBe(200);
        expect(order('o1').paymentStatus).toBe('PAID');
    });

    it('rejects when a linked seller order is missing', async () => {
        seedOrder({ id: 'o1' });
        seedTransaction({ metadata: JSON.stringify({ otherOrderIds: ['o-missing'] }) });

        const res = await verify(validBody());

        expect(res.status).toBe(409);
        expect(order('o1').paymentStatus).toBe('UNPAID');
    });

    it("rejects an invalid signature without altering another customer's transaction", async () => {
        seedOrder({ id: 'o1', customerId: OTHER_CUSTOMER_ID });
        seedTransaction();
        mockSig.payment = false;

        const res = await verify(validBody(), CUSTOMER_ID);

        expect(res.status).toBe(400);
        expect(txn().status).toBe('CREATED');
        expect(order('o1').paymentStatus).toBe('UNPAID');
    });

    it("records an invalid signature on the customer's own unsettled transaction", async () => {
        seedOrder({ id: 'o1' });
        seedTransaction();
        mockSig.payment = false;

        const res = await verify(validBody());

        expect(res.status).toBe(400);
        expect(txn().status).toBe('FAILED');
        expect(order('o1').paymentStatus).toBe('UNPAID');
    });

    // C3
    it('flags a payment captured for an already-cancelled order for refund reconciliation (no auto-refund)', async () => {
        seedOrder({ id: 'o1', status: 'CANCELLED', paymentStatus: 'UNPAID' });
        seedTransaction();
        const refundSpy = jest.spyOn(RazorpayService, 'initiateRefund');

        const res = await verify(validBody());

        expect(res.status).toBe(200);
        expect(order('o1')).toMatchObject({ status: 'CANCELLED', paymentStatus: 'REFUND_FAILED', paymentIntentId: 'pay_1' });
        expect(mockDb.history.some((h: any) => /captured after cancellation/.test(h.notes))).toBe(true);
        expect(refundSpy).not.toHaveBeenCalled();
    });

    it('in a multi-seller payment, confirms pending orders and flags a cancelled sibling', async () => {
        seedOrder({ id: 'o1' });
        seedOrder({ id: 'o2', status: 'CANCELLED' });
        seedTransaction({ metadata: JSON.stringify({ otherOrderIds: ['o2'] }) });

        const res = await verify(validBody());

        expect(res.status).toBe(200);
        expect(order('o1')).toMatchObject({ status: 'CONFIRMED', paymentStatus: 'PAID' });
        expect(order('o2')).toMatchObject({ status: 'CANCELLED', paymentStatus: 'REFUND_FAILED' });
    });
});

// ---------------------------------------------------------------------------
// 2. Webhooks
// ---------------------------------------------------------------------------
describe('POST /api/webhook/razorpay', () => {
    it('processes payment.captured and records the event as processed', async () => {
        seedOrder({ id: 'o1' });
        seedTransaction();

        const res = await sendWebhook(capturedEvent(), 'evt_1');

        expect(res.status).toBe(200);
        expect(order('o1')).toMatchObject({ paymentStatus: 'PAID', status: 'CONFIRMED' });
        expect(mockDb.webhookEvents).toHaveLength(1);
        expect(webhookEvent('evt_1')).toMatchObject({ processed: true, errorMessage: null });
    });

    it('ignores a duplicate delivery of an already-processed event', async () => {
        seedOrder({ id: 'o1' });
        seedTransaction();

        await sendWebhook(capturedEvent(), 'evt_1');
        const confirmSpy = jest.spyOn(RazorpayService, 'confirmPayment');
        const res = await sendWebhook(capturedEvent(), 'evt_1');

        expect(res.status).toBe(200);
        expect(res.body.duplicate).toBe(true);
        expect(confirmSpy).not.toHaveBeenCalled();
        expect(mockDb.history).toHaveLength(1);
    });

    it('does not let different events for the same payment collide (fallback key)', async () => {
        seedOrder({ id: 'o1' });
        seedTransaction();

        await sendWebhook(capturedEvent()); // no event-id header
        order('o1').status = 'CANCELLED';
        order('o1').paymentStatus = 'REFUND_PENDING';
        const res = await sendWebhook(refundEvent('refund.processed')); // no event-id header

        expect(res.status).toBe(200);
        expect(mockDb.webhookEvents).toHaveLength(2);
        expect(mockDb.webhookEvents[0].providerEventId).not.toBe(mockDb.webhookEvents[1].providerEventId);
        expect(mockDb.webhookEvents.every((e: any) => e.processed)).toBe(true);
        expect(order('o1').paymentStatus).toBe('REFUNDED');
    });

    it('returns 500 and records the error on a processing failure, then succeeds on redelivery', async () => {
        seedOrder({ id: 'o1' });
        seedTransaction();
        jest.spyOn(RazorpayService, 'confirmPayment').mockRejectedValueOnce(new Error('Database unavailable'));

        const failed = await sendWebhook(capturedEvent(), 'evt_retry');

        expect(failed.status).toBe(500);
        expect(webhookEvent('evt_retry')).toMatchObject({ processed: false, retryCount: 1, errorMessage: 'Database unavailable' });
        expect(order('o1').paymentStatus).toBe('UNPAID');

        const retried = await sendWebhook(capturedEvent(), 'evt_retry');

        expect(retried.status).toBe(200);
        expect(mockDb.webhookEvents).toHaveLength(1);
        expect(webhookEvent('evt_retry').processed).toBe(true);
        expect(order('o1').paymentStatus).toBe('PAID');
    });

    it('rejects an invalid webhook signature without recording the event', async () => {
        mockSig.webhook = false;

        const res = await sendWebhook(capturedEvent(), 'evt_bad');

        expect(res.status).toBe(400);
        expect(mockDb.webhookEvents).toHaveLength(0);
    });

    it('does not downgrade a paid transaction on a late payment.failed event', async () => {
        seedOrder({ id: 'o1' });
        seedTransaction();
        await verify(validBody());

        const res = await sendWebhook({
            event: 'payment.failed',
            payload: { payment: { entity: { id: 'pay_old', order_id: 'order_rzp_1', error_code: 'BAD_REQUEST_ERROR' } } }
        }, 'evt_failed');

        expect(res.status).toBe(200);
        expect(txn().status).toBe('PAID');
        expect(order('o1').paymentStatus).toBe('PAID');
    });

    it('client verification after the webhook already confirmed the payment is a no-op', async () => {
        seedOrder({ id: 'o1' });
        seedTransaction();
        await sendWebhook(capturedEvent(), 'evt_1');

        const res = await verify(validBody());

        expect(res.status).toBe(200);
        expect(res.body.data.alreadyProcessed).toBe(true);
        expect(mockDb.history).toHaveLength(1);
    });

    // P3 (no extra gateway call: the captured amount is in the webhook payload)
    it('does not mark the order paid when the captured amount does not match', async () => {
        seedOrder({ id: 'o1' });
        seedTransaction();

        const res = await sendWebhook(capturedEvent('pay_1', 'order_rzp_1', 100), 'evt_amount');

        expect(res.status).toBe(200);
        expect(order('o1').paymentStatus).toBe('UNPAID');
        expect(txn().status).toBe('CREATED');
        expect(webhookEvent('evt_amount').errorMessage).toMatch(/RECONCILIATION.*does not match/);
    });

    // P1
    describe('concurrent duplicate deliveries', () => {
        it('defers a duplicate while another delivery holds the processing lease', async () => {
            seedOrder({ id: 'o1' });
            seedTransaction();
            mockDb.webhookEvents.push({
                id: 'we_inflight', providerEventId: 'evt_inflight', processed: false,
                errorMessage: 'IN_PROGRESS', retryCount: 0, updatedAt: new Date()
            });
            const confirmSpy = jest.spyOn(RazorpayService, 'confirmPayment');

            const res = await sendWebhook(capturedEvent(), 'evt_inflight');

            expect(res.status).toBe(409);
            expect(confirmSpy).not.toHaveBeenCalled();
            expect(order('o1').paymentStatus).toBe('UNPAID');
        });

        it('takes over an event whose processing lease has expired', async () => {
            seedOrder({ id: 'o1' });
            seedTransaction();
            mockDb.webhookEvents.push({
                id: 'we_stale', providerEventId: 'evt_stale', processed: false,
                errorMessage: 'IN_PROGRESS', retryCount: 0, updatedAt: new Date(Date.now() - 10 * 60 * 1000)
            });

            const res = await sendWebhook(capturedEvent(), 'evt_stale');

            expect(res.status).toBe(200);
            expect(webhookEvent('evt_stale').processed).toBe(true);
            expect(order('o1').paymentStatus).toBe('PAID');
        });

        it('lets only one of two simultaneous redeliveries of a failed event process it', async () => {
            seedOrder({ id: 'o1' });
            seedTransaction();
            mockDb.webhookEvents.push({
                id: 'we_failed', providerEventId: 'evt_failed_before', processed: false,
                errorMessage: 'Database unavailable', retryCount: 1, updatedAt: new Date(Date.now() - 1000)
            });
            const confirmSpy = jest.spyOn(RazorpayService, 'confirmPayment');

            const [a, b] = await Promise.all([
                sendWebhook(capturedEvent(), 'evt_failed_before'),
                sendWebhook(capturedEvent(), 'evt_failed_before')
            ]);

            expect(confirmSpy).toHaveBeenCalledTimes(1);
            expect([a.status, b.status].sort()).toEqual(expect.arrayContaining([200]));
            expect([a.status, b.status].every(s => s === 200 || s === 409)).toBe(true);
            expect(mockDb.history).toHaveLength(1);
            expect(webhookEvent('evt_failed_before').processed).toBe(true);
        });
    });

    // P7
    describe('malformed signed payloads', () => {
        it('acknowledges and records invalid JSON without crashing', async () => {
            const res = await sendRawWebhook('{not json', 'evt_badjson');

            expect(res.status).toBe(200);
            expect(res.body.ignored).toBe('malformed');
            expect(webhookEvent('evt_badjson')).toMatchObject({ processed: true, errorMessage: 'MALFORMED_PAYLOAD' });
        });

        it('acknowledges an event missing its entity without changing data', async () => {
            seedOrder({ id: 'o1' });
            seedTransaction();

            const res = await sendWebhook({ event: 'payment.captured', payload: {} }, 'evt_noentity');

            expect(res.status).toBe(200);
            expect(webhookEvent('evt_noentity').errorMessage).toMatch(/MALFORMED_PAYLOAD/);
            expect(order('o1').paymentStatus).toBe('UNPAID');
        });

        it('rejects a payment.captured entity without an amount', async () => {
            seedOrder({ id: 'o1' });
            seedTransaction();

            const res = await sendWebhook({
                event: 'payment.captured',
                payload: { payment: { entity: { id: 'pay_1', order_id: 'order_rzp_1' } } }
            }, 'evt_noamount');

            expect(res.status).toBe(200);
            expect(webhookEvent('evt_noamount').errorMessage).toMatch(/MALFORMED_PAYLOAD/);
            expect(order('o1').paymentStatus).toBe('UNPAID');
        });
    });

    // Refund webhooks (P2)
    it('refund.processed only finalises an order awaiting refund and never double-counts', async () => {
        seedOrder({ id: 'o1', status: 'CANCELLED', paymentStatus: 'REFUND_PENDING', paymentIntentId: 'pay_1' });
        seedTransaction({ status: 'PAID', razorpayPaymentId: 'pay_1' });

        await sendWebhook(refundEvent('refund.processed'), 'evt_rf_1');
        await sendWebhook(refundEvent('refund.processed'), 'evt_rf_2'); // same refund, new event id

        expect(order('o1')).toMatchObject({ paymentStatus: 'REFUNDED', refundedAmount: 500 });
        expect(txn()).toMatchObject({ refundStatus: 'PROCESSED', refundId: 'rfnd_1' });
    });

    it('refund.failed moves a pending refund to REFUND_FAILED', async () => {
        seedOrder({ id: 'o1', status: 'CANCELLED', paymentStatus: 'REFUND_PENDING', paymentIntentId: 'pay_1' });
        seedTransaction({ status: 'PAID', razorpayPaymentId: 'pay_1' });

        const res = await sendWebhook(refundEvent('refund.failed'), 'evt_rf_fail');

        expect(res.status).toBe(200);
        expect(order('o1').paymentStatus).toBe('REFUND_FAILED');
        expect(order('o1').refundedAmount).toBeNull();
    });

    it('ignores a refund note that points at an order paid by a different payment', async () => {
        seedOrder({ id: 'o1', status: 'CANCELLED', paymentStatus: 'REFUND_PENDING', paymentIntentId: 'pay_1' });
        seedOrder({ id: 'o-other', status: 'CANCELLED', paymentStatus: 'REFUND_PENDING', paymentIntentId: 'pay_999' });
        seedTransaction({ status: 'PAID', razorpayPaymentId: 'pay_1' });

        await sendWebhook(refundEvent('refund.processed', { notes: { orderId: 'o-other' } }), 'evt_rf_spoof');

        expect(order('o-other').paymentStatus).toBe('REFUND_PENDING');
        // falls back to the single order of pay_1 whose remaining balance equals the refund
        expect(order('o1').paymentStatus).toBe('REFUNDED');
    });

    it('does not apply a refund larger than the remaining refundable balance', async () => {
        seedOrder({ id: 'o1', status: 'CANCELLED', paymentStatus: 'REFUND_PENDING', paymentIntentId: 'pay_1', totalAmount: 300 });
        seedTransaction({ status: 'PAID', razorpayPaymentId: 'pay_1' });

        const res = await sendWebhook(refundEvent('refund.processed', { amount: 80000 }), 'evt_rf_over');

        expect(res.status).toBe(200);
        expect(order('o1')).toMatchObject({ paymentStatus: 'REFUND_PENDING', refundedAmount: null });
        expect(webhookEvent('evt_rf_over').errorMessage).toMatch(/RECONCILIATION/);
    });

    it('without notes, never guesses between sibling orders awaiting refunds on one payment', async () => {
        seedOrder({ id: 'o1', status: 'CANCELLED', paymentStatus: 'REFUND_PENDING', paymentIntentId: 'pay_1', totalAmount: 500 });
        seedOrder({ id: 'o2', status: 'CANCELLED', paymentStatus: 'REFUND_PENDING', paymentIntentId: 'pay_1', totalAmount: 300 });
        seedTransaction({ status: 'PAID', razorpayPaymentId: 'pay_1' });

        const res = await sendWebhook(refundEvent('refund.processed', { amount: 30000, notes: {} }), 'evt_rf_sibling');

        expect(res.status).toBe(200);
        expect(order('o1').paymentStatus).toBe('REFUND_PENDING');
        expect(order('o2').paymentStatus).toBe('REFUND_PENDING');
        expect(webhookEvent('evt_rf_sibling').errorMessage).toMatch(/RECONCILIATION: .*cannot be matched safely/);
    });

    it('flags an unmatched refund for manual reconciliation instead of guessing', async () => {
        seedOrder({ id: 'o1', status: 'CANCELLED', paymentStatus: 'REFUND_PENDING', paymentIntentId: 'pay_1', totalAmount: 500 });
        seedOrder({ id: 'o2', status: 'CANCELLED', paymentStatus: 'REFUND_PENDING', paymentIntentId: 'pay_1', totalAmount: 300 });
        seedTransaction({ status: 'PAID', razorpayPaymentId: 'pay_1' });

        const res = await sendWebhook(refundEvent('refund.processed', { amount: 12345, notes: {} }), 'evt_rf_unmatched');

        expect(res.status).toBe(200);
        expect(order('o1').paymentStatus).toBe('REFUND_PENDING');
        expect(order('o2').paymentStatus).toBe('REFUND_PENDING');
        expect(webhookEvent('evt_rf_unmatched').errorMessage).toMatch(/RECONCILIATION: .*cannot be matched safely/);
    });

    it('flags an unexpected refund on a PAID order without changing it', async () => {
        seedOrder({ id: 'o1', status: 'CONFIRMED', paymentStatus: 'PAID', paymentIntentId: 'pay_1' });
        seedTransaction({ status: 'PAID', razorpayPaymentId: 'pay_1' });

        await sendWebhook(refundEvent('refund.processed'), 'evt_rf_unexpected');

        expect(order('o1').paymentStatus).toBe('PAID');
        expect(webhookEvent('evt_rf_unexpected').errorMessage).toMatch(/RECONCILIATION/);
    });
});

// ---------------------------------------------------------------------------
// 3. Refund initiation (C1) — gateway stubbed
// ---------------------------------------------------------------------------
describe('RazorpayService.initiateRefund', () => {
    it('sends paise and the order id note, and records the gateway-reported status', async () => {
        seedTransaction({ status: 'PAID', razorpayPaymentId: 'pay_1' });
        const calls: any[] = [];
        mockGateway.refund = async (...args: any[]) => { calls.push(args); return { id: 'rfnd_1', status: 'pending', amount: 50000 }; };

        const refund: any = await RazorpayService.initiateRefund('pay_1', 500, 'reason', { orderId: 'o1' });

        expect(calls[0][0]).toBe('pay_1');
        expect(calls[0][1]).toMatchObject({ amount: 50000, notes: { orderId: 'o1', reason: 'reason' } });
        expect(refund.status).toBe('pending');
        expect(txn()).toMatchObject({ refundId: 'rfnd_1', refundStatus: 'PENDING' });
    });

    it('throws RefundGatewayError only when the gateway call fails', async () => {
        mockGateway.refund = async () => { throw new Error('BAD_REQUEST_ERROR'); };

        await expect(RazorpayService.initiateRefund('pay_1', 500)).rejects.toBeInstanceOf(RefundGatewayError);
    });

    it('returns the accepted refund when only the database write fails', async () => {
        mockGateway.refund = async () => ({ id: 'rfnd_1', status: 'processed', amount: 50000 });
        mockHooks.failTransactionUpdate = true;

        const refund: any = await RazorpayService.initiateRefund('pay_1', 500);

        expect(refund).toMatchObject({ id: 'rfnd_1', status: 'processed' });
    });
});

// ---------------------------------------------------------------------------
// 4. Cancellation and refunds
// ---------------------------------------------------------------------------
describe('OrderService.cancelOrder', () => {
    const paidOrder = (extra: any = {}) =>
        seedOrder({ id: 'o1', status: 'CONFIRMED', paymentStatus: 'PAID', paymentIntentId: 'pay_1', ...extra });

    it('marks REFUNDED only when the gateway reports the refund as processed', async () => {
        paidOrder();
        const refundSpy = jest.spyOn(RazorpayService, 'initiateRefund')
            .mockResolvedValue({ id: 'rfnd_1', status: 'processed', amount: 50000 } as any);

        const result: any = await OrderService.cancelOrder('o1', CUSTOMER_ID, 'CUSTOMER', 'Changed mind');

        expect(refundSpy).toHaveBeenCalledTimes(1);
        expect(refundSpy).toHaveBeenCalledWith('pay_1', 500, expect.any(String), { orderId: 'o1' });
        expect(result).toMatchObject({ status: 'CANCELLED', paymentStatus: 'REFUNDED', refundedAmount: 500 });
        expect(mockDb.stock['prod-1']).toBe(2);
    });

    it('end-to-end with the real initiateRefund and a stubbed gateway response', async () => {
        paidOrder();
        seedTransaction({ status: 'PAID', razorpayPaymentId: 'pay_1' });
        mockGateway.refund = async () => ({ id: 'rfnd_9', status: 'processed', amount: 50000 });

        const result: any = await OrderService.cancelOrder('o1', CUSTOMER_ID, 'CUSTOMER');

        expect(result).toMatchObject({ status: 'CANCELLED', paymentStatus: 'REFUNDED', refundedAmount: 500 });
        expect(txn()).toMatchObject({ refundId: 'rfnd_9', refundStatus: 'PROCESSED' });
    });

    it('keeps REFUND_PENDING when the gateway has accepted but not processed the refund', async () => {
        paidOrder();
        jest.spyOn(RazorpayService, 'initiateRefund')
            .mockResolvedValue({ id: 'rfnd_1', status: 'pending', amount: 50000 } as any);

        const result: any = await OrderService.cancelOrder('o1', CUSTOMER_ID, 'CUSTOMER');

        expect(result).toMatchObject({ status: 'CANCELLED', paymentStatus: 'REFUND_PENDING', refundedAmount: null });
    });

    it('records REFUND_FAILED (not REFUNDED) when the gateway rejects the refund, keeping the cancellation', async () => {
        paidOrder();
        mockGateway.refund = async () => { throw new Error('gateway timeout'); };

        const result: any = await OrderService.cancelOrder('o1', CUSTOMER_ID, 'CUSTOMER');

        expect(result).toMatchObject({ status: 'CANCELLED', paymentStatus: 'REFUND_FAILED', refundedAmount: null });
        expect(mockDb.stock['prod-1']).toBe(2);
        expect(mockDb.history.some((h: any) => /Refund failed/.test(h.notes))).toBe(true);
    });

    // C1 + P4
    it('does not report a refund failure when the gateway accepted it but recording failed', async () => {
        paidOrder();
        mockGateway.refund = async () => ({ id: 'rfnd_1', status: 'processed', amount: 50000 });
        mockHooks.failTransactionUpdate = true;
        jest.spyOn(RazorpayService, 'applyRefundOutcome').mockRejectedValue(new Error('Database write failed'));

        const result: any = await OrderService.cancelOrder('o1', CUSTOMER_ID, 'CUSTOMER');

        // Recoverable: stays REFUND_PENDING for the refund webhook to reconcile; never REFUND_FAILED
        expect(result).toMatchObject({ status: 'CANCELLED', paymentStatus: 'REFUND_PENDING' });
    });

    it('refunds the remaining balance of a partially refunded order', async () => {
        paidOrder({ paymentStatus: 'PARTIALLY_REFUNDED', refundedAmount: 200 });
        const refundSpy = jest.spyOn(RazorpayService, 'initiateRefund')
            .mockResolvedValue({ id: 'rfnd_2', status: 'processed', amount: 30000 } as any);

        const result: any = await OrderService.cancelOrder('o1', CUSTOMER_ID, 'CUSTOMER');

        expect(refundSpy).toHaveBeenCalledWith('pay_1', 300, expect.any(String), { orderId: 'o1' });
        expect(result).toMatchObject({ paymentStatus: 'REFUNDED', refundedAmount: 500 });
    });

    it('refunds and restocks only once under concurrent cancellation', async () => {
        paidOrder();
        const refundSpy = jest.spyOn(RazorpayService, 'initiateRefund')
            .mockResolvedValue({ id: 'rfnd_1', status: 'processed', amount: 50000 } as any);

        const results = await Promise.allSettled([
            OrderService.cancelOrder('o1', CUSTOMER_ID, 'CUSTOMER'),
            OrderService.cancelOrder('o1', CUSTOMER_ID, 'CUSTOMER')
        ]);

        expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
        expect(results.filter(r => r.status === 'rejected')).toHaveLength(1);
        expect(refundSpy).toHaveBeenCalledTimes(1);
        expect(mockDb.stock['prod-1']).toBe(2);
    });

    it('does not request a refund again for an already-cancelled order', async () => {
        paidOrder();
        const refundSpy = jest.spyOn(RazorpayService, 'initiateRefund')
            .mockResolvedValue({ id: 'rfnd_1', status: 'processed', amount: 50000 } as any);

        await OrderService.cancelOrder('o1', CUSTOMER_ID, 'CUSTOMER');
        await expect(OrderService.cancelOrder('o1', CUSTOMER_ID, 'CUSTOMER')).rejects.toThrow(/Cannot cancel/);

        expect(refundSpy).toHaveBeenCalledTimes(1);
        expect(mockDb.stock['prod-1']).toBe(2);
    });

    // C4
    it('refuses to cancel a REFUNDED order and does not restock it again', async () => {
        seedOrder({ id: 'o1', status: 'REFUNDED', paymentStatus: 'REFUNDED', paymentIntentId: 'pay_1' });
        const refundSpy = jest.spyOn(RazorpayService, 'initiateRefund');

        await expect(OrderService.cancelOrder('o1', CUSTOMER_ID, 'CUSTOMER')).rejects.toThrow(/Cannot cancel/);

        expect(refundSpy).not.toHaveBeenCalled();
        expect(mockDb.stock['prod-1']).toBeUndefined();
    });

    it('fails safely if the payment is confirmed between reading and cancelling the order', async () => {
        seedOrder({ id: 'o1', status: 'PENDING', paymentStatus: 'UNPAID' });
        mockHooks.afterOrderRead = () => {
            order('o1').paymentStatus = 'PAID';
            order('o1').status = 'CONFIRMED';
        };
        const refundSpy = jest.spyOn(RazorpayService, 'initiateRefund');

        await expect(OrderService.cancelOrder('o1', CUSTOMER_ID, 'CUSTOMER')).rejects.toThrow(/updated concurrently/);

        expect(order('o1')).toMatchObject({ status: 'CONFIRMED', paymentStatus: 'PAID' });
        expect(refundSpy).not.toHaveBeenCalled();
        expect(mockDb.stock['prod-1']).toBeUndefined();
    });

    it('rolls back stock and status if the cancellation transaction fails', async () => {
        paidOrder({ items: [{ productId: 'prod-1', quantity: 2 }, { productId: 'prod-missing', quantity: 1, variantId: 'v-x', size: 'M' }] });
        mockHooks.rollback = true;
        jest.spyOn((OrderService as any), 'restoreItemStock')
            .mockImplementationOnce(async (tx: any, item: any) => {
                mockDb.stock[item.productId] = (mockDb.stock[item.productId] || 0) + item.quantity;
                return null;
            })
            .mockImplementationOnce(async () => { throw new Error('Database write failed'); });
        const refundSpy = jest.spyOn(RazorpayService, 'initiateRefund');

        await expect(OrderService.cancelOrder('o1', CUSTOMER_ID, 'CUSTOMER')).rejects.toThrow('Database write failed');

        expect(order('o1')).toMatchObject({ status: 'CONFIRMED', paymentStatus: 'PAID' });
        expect(mockDb.stock['prod-1']).toBeUndefined();
        expect(mockDb.history).toHaveLength(0);
        expect(refundSpy).not.toHaveBeenCalled();
    });

    it('does not request a refund for an unpaid (COD) order', async () => {
        seedOrder({ id: 'o1', status: 'CONFIRMED', paymentStatus: 'UNPAID', paymentMethod: 'COD' });
        const refundSpy = jest.spyOn(RazorpayService, 'initiateRefund');

        const result: any = await OrderService.cancelOrder('o1', CUSTOMER_ID, 'CUSTOMER');

        expect(refundSpy).not.toHaveBeenCalled();
        expect(result).toMatchObject({ status: 'CANCELLED', paymentStatus: 'UNPAID' });
    });

    it('flags REFUND_FAILED when a paid order has no gateway payment reference', async () => {
        seedOrder({ id: 'o1', status: 'CONFIRMED', paymentStatus: 'PAID', paymentIntentId: null });
        const refundSpy = jest.spyOn(RazorpayService, 'initiateRefund');

        const result: any = await OrderService.cancelOrder('o1', CUSTOMER_ID, 'CUSTOMER');

        expect(refundSpy).not.toHaveBeenCalled();
        expect(result.paymentStatus).toBe('REFUND_FAILED');
    });

    it("rejects cancelling another customer's order", async () => {
        seedOrder({ id: 'o1', status: 'CONFIRMED', paymentStatus: 'PAID', paymentIntentId: 'pay_1', customerId: OTHER_CUSTOMER_ID });
        const refundSpy = jest.spyOn(RazorpayService, 'initiateRefund');

        await expect(OrderService.cancelOrder('o1', CUSTOMER_ID, 'CUSTOMER')).rejects.toThrow('Unauthorized');
        expect(refundSpy).not.toHaveBeenCalled();
        expect(order('o1').status).toBe('CONFIRMED');
    });

    // C2
    describe('size/variant stock restoration', () => {
        beforeEach(() => {
            mockDb.variants = [{ id: 'v1', productId: 'prod-1', colorName: 'Red' }];
            mockDb.sizes = [
                { id: 's-red-m', variantId: 'v1', size: 'M', stock: 3 },
                { id: 's-red-l', variantId: 'v1', size: 'L', stock: 5 }
            ];
        });

        it('restores the exact size row using the stored variantId', async () => {
            seedOrder({ id: 'o1', status: 'CONFIRMED', items: [{ productId: 'prod-1', quantity: 2, variantId: 'v1', size: 'M' }] });

            await OrderService.cancelOrder('o1', CUSTOMER_ID, 'CUSTOMER');

            expect(sizeRow('s-red-m').stock).toBe(5);
            expect(sizeRow('s-red-l').stock).toBe(5);
            expect(mockDb.stock['prod-1']).toBe(2);
        });

        it('restores the size row located by colour when no variantId was stored', async () => {
            seedOrder({ id: 'o1', status: 'CONFIRMED', items: [{ productId: 'prod-1', quantity: 1, variantId: null, color: 'Red', size: 'L' }] });

            await OrderService.cancelOrder('o1', CUSTOMER_ID, 'CUSTOMER');

            expect(sizeRow('s-red-l').stock).toBe(6);
            expect(sizeRow('s-red-m').stock).toBe(3);
        });

        it('does not touch size stock for items ordered without a size', async () => {
            seedOrder({ id: 'o1', status: 'CONFIRMED', items: [{ productId: 'prod-1', quantity: 1, variantId: 'v1', size: null }] });

            await OrderService.cancelOrder('o1', CUSTOMER_ID, 'CUSTOMER');

            expect(sizeRow('s-red-m').stock).toBe(3);
            expect(sizeRow('s-red-l').stock).toBe(5);
            expect(mockDb.stock['prod-1']).toBe(1);
        });

        it('still cancels and records a note when the size row no longer exists', async () => {
            seedOrder({ id: 'o1', status: 'CONFIRMED', items: [{ productId: 'prod-1', quantity: 1, variantId: 'v1', size: 'XXL' }] });

            const result: any = await OrderService.cancelOrder('o1', CUSTOMER_ID, 'CUSTOMER');

            expect(result.status).toBe('CANCELLED');
            expect(mockDb.history.some((h: any) => /Size stock not restored/.test(h.notes))).toBe(true);
        });
    });
});

// ---------------------------------------------------------------------------
// 5. Signature comparison (P6) — real implementation
// ---------------------------------------------------------------------------
describe('signature verification (real implementation)', () => {
    const actual = jest.requireActual('../src/infra/payment/razorpay');
    const { config } = jest.requireActual('../src/core/config/env');

    it('safeSignatureEqual compares in constant time and rejects length mismatches safely', () => {
        expect(actual.safeSignatureEqual('abcd', 'abcd')).toBe(true);
        expect(actual.safeSignatureEqual('abcd', 'abce')).toBe(false);
        expect(actual.safeSignatureEqual('abcd', 'abc')).toBe(false);
        expect(actual.safeSignatureEqual('abcd', '')).toBe(false);
        expect(actual.safeSignatureEqual('abcd', undefined)).toBe(false);
        expect(actual.safeSignatureEqual('abcd', 12345)).toBe(false);
    });

    it('verifyRazorpaySignature accepts the correct HMAC and rejects tampered or short ones', () => {
        const good = crypto.createHmac('sha256', config.razorpay.keySecret).update('order_1|pay_1').digest('hex');

        expect(actual.verifyRazorpaySignature('order_1', 'pay_1', good)).toBe(true);
        expect(actual.verifyRazorpaySignature('order_1', 'pay_2', good)).toBe(false);
        expect(actual.verifyRazorpaySignature('order_1', 'pay_1', good.slice(0, 10))).toBe(false);
    });

    it('verifyWebhookSignature rejects a wrong-length signature without throwing', () => {
        expect(() => actual.verifyWebhookSignature('{"a":1}', 'short')).not.toThrow();
        expect(actual.verifyWebhookSignature('{"a":1}', 'short')).toBe(false);
    });
});

// ===========================================================================
// Phase 1b — every refund path
// ===========================================================================
const SUPER_ADMIN_ID = 'admin-1';

/** Gateway stub that records calls and whether a DB transaction was open at the time */
function stubGateway(response: any | ((n: number) => any)) {
    const calls: any[] = [];
    mockGateway.refund = async (...args: any[]) => {
        calls.push({ args, txDepth: mockHooks.txDepth, orderStatus: order('o1')?.paymentStatus });
        const r = typeof response === 'function' ? response(calls.length) : response;
        if (r instanceof Error) throw r;
        return r;
    };
    return calls;
}

function seedReturn(overrides: any) {
    // A refund needs the seller's receipt confirmation (RECEIVED); APPROVED alone is not enough
    mockDb.returns.push({ status: 'RECEIVED', refundAmount: 200, reason: 'Damaged', customerId: CUSTOMER_ID, ...overrides });
}
const ret = (id: string) => mockDb.returns.find((r: any) => r.id === id);

describe('Phase 1b: OrderService.refundOrder (admin/vendor refunds)', () => {
    beforeEach(() => {
        mockDb.users.push({ id: SUPER_ADMIN_ID, email: 'admin@example.com', name: 'Admin', role: 'SUPER_ADMIN', status: 'active', vendor: null });
    });
    const paid = (extra: any = {}) =>
        seedOrder({ id: 'o1', status: 'DELIVERED', paymentStatus: 'PAID', paymentIntentId: 'pay_1', ...extra });

    it('claims the order first, calls the gateway outside any DB transaction, and marks REFUNDED only when processed', async () => {
        paid();
        const calls = stubGateway({ id: 'rfnd_a', status: 'processed', amount: 50000 });

        const { order: result, refund } = await OrderService.refundOrder('o1', SUPER_ADMIN_ID, 'SUPER_ADMIN', { reason: 'Damaged' });

        expect(calls).toHaveLength(1);
        expect(calls[0].txDepth).toBe(0);
        expect(calls[0].orderStatus).toBe('REFUND_PENDING');
        expect(calls[0].args[1]).toMatchObject({ amount: 50000, notes: { orderId: 'o1' } });
        expect(refund.outcome).toBe('processed');
        expect(result).toMatchObject({ paymentStatus: 'REFUNDED', refundedAmount: 500, status: 'CANCELLED' });
    });

    it('keeps REFUND_PENDING (not REFUNDED) when the gateway refund is pending', async () => {
        paid();
        stubGateway({ id: 'rfnd_a', status: 'pending', amount: 50000 });

        const { order: result, refund } = await OrderService.refundOrder('o1', SUPER_ADMIN_ID, 'SUPER_ADMIN', {});

        expect(refund.outcome).toBe('pending');
        expect(result).toMatchObject({ paymentStatus: 'REFUND_PENDING', refundedAmount: null });
    });

    it('records REFUND_FAILED with reconciliation guidance when the gateway call fails or times out', async () => {
        paid();
        stubGateway(new Error('ETIMEDOUT'));

        const { order: result, refund } = await OrderService.refundOrder('o1', SUPER_ADMIN_ID, 'SUPER_ADMIN', {});

        expect(refund.outcome).toBe('failed');
        expect(result).toMatchObject({ paymentStatus: 'REFUND_FAILED', refundedAmount: null });
        expect(mockDb.history.some((h: any) => /Razorpay Dashboard/.test(h.notes))).toBe(true);
    });

    it('rejects an order without a gateway payment reference and leaves it unchanged', async () => {
        paid({ paymentIntentId: null });
        const calls = stubGateway({ id: 'x', status: 'processed', amount: 50000 });

        await expect(OrderService.refundOrder('o1', SUPER_ADMIN_ID, 'SUPER_ADMIN', {}))
            .rejects.toMatchObject({ statusCode: 409, code: 'NO_PAYMENT_REFERENCE' });

        expect(calls).toHaveLength(0);
        expect(order('o1')).toMatchObject({ paymentStatus: 'PAID', status: 'DELIVERED', refundedAmount: null });
    });

    it('supports partial refunds and accumulates the refunded amount', async () => {
        paid();
        stubGateway((n: number) => ({ id: `rfnd_${n}`, status: 'processed', amount: n === 1 ? 20000 : 30000 }));

        const first = await OrderService.refundOrder('o1', SUPER_ADMIN_ID, 'SUPER_ADMIN', { amount: 200 });
        expect(first.order).toMatchObject({ paymentStatus: 'PARTIALLY_REFUNDED', refundedAmount: 200, status: 'DELIVERED' });

        const second = await OrderService.refundOrder('o1', SUPER_ADMIN_ID, 'SUPER_ADMIN', { amount: 300 });
        expect(second.order).toMatchObject({ paymentStatus: 'REFUNDED', refundedAmount: 500 });
    });

    it('rejects an amount above the remaining refundable balance without calling the gateway', async () => {
        paid({ paymentStatus: 'PARTIALLY_REFUNDED', refundedAmount: 400 });
        const calls = stubGateway({ id: 'x', status: 'processed', amount: 20000 });

        await expect(OrderService.refundOrder('o1', SUPER_ADMIN_ID, 'SUPER_ADMIN', { amount: 200 }))
            .rejects.toMatchObject({ statusCode: 400, code: 'AMOUNT_EXCEEDS_BALANCE' });

        expect(calls).toHaveLength(0);
        expect(order('o1')).toMatchObject({ paymentStatus: 'PARTIALLY_REFUNDED', refundedAmount: 400 });
    });

    it('lets only one of two concurrent refund requests reach the gateway', async () => {
        paid();
        const calls = stubGateway({ id: 'rfnd_a', status: 'processed', amount: 50000 });

        const results = await Promise.allSettled([
            OrderService.refundOrder('o1', SUPER_ADMIN_ID, 'SUPER_ADMIN', {}),
            OrderService.refundOrder('o1', SUPER_ADMIN_ID, 'SUPER_ADMIN', {})
        ]);

        expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
        expect(results.filter(r => r.status === 'rejected')).toHaveLength(1);
        expect(calls).toHaveLength(1);
        expect(order('o1')).toMatchObject({ paymentStatus: 'REFUNDED', refundedAmount: 500 });
    });

    it.each(['REFUND_PENDING', 'REFUND_FAILED'])('refuses a new refund while the order is %s (no automatic retry)', async (state) => {
        paid({ paymentStatus: state });
        const calls = stubGateway({ id: 'x', status: 'processed', amount: 50000 });

        await expect(OrderService.refundOrder('o1', SUPER_ADMIN_ID, 'SUPER_ADMIN', {})).rejects.toMatchObject({ statusCode: 409 });
        expect(calls).toHaveLength(0);
    });

    it('restores inventory (including the exact size row) once for a full refund when requested', async () => {
        mockDb.variants = [{ id: 'v1', productId: 'prod-1', colorName: 'Red' }];
        mockDb.sizes = [{ id: 's-m', variantId: 'v1', size: 'M', stock: 1 }];
        paid({ status: 'CONFIRMED', items: [{ productId: 'prod-1', quantity: 2, variantId: 'v1', size: 'M' }] });
        stubGateway({ id: 'rfnd_a', status: 'processed', amount: 50000 });

        await OrderService.refundOrder('o1', SUPER_ADMIN_ID, 'SUPER_ADMIN', { restoreInventory: true });

        expect(mockDb.stock['prod-1']).toBe(2);
        expect(sizeRow('s-m').stock).toBe(3);
    });

    describe('HTTP responses never report an unconfirmed refund as done', () => {
        const adminToken = () => tokenFor(SUPER_ADMIN_ID);

        it('POST /api/payments/refund/:orderId (previously DB-only) now goes through the gateway: processed -> 200', async () => {
            paid();
            const calls = stubGateway({ id: 'rfnd_a', status: 'processed', amount: 50000 });

            const res = await request(app).post('/api/payments/refund/o1').set('Authorization', `Bearer ${adminToken()}`).send({});

            expect(res.status).toBe(200);
            expect(res.body).toMatchObject({ success: true, confirmed: true, refundStatus: 'PROCESSED' });
            expect(calls).toHaveLength(1);
            expect(order('o1').paymentStatus).toBe('REFUNDED');
        });

        it('POST /api/payments/refund/:orderId pending -> 202, not confirmed, order not REFUNDED', async () => {
            paid();
            stubGateway({ id: 'rfnd_a', status: 'pending', amount: 50000 });

            const res = await request(app).post('/api/payments/refund/o1').set('Authorization', `Bearer ${adminToken()}`).send({});

            expect(res.status).toBe(202);
            expect(res.body).toMatchObject({ confirmed: false, refundStatus: 'PENDING' });
            expect(order('o1').paymentStatus).toBe('REFUND_PENDING');
        });

        it('POST /api/payments/refund/:orderId is forbidden for customers', async () => {
            paid();
            const calls = stubGateway({ id: 'x', status: 'processed', amount: 50000 });

            const res = await request(app).post('/api/payments/refund/o1').set('Authorization', `Bearer ${tokenFor(CUSTOMER_ID)}`).send({});

            expect(res.status).toBe(403);
            expect(calls).toHaveLength(0);
            expect(order('o1').paymentStatus).toBe('PAID');
        });

        it('PATCH /api/orders/:id/refund gateway failure -> 502, success false', async () => {
            paid();
            stubGateway(new Error('BAD_REQUEST_ERROR'));

            const res = await request(app).patch('/api/orders/o1/refund').set('Authorization', `Bearer ${adminToken()}`).send({});

            expect(res.status).toBe(502);
            expect(res.body).toMatchObject({ success: false, confirmed: false, refundStatus: 'FAILED' });
            expect(order('o1').paymentStatus).toBe('REFUND_FAILED');
        });

        it('PATCH /api/orders/:id/refund without a payment reference -> 409, unchanged', async () => {
            paid({ paymentIntentId: null });

            const res = await request(app).patch('/api/orders/o1/refund').set('Authorization', `Bearer ${adminToken()}`).send({});

            expect(res.status).toBe(409);
            expect(order('o1').paymentStatus).toBe('PAID');
        });
    });
});

describe('Phase 1b: ReturnService.processRefund', () => {
    const paidOrder = (extra: any = {}) =>
        seedOrder({ id: 'o1', status: 'DELIVERED', paymentStatus: 'PAID', paymentIntentId: 'pay_1', ...extra });

    it('processed: marks the return REFUNDED and accumulates the order refund (partial return)', async () => {
        paidOrder({ paymentStatus: 'PARTIALLY_REFUNDED', refundedAmount: 100 });
        seedReturn({ id: 'r1', orderId: 'o1', refundAmount: 200 });
        const calls = stubGateway({ id: 'rfnd_r', status: 'processed', amount: 20000 });

        const result = await returnService.processRefund('r1');

        expect(result.refund.outcome).toBe('processed');
        expect(calls[0].txDepth).toBe(0);
        expect(calls[0].args[1]).toMatchObject({ notes: { orderId: 'o1', returnId: 'r1' } });
        expect(ret('r1').status).toBe('REFUNDED');
        // Partial return: the order is not fully refunded, so its status is NOT set to REFUNDED
        expect(order('o1')).toMatchObject({ paymentStatus: 'PARTIALLY_REFUNDED', refundedAmount: 300, status: 'DELIVERED' });
        expect(mockDb.history.some((h: any) => /Partial return refund completed/.test(h.notes))).toBe(true);
        expect(mockEmails).toHaveLength(1);
    });

    it('pending: return and order stay REFUND_PENDING until the webhook confirms, then finalise exactly once', async () => {
        paidOrder();
        seedReturn({ id: 'r1', orderId: 'o1', refundAmount: 200 });
        seedTransaction({ status: 'PAID', razorpayPaymentId: 'pay_1' });
        stubGateway({ id: 'rfnd_r', status: 'pending', amount: 20000 });

        await returnService.processRefund('r1');

        expect(ret('r1').status).toBe('REFUND_PENDING');
        expect(order('o1').paymentStatus).toBe('REFUND_PENDING');
        expect(mockEmails).toHaveLength(0);

        const event = refundEvent('refund.processed', { id: 'rfnd_r', amount: 20000, notes: { orderId: 'o1', returnId: 'r1' } });
        await sendWebhook(event, 'evt_ret_1');
        await sendWebhook(event, 'evt_ret_2'); // same refund delivered again under a new event id

        expect(ret('r1').status).toBe('REFUNDED');
        expect(order('o1')).toMatchObject({ paymentStatus: 'PARTIALLY_REFUNDED', refundedAmount: 200, status: 'DELIVERED' });
        expect(mockEmails).toHaveLength(1);
        expect(webhookEvent('evt_ret_2').errorMessage).toBeNull();
    });

    it('failed: return and order are flagged REFUND_FAILED and nothing is marked refunded', async () => {
        paidOrder();
        seedReturn({ id: 'r1', orderId: 'o1' });
        stubGateway(new Error('gateway timeout'));

        const result = await returnService.processRefund('r1');

        expect(result.refund.outcome).toBe('failed');
        expect(ret('r1').status).toBe('REFUND_FAILED');
        expect(order('o1')).toMatchObject({ paymentStatus: 'REFUND_FAILED', refundedAmount: null, status: 'DELIVERED' });
        expect(mockEmails).toHaveLength(0);
    });

    it('works for a secondary seller order of a multi-seller payment (uses the order payment reference)', async () => {
        seedOrder({ id: 'o2', status: 'DELIVERED', paymentStatus: 'PAID', paymentIntentId: 'pay_1', totalAmount: 300 });
        seedReturn({ id: 'r2', orderId: 'o2', refundAmount: 300 });
        const calls = stubGateway({ id: 'rfnd_s', status: 'processed', amount: 30000 });

        await returnService.processRefund('r2');

        expect(calls[0].args[0]).toBe('pay_1');
        expect(ret('r2').status).toBe('REFUNDED');
        expect(order('o2')).toMatchObject({ paymentStatus: 'REFUNDED', refundedAmount: 300 });
    });

    it('rejects a return that is not approved, without calling the gateway', async () => {
        paidOrder();
        seedReturn({ id: 'r1', orderId: 'o1', status: 'REQUESTED' });
        const calls = stubGateway({ id: 'x', status: 'processed', amount: 20000 });

        await expect(returnService.processRefund('r1')).rejects.toMatchObject({ code: 'RETURN_NOT_APPROVED' });
        expect(calls).toHaveLength(0);
    });

    it('rejects a missing payment reference and a refund above the remaining balance', async () => {
        paidOrder({ paymentIntentId: null });
        seedReturn({ id: 'r1', orderId: 'o1' });
        await expect(returnService.processRefund('r1')).rejects.toMatchObject({ code: 'NO_PAYMENT_REFERENCE' });

        mockDb.orders = [];
        mockDb.returns = [];
        paidOrder({ paymentStatus: 'PARTIALLY_REFUNDED', refundedAmount: 450 });
        seedReturn({ id: 'r1', orderId: 'o1', refundAmount: 200 });
        await expect(returnService.processRefund('r1')).rejects.toMatchObject({ code: 'AMOUNT_EXCEEDS_BALANCE' });
        expect(ret('r1').status).toBe('RECEIVED');
    });

    it('lets only one of two concurrent return refunds reach the gateway', async () => {
        paidOrder();
        seedReturn({ id: 'r1', orderId: 'o1' });
        const calls = stubGateway({ id: 'rfnd_r', status: 'processed', amount: 20000 });

        const results = await Promise.allSettled([returnService.processRefund('r1'), returnService.processRefund('r1')]);

        expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
        expect(calls).toHaveLength(1);
        expect(order('o1').refundedAmount).toBe(200);
    });

    it('refund.failed webhook for a pending return refund marks the return REFUND_FAILED', async () => {
        paidOrder();
        seedReturn({ id: 'r1', orderId: 'o1' });
        seedTransaction({ status: 'PAID', razorpayPaymentId: 'pay_1' });
        stubGateway({ id: 'rfnd_r', status: 'pending', amount: 20000 });
        await returnService.processRefund('r1');

        await sendWebhook(refundEvent('refund.failed', { id: 'rfnd_r', amount: 20000, notes: { orderId: 'o1', returnId: 'r1' } }), 'evt_ret_fail');

        expect(ret('r1').status).toBe('REFUND_FAILED');
        expect(order('o1').paymentStatus).toBe('REFUND_FAILED');
    });

    describe('refund-confirmation email never blocks or reverses a processed refund', () => {
        it('a hanging email does not delay the refund result (no retry, one gateway call)', async () => {
            paidOrder();
            seedReturn({ id: 'r1', orderId: 'o1', refundAmount: 500 });
            const calls = stubGateway({ id: 'rfnd_r', status: 'processed', amount: 50000 });
            // Simulates an unreachable SMTP server: the send never settles
            mockEmailBehaviour = () => new Promise<void>(() => undefined);

            const outcome = await Promise.race([
                returnService.processRefund('r1').then(r => r.refund.outcome),
                new Promise(resolve => setTimeout(() => resolve('blocked by email'), 1000))
            ]);

            expect(outcome).toBe('processed');
            expect(calls).toHaveLength(1);
            expect(mockEmails).toHaveLength(1); // the send was started, just not awaited
            expect(ret('r1').status).toBe('REFUNDED');
            expect(order('o1')).toMatchObject({ paymentStatus: 'REFUNDED', refundedAmount: 500, status: 'REFUNDED' });
        });

        it('a failing email is logged and the refund stays REFUNDED', async () => {
            paidOrder();
            seedReturn({ id: 'r1', orderId: 'o1', refundAmount: 500 });
            const calls = stubGateway({ id: 'rfnd_r', status: 'processed', amount: 50000 });
            mockEmailBehaviour = () => Promise.reject(new Error('Connection timeout'));
            const errorLog = jest.spyOn(console, 'error').mockImplementation(() => undefined);

            const result = await returnService.processRefund('r1');
            await new Promise(resolve => setImmediate(resolve)); // let the background send settle

            expect(result.refund.outcome).toBe('processed');
            expect(calls).toHaveLength(1);
            expect(ret('r1').status).toBe('REFUNDED');
            expect(order('o1')).toMatchObject({ paymentStatus: 'REFUNDED', refundedAmount: 500 });
            expect(errorLog.mock.calls.some(c => /Refund email failed for return r1/.test(String(c[0])))).toBe(true);
        });

        it('POST /api/returns/:id/refund answers 200 while the email is still hanging', async () => {
            mockDb.users.push({ id: SUPER_ADMIN_ID, email: 'admin@example.com', name: 'Admin', role: 'SUPER_ADMIN', status: 'active', vendor: null });
            paidOrder();
            seedReturn({ id: 'r1', orderId: 'o1', refundAmount: 500 });
            const calls = stubGateway({ id: 'rfnd_r', status: 'processed', amount: 50000 });
            mockEmailBehaviour = () => new Promise<void>(() => undefined);

            const res = await request(app)
                .post('/api/returns/r1/refund')
                .set('Authorization', `Bearer ${tokenFor(SUPER_ADMIN_ID)}`)
                .timeout(3000);

            expect(res.status).toBe(200);
            expect(res.body).toMatchObject({ success: true, refundStatus: 'PROCESSED', confirmed: true });
            expect(calls).toHaveLength(1);
            expect(ret('r1').status).toBe('REFUNDED');
        });
    });
});

describe('Phase 1b: order status transitions', () => {
    it('blocks setting REFUNDED without a confirmed refund', async () => {
        seedOrder({ id: 'o1', status: 'DELIVERED', paymentStatus: 'PAID' });

        await expect(OrderService.updateOrderStatus('o1', 'REFUNDED' as any, { userId: SUPER_ADMIN_ID, role: 'SUPER_ADMIN' }))
            .rejects.toThrow(/Invalid status transition/);
        expect(order('o1').status).toBe('DELIVERED');
    });

    it('allows REFUNDED once the refund is confirmed', async () => {
        seedOrder({ id: 'o1', status: 'DELIVERED', paymentStatus: 'REFUNDED' });

        await OrderService.updateOrderStatus('o1', 'REFUNDED' as any, { userId: SUPER_ADMIN_ID, role: 'SUPER_ADMIN' });

        expect(order('o1').status).toBe('REFUNDED');
    });

    it('keeps normal fulfilment transitions working', async () => {
        seedOrder({ id: 'o1', status: 'CONFIRMED', paymentStatus: 'PAID' });

        await OrderService.updateOrderStatus('o1', 'PACKED' as any, { userId: SUPER_ADMIN_ID, role: 'SUPER_ADMIN' });

        expect(order('o1').status).toBe('PACKED');
    });

    it('refuses to cancel an order whose refund is pending (remaining balance would be left unrefunded)', async () => {
        seedOrder({ id: 'o1', status: 'CONFIRMED', paymentStatus: 'REFUND_PENDING', paymentIntentId: 'pay_1' });
        const refundSpy = jest.spyOn(RazorpayService, 'initiateRefund');

        await expect(OrderService.cancelOrder('o1', CUSTOMER_ID, 'CUSTOMER')).rejects.toThrow(/refund for this order is in progress/);
        expect(refundSpy).not.toHaveBeenCalled();
        expect(mockDb.stock['prod-1']).toBeUndefined();
    });
});

describe('Phase 1b: refund webhook reconciliation', () => {
    it('flags (does not ignore) a genuine additional refund on a partially refunded order', async () => {
        seedOrder({ id: 'o1', status: 'DELIVERED', paymentStatus: 'PARTIALLY_REFUNDED', refundedAmount: 200, paymentIntentId: 'pay_1' });
        mockDb.history.push({ orderId: 'o1', status: 'DELIVERED', notes: 'Refund processed (rfnd_1): ₹200' });
        seedTransaction({ status: 'PAID', razorpayPaymentId: 'pay_1' });

        await sendWebhook(refundEvent('refund.processed', { id: 'rfnd_2', amount: 30000, notes: { orderId: 'o1' } }), 'evt_extra');

        expect(order('o1')).toMatchObject({ paymentStatus: 'PARTIALLY_REFUNDED', refundedAmount: 200 });
        expect(webhookEvent('evt_extra').errorMessage).toMatch(/RECONCILIATION: refund rfnd_2 .*was not awaiting a refund/);
    });

    it('flags an unexpected refund on a PAID sibling when another sibling was already refunded (no notes)', async () => {
        seedOrder({ id: 'o1', status: 'CANCELLED', paymentStatus: 'REFUNDED', refundedAmount: 500, paymentIntentId: 'pay_1' });
        mockDb.history.push({ orderId: 'o1', status: 'CANCELLED', notes: 'Refund processed (rfnd_1): ₹500' });
        seedOrder({ id: 'o2', status: 'DELIVERED', paymentStatus: 'PAID', paymentIntentId: 'pay_1', totalAmount: 300 });
        seedTransaction({ status: 'PAID', razorpayPaymentId: 'pay_1' });

        await sendWebhook(refundEvent('refund.processed', { id: 'rfnd_9', amount: 30000, notes: {} }), 'evt_sibling_paid');

        expect(order('o2')).toMatchObject({ paymentStatus: 'PAID', refundedAmount: null });
        expect(webhookEvent('evt_sibling_paid').errorMessage).toMatch(/RECONCILIATION: .*cannot be matched safely/);
    });

    it('treats a re-delivered, already-recorded refund without notes as a duplicate (no flag, no double count)', async () => {
        seedOrder({ id: 'o1', status: 'CANCELLED', paymentStatus: 'REFUNDED', refundedAmount: 500, paymentIntentId: 'pay_1' });
        mockDb.history.push({ orderId: 'o1', status: 'CANCELLED', notes: 'Refund processed (rfnd_1): ₹500' });
        seedTransaction({ status: 'PAID', razorpayPaymentId: 'pay_1' });

        const res = await sendWebhook(refundEvent('refund.processed', { id: 'rfnd_1', notes: {} }), 'evt_dup_nonotes');

        expect(res.status).toBe(200);
        expect(order('o1').refundedAmount).toBe(500);
        expect(webhookEvent('evt_dup_nonotes')).toMatchObject({ processed: true, errorMessage: null });
    });

    it('detects two different processed refunds racing on one order (one applied, one flagged)', async () => {
        seedOrder({ id: 'o1', status: 'CANCELLED', paymentStatus: 'REFUND_PENDING', paymentIntentId: 'pay_1' });

        const [a, b] = await Promise.all([
            RazorpayService.applyRefundOutcome('o1', 'processed', { refundId: 'rfnd_a', amount: 200 }),
            RazorpayService.applyRefundOutcome('o1', 'processed', { refundId: 'rfnd_b', amount: 300 })
        ]);

        expect([a.applied, b.applied].filter(Boolean)).toHaveLength(1);
        const loser = a.applied ? b : a;
        expect(loser.reconciliation).toMatch(/changed concurrently/);
        expect(order('o1').refundedAmount === 200 || order('o1').refundedAmount === 300).toBe(true);
    });

    it('treats the same refund racing with itself as a duplicate, not a conflict', async () => {
        seedOrder({ id: 'o1', status: 'CANCELLED', paymentStatus: 'REFUND_PENDING', paymentIntentId: 'pay_1' });

        const [a, b] = await Promise.all([
            RazorpayService.applyRefundOutcome('o1', 'processed', { refundId: 'rfnd_same', amount: 500 }),
            RazorpayService.applyRefundOutcome('o1', 'processed', { refundId: 'rfnd_same', amount: 500 })
        ]);

        expect([a.applied, b.applied].filter(Boolean)).toHaveLength(1);
        const loser = a.applied ? b : a;
        expect(loser.duplicate).toBe(true);
        expect(loser.reconciliation).toBeUndefined();
        expect(order('o1')).toMatchObject({ paymentStatus: 'REFUNDED', refundedAmount: 500 });
    });
});

// ===========================================================================
// Phase 1c
// ===========================================================================
const waitFor = async (predicate: () => boolean, tries = 200) => {
    for (let i = 0; i < tries && !predicate(); i++) {
        await new Promise(r => setTimeout(r, 5));
    }
    if (!predicate()) throw new Error('waitFor timed out');
};

describe('Phase 1c: payment capture verification (browser verify)', () => {
    const captured = (overrides: any = {}) => async (id: string) =>
        ({ id, order_id: 'order_rzp_1', status: 'captured', amount: 50000, currency: 'INR', ...overrides });

    it('marks PAID only after Razorpay reports the payment captured for this order', async () => {
        seedOrder({ id: 'o1' });
        seedTransaction();

        const res = await verify(validBody());

        expect(res.status).toBe(200);
        expect(mockGateway.fetchCalls).toBe(1);
        expect(order('o1').paymentStatus).toBe('PAID');
    });

    it('does not mark PAID for an authorised-but-uncaptured payment (202 pending)', async () => {
        seedOrder({ id: 'o1' });
        seedTransaction();
        mockGateway.fetch = captured({ status: 'authorized' });

        const res = await verify(validBody());

        expect(res.status).toBe(202);
        expect(res.body).toMatchObject({ success: false, pending: true, code: 'PAYMENT_NOT_CAPTURED' });
        expect(order('o1').paymentStatus).toBe('UNPAID');
        expect(txn().status).toBe('CREATED');
    });

    it.each([
        ['a different Razorpay order', { order_id: 'order_other' }, 409, 'GATEWAY_ORDER_MISMATCH'],
        ['a different amount', { amount: 100 }, 409, 'AMOUNT_MISMATCH'],
        ['a different currency', { currency: 'USD' }, 409, 'CURRENCY_MISMATCH'],
        ['a failed payment', { status: 'failed' }, 409, 'PAYMENT_NOT_SUCCESSFUL'],
        ['a refunded payment', { status: 'refunded' }, 409, 'PAYMENT_NOT_SUCCESSFUL']
    ])('rejects %s and leaves the order unpaid', async (_label, overrides, status, code) => {
        seedOrder({ id: 'o1' });
        seedTransaction();
        mockGateway.fetch = captured(overrides);

        const res = await verify(validBody());

        expect(res.status).toBe(status);
        expect(res.body.code).toBe(code);
        expect(order('o1').paymentStatus).toBe('UNPAID');
        expect(txn().status).toBe('CREATED');
    });

    it('fails safely (502, nothing changed) when Razorpay cannot be reached', async () => {
        seedOrder({ id: 'o1' });
        seedTransaction();
        mockGateway.fetch = async () => { throw new Error('ECONNRESET'); };

        const res = await verify(validBody());

        expect(res.status).toBe(502);
        expect(res.body.code).toBe('GATEWAY_UNAVAILABLE');
        expect(order('o1').paymentStatus).toBe('UNPAID');
    });

    it('ignores any client-supplied capture status', async () => {
        seedOrder({ id: 'o1' });
        seedTransaction();
        mockGateway.fetch = captured({ status: 'authorized' });

        const res = await verify({ ...validBody(), status: 'captured', captured: true });

        expect(res.status).toBe(202);
        expect(order('o1').paymentStatus).toBe('UNPAID');
    });

    it('the payment.captured webhook confirms without an extra gateway fetch', async () => {
        seedOrder({ id: 'o1' });
        seedTransaction();

        await sendWebhook(capturedEvent(), 'evt_cap');

        expect(order('o1').paymentStatus).toBe('PAID');
        expect(mockGateway.fetchCalls).toBe(0);
    });
});

describe('Phase 1c: production payment secrets guard', () => {
    const defaults = { RAZORPAY_KEY_ID: 'builtin_key_id', RAZORPAY_KEY_SECRET: 'builtin_secret', RAZORPAY_WEBHOOK_SECRET: 'builtin_webhook' };
    const strong = { RAZORPAY_KEY_ID: 'rzp_live_ExampleKeyId', RAZORPAY_KEY_SECRET: 'Str0ngKeySecretValue123', RAZORPAY_WEBHOOK_SECRET: 'Str0ngWebhookSecret456' };

    it('enforces nothing outside production (local/test setup preserved)', () => {
        expect(findInsecurePaymentSecrets('development', {}, defaults)).toEqual([]);
        expect(findInsecurePaymentSecrets('test', {}, defaults)).toEqual([]);
    });

    it('flags missing, built-in default and placeholder values in production, by name only', () => {
        const problems = findInsecurePaymentSecrets('production', {
            RAZORPAY_KEY_ID: 'builtin_key_id',
            RAZORPAY_KEY_SECRET: '',
            RAZORPAY_WEBHOOK_SECRET: 'placeholder'
        }, defaults);

        expect(problems).toEqual([
            'RAZORPAY_KEY_ID uses the built-in default from source code',
            'RAZORPAY_KEY_SECRET is not set',
            'RAZORPAY_WEBHOOK_SECRET uses a placeholder value'
        ]);
        expect(problems.join(' ')).not.toMatch(/builtin_key_id|placeholder value placeholder/);
    });

    it('accepts explicitly configured secrets in production', () => {
        expect(findInsecurePaymentSecrets('production', strong, defaults)).toEqual([]);
    });
});

describe('Phase 1c: webhook lease ownership', () => {
    const expireLease = (eventId: string) => { webhookEvent(eventId).updatedAt = new Date(Date.now() - 10 * 60 * 1000); };

    it("a slow handler that fails after a takeover does not overwrite the newer owner's result", async () => {
        seedOrder({ id: 'o1' });
        seedTransaction();
        let releaseA!: () => void;
        const gateA = new Promise<void>(r => { releaseA = r; });
        const spy = jest.spyOn(RazorpayService, 'confirmPayment');
        spy.mockImplementationOnce(async () => { await gateA; throw new Error('slow handler failed'); });

        const pA = sendWebhook(capturedEvent(), 'evt_slow').then(r => r);
        await waitFor(() => spy.mock.calls.length === 1);
        expireLease('evt_slow');

        const resB = await sendWebhook(capturedEvent(), 'evt_slow');
        expect(resB.status).toBe(200);
        expect(webhookEvent('evt_slow')).toMatchObject({ processed: true, errorMessage: null, retryCount: 0 });

        releaseA();
        const resA = await pA;

        expect(resA.status).toBe(500);
        // Without ownership checks, A would have written its error and bumped retryCount
        expect(webhookEvent('evt_slow')).toMatchObject({ processed: true, errorMessage: null, retryCount: 0 });
        expect(order('o1').paymentStatus).toBe('PAID');
    });

    it("a slow handler that succeeds after a takeover does not overwrite the newer owner's note", async () => {
        seedOrder({ id: 'o1' });
        seedTransaction();
        let releaseA!: () => void;
        const gateA = new Promise<void>(r => { releaseA = r; });
        const spy = jest.spyOn(RazorpayService, 'confirmPayment');
        spy.mockImplementationOnce(async () => { await gateA; return { success: true, alreadyProcessed: true, orderIds: ['o1'] } as any; });

        const pA = sendWebhook(capturedEvent(), 'evt_slow2').then(r => r);
        await waitFor(() => spy.mock.calls.length === 1);
        expireLease('evt_slow2');
        await sendWebhook(capturedEvent(), 'evt_slow2');
        webhookEvent('evt_slow2').errorMessage = 'RESULT_FROM_NEWER_OWNER';

        releaseA();
        await pA;

        expect(webhookEvent('evt_slow2').errorMessage).toBe('RESULT_FROM_NEWER_OWNER');
    });

    it("an expired handler's failure does not release the current owner's lease", async () => {
        seedOrder({ id: 'o1' });
        seedTransaction();
        let releaseA!: () => void;
        let releaseB!: () => void;
        const gateA = new Promise<void>(r => { releaseA = r; });
        const gateB = new Promise<void>(r => { releaseB = r; });
        const spy = jest.spyOn(RazorpayService, 'confirmPayment');
        spy.mockImplementationOnce(async () => { await gateA; throw new Error('A failed late'); })
            .mockImplementationOnce(async () => { await gateB; return { success: true, alreadyProcessed: false, orderIds: ['o1'] } as any; });

        const pA = sendWebhook(capturedEvent(), 'evt_lease').then(r => r);
        await waitFor(() => spy.mock.calls.length === 1);
        expireLease('evt_lease');

        const pB = sendWebhook(capturedEvent(), 'evt_lease').then(r => r);
        await waitFor(() => spy.mock.calls.length === 2);
        const tokenB = webhookEvent('evt_lease').errorMessage;
        expect(tokenB).toMatch(/^IN_PROGRESS:/);

        releaseA();
        await pA;
        expect(webhookEvent('evt_lease').errorMessage).toBe(tokenB); // B's lease intact

        const resC = await sendWebhook(capturedEvent(), 'evt_lease');
        expect(resC.status).toBe(409); // still owned by B
        expect(spy).toHaveBeenCalledTimes(2);

        releaseB();
        const resB = await pB;
        expect(resB.status).toBe(200);
        expect(webhookEvent('evt_lease')).toMatchObject({ processed: true, errorMessage: null });
    });
});

describe('Phase 1c: cancellation via status updates', () => {
    beforeEach(() => {
        mockDb.users.push({ id: SUPER_ADMIN_ID, email: 'admin@example.com', name: 'Admin', role: 'SUPER_ADMIN', status: 'active', vendor: null });
        mockDb.users.push({ id: 'admin-2', email: 'staff@example.com', name: 'Staff', role: 'ADMIN', status: 'active', vendor: null });
    });

    it('PATCH /orders/:id/status CANCELLED runs the cancellation flow (refund + restock), not a bare status change', async () => {
        seedOrder({ id: 'o1', status: 'CONFIRMED', paymentStatus: 'PAID', paymentIntentId: 'pay_1' });
        const calls = stubGateway({ id: 'rfnd_c', status: 'processed', amount: 50000 });

        const res = await request(app).patch('/api/orders/o1/status')
            .set('Authorization', `Bearer ${tokenFor(SUPER_ADMIN_ID)}`)
            .send({ status: 'CANCELLED' });

        expect(res.status).toBe(200);
        expect(calls).toHaveLength(1);
        expect(order('o1')).toMatchObject({ status: 'CANCELLED', paymentStatus: 'REFUNDED', refundedAmount: 500 });
        expect(mockDb.stock['prod-1']).toBe(2);
    });

    it('a lowercase "cancelled" status cannot bypass the flow', async () => {
        seedOrder({ id: 'o1', status: 'CONFIRMED', paymentStatus: 'PAID', paymentIntentId: 'pay_1' });
        stubGateway({ id: 'rfnd_c', status: 'processed', amount: 50000 });

        await OrderService.updateOrderStatus('o1', 'cancelled' as any, { userId: SUPER_ADMIN_ID, role: 'SUPER_ADMIN' });

        expect(order('o1')).toMatchObject({ status: 'CANCELLED', paymentStatus: 'REFUNDED' });
        expect(mockDb.stock['prod-1']).toBe(2);
    });

    it('cannot cancel a SHIPPED order through a status update', async () => {
        seedOrder({ id: 'o1', status: 'SHIPPED', paymentStatus: 'PAID', paymentIntentId: 'pay_1' });
        const calls = stubGateway({ id: 'x', status: 'processed', amount: 50000 });

        await expect(OrderService.updateOrderStatus('o1', 'CANCELLED' as any, { userId: SUPER_ADMIN_ID, role: 'SUPER_ADMIN' }))
            .rejects.toThrow(/Cannot cancel/);
        expect(calls).toHaveLength(0);
        expect(order('o1').status).toBe('SHIPPED');
    });

    it('an uncertain refund result is not retried automatically; repeating the update is a no-op', async () => {
        seedOrder({ id: 'o1', status: 'CONFIRMED', paymentStatus: 'PAID', paymentIntentId: 'pay_1' });
        const calls = stubGateway(new Error('ETIMEDOUT'));

        await OrderService.updateOrderStatus('o1', 'CANCELLED' as any, { userId: SUPER_ADMIN_ID, role: 'SUPER_ADMIN' });
        await OrderService.updateOrderStatus('o1', 'CANCELLED' as any, { userId: SUPER_ADMIN_ID, role: 'SUPER_ADMIN' });

        expect(calls).toHaveLength(1);
        expect(order('o1')).toMatchObject({ status: 'CANCELLED', paymentStatus: 'REFUND_FAILED' });
        expect(mockDb.stock['prod-1']).toBe(2);
    });

    it('an ADMIN without the CANCEL_ORDER permission cannot cancel via a status update', async () => {
        seedOrder({ id: 'o1', status: 'CONFIRMED', paymentStatus: 'PAID', paymentIntentId: 'pay_1' });
        jest.spyOn(PermissionService, 'canPerform').mockImplementation(async (_u: any, _r: any, action: string) => action === 'UPDATE_STATUS');
        const calls = stubGateway({ id: 'x', status: 'processed', amount: 50000 });

        await expect(OrderService.updateOrderStatus('o1', 'CANCELLED' as any, { userId: 'admin-2', role: 'ADMIN' }))
            .rejects.toThrow(/Missing permission to cancel/);
        expect(calls).toHaveLength(0);
        expect(order('o1').status).toBe('CONFIRMED');
    });
});

describe('Phase 1c: partial refunds and returns', () => {
    beforeEach(() => {
        mockDb.users.push({ id: SUPER_ADMIN_ID, email: 'admin@example.com', name: 'Admin', role: 'SUPER_ADMIN', status: 'active', vendor: null });
    });

    it('refuses to restore all items’ inventory for a partial refund (no per-item data)', async () => {
        seedOrder({ id: 'o1', status: 'DELIVERED', paymentStatus: 'PAID', paymentIntentId: 'pay_1' });
        const calls = stubGateway({ id: 'x', status: 'processed', amount: 20000 });

        await expect(OrderService.refundOrder('o1', SUPER_ADMIN_ID, 'SUPER_ADMIN', { amount: 200, restoreInventory: true }))
            .rejects.toMatchObject({ statusCode: 400, code: 'PARTIAL_INVENTORY_UNSUPPORTED' });

        expect(calls).toHaveLength(0);
        expect(mockDb.stock['prod-1']).toBeUndefined();
        expect(order('o1').paymentStatus).toBe('PAID');
    });

    it('a partial admin refund never marks the order fully refunded', async () => {
        seedOrder({ id: 'o1', status: 'DELIVERED', paymentStatus: 'PAID', paymentIntentId: 'pay_1' });
        stubGateway({ id: 'rfnd_p', status: 'processed', amount: 20000 });

        const { order: result } = await OrderService.refundOrder('o1', SUPER_ADMIN_ID, 'SUPER_ADMIN', { amount: 200 });

        expect(result).toMatchObject({ paymentStatus: 'PARTIALLY_REFUNDED', status: 'DELIVERED', refundedAmount: 200 });
    });

    it('a full return refund marks the order REFUNDED', async () => {
        seedOrder({ id: 'o1', status: 'DELIVERED', paymentStatus: 'PAID', paymentIntentId: 'pay_1' });
        seedReturn({ id: 'r1', orderId: 'o1', refundAmount: 500 });
        stubGateway({ id: 'rfnd_full', status: 'processed', amount: 50000 });

        await returnService.processRefund('r1');

        expect(ret('r1').status).toBe('REFUNDED');
        expect(order('o1')).toMatchObject({ paymentStatus: 'REFUNDED', status: 'REFUNDED', refundedAmount: 500 });
        expect(mockDb.stock['prod-1']).toBeUndefined(); // returns never restock automatically (no item list)
    });
});

describe('Phase 1c: refund webhook reconciliation', () => {
    it('flags a genuine additional refund on a fully refunded order', async () => {
        seedOrder({ id: 'o1', status: 'CANCELLED', paymentStatus: 'REFUNDED', refundedAmount: 500, paymentIntentId: 'pay_1' });
        mockDb.history.push({ orderId: 'o1', status: 'CANCELLED', notes: 'Refund processed (rfnd_1): ₹500' });
        seedTransaction({ status: 'PAID', razorpayPaymentId: 'pay_1' });

        await sendWebhook(refundEvent('refund.processed', { id: 'rfnd_extra', amount: 10000, notes: { orderId: 'o1' } }), 'evt_extra_full');

        expect(order('o1').refundedAmount).toBe(500);
        expect(webhookEvent('evt_extra_full').errorMessage).toMatch(/RECONCILIATION: refund rfnd_extra/);
    });

    it('keeps duplicate delivery of an applied partial refund idempotent (no flag, no double count) [1c]', async () => {
        seedOrder({ id: 'o1', status: 'DELIVERED', paymentStatus: 'REFUND_PENDING', paymentIntentId: 'pay_1' });
        seedTransaction({ status: 'PAID', razorpayPaymentId: 'pay_1' });
        const event = refundEvent('refund.processed', { id: 'rfnd_part', amount: 20000, notes: { orderId: 'o1' } });

        await sendWebhook(event, 'evt_part_1');
        await sendWebhook(event, 'evt_part_2');

        expect(order('o1')).toMatchObject({ paymentStatus: 'PARTIALLY_REFUNDED', refundedAmount: 200 });
        expect(webhookEvent('evt_part_2')).toMatchObject({ processed: true, errorMessage: null });
    });
});

// ===========================================================================
// Payment flow audit fixes
// ===========================================================================
describe('Audit: POST /api/orders never trusts client order/payment state', () => {
    const body = (overrides: any = {}) => ({
        customerName: 'Customer One',
        customerEmail: 'c1@example.com',
        customerPhone: '9876543210',
        shippingAddress: '12 Test Street',
        shippingCity: 'Pune',
        shippingPincode: '411001',
        items: [{ productId: '11111111-1111-4111-8111-111111111111', quantity: 1 }],
        ...overrides
    });

    it('ignores a client-supplied PAID/DELIVERED state and creates an UNPAID, PENDING COD order', async () => {
        const createSpy = jest.spyOn(OrderService, 'createOrder').mockResolvedValue({ orders: [], grandTotal: 0 } as any);

        const res = await request(app).post('/api/orders')
            .set('Authorization', `Bearer ${tokenFor(CUSTOMER_ID)}`)
            .send(body({ paymentMethod: 'COD', paymentStatus: 'PAID', status: 'DELIVERED' }));

        expect(res.status).toBe(201);
        expect(createSpy).toHaveBeenCalledTimes(1);
        expect(createSpy.mock.calls[0][0]).toMatchObject({ paymentMethod: 'COD', paymentStatus: 'UNPAID', status: 'PENDING', userId: CUSTOMER_ID });
    });

    it('rejects creating an online-payment order through this endpoint', async () => {
        const createSpy = jest.spyOn(OrderService, 'createOrder').mockResolvedValue({ orders: [], grandTotal: 0 } as any);

        const res = await request(app).post('/api/orders')
            .set('Authorization', `Bearer ${tokenFor(CUSTOMER_ID)}`)
            .send(body({ paymentMethod: 'online', paymentStatus: 'PAID' }));

        expect(res.status).toBe(400);
        expect(createSpy).not.toHaveBeenCalled();
    });
});

describe('Audit: GET /api/payments/status/:orderId', () => {
    const status = (idOrNumber: string, asUser = CUSTOMER_ID) =>
        request(app).get(`/api/payments/status/${idOrNumber}`).set('Authorization', `Bearer ${tokenFor(asUser)}`);

    beforeEach(() => {
        mockDb.users.push(
            { id: 'seller-1', email: 's1@example.com', name: 'Seller One', role: 'SELLER', status: 'active', vendor: null },
            { id: 'seller-2', email: 's2@example.com', name: 'Seller Two', role: 'SELLER', status: 'active', vendor: null },
            { id: SUPER_ADMIN_ID, email: 'admin@example.com', name: 'Admin', role: 'SUPER_ADMIN', status: 'active', vendor: null }
        );
        mockDb.vendors = [{ id: 'vendor-1', ownerId: 'seller-1' }, { id: 'vendor-2', ownerId: 'seller-2' }];
    });

    it('accepts the order number (as passed by checkout) and the internal id, returning server-side state', async () => {
        seedOrder({ id: 'o1', paymentStatus: 'PAID', paymentMethod: 'online' });

        const byNumber = await status('ORD-o1');
        const byId = await status('o1');

        expect(byNumber.status).toBe(200);
        expect(byNumber.body).toMatchObject({ orderNumber: 'ORD-o1', paymentStatus: 'PAID', paymentMethod: 'online', totalAmount: 500 });
        expect(byId.status).toBe(200);
        expect(byId.body.orderNumber).toBe('ORD-o1');
    });

    it.each([
        ['UNPAID', 'online'],
        ['FAILED', 'online'],
        ['UNPAID', 'COD'],
        ['REFUND_PENDING', 'online']
    ])('reports %s (%s) exactly as stored — never upgraded to PAID', async (paymentStatus, paymentMethod) => {
        seedOrder({ id: 'o1', paymentStatus, paymentMethod });

        const res = await status('ORD-o1');

        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ paymentStatus, paymentMethod });
    });

    it("hides another customer's order", async () => {
        seedOrder({ id: 'o1', paymentStatus: 'PAID', customerId: OTHER_CUSTOMER_ID });

        expect((await status('ORD-o1')).status).toBe(404);
    });

    it("lets the owning seller see it, but not another seller", async () => {
        seedOrder({ id: 'o1', paymentStatus: 'PAID', vendorId: 'vendor-1' });

        expect((await status('ORD-o1', 'seller-1')).status).toBe(200);
        expect((await status('ORD-o1', 'seller-2')).status).toBe(404);
    });

    it('lets a platform admin see it', async () => {
        seedOrder({ id: 'o1', paymentStatus: 'PAID' });

        expect((await status('ORD-o1', SUPER_ADMIN_ID)).status).toBe(200);
    });

    it('returns 404 for an unknown order', async () => {
        expect((await status('ORD-missing')).status).toBe(404);
    });

    describe('checkout total (multi-seller)', () => {
        const linkedPayment = (amount = 800) =>
            seedTransaction({ orderId: 'o1', amount, metadata: JSON.stringify({ otherOrderIds: ['o2'], itemsCount: 2 }) });

        it('single-seller checkout: total equals the order total', async () => {
            seedOrder({ id: 'o1', paymentStatus: 'PAID', paymentMethod: 'online', totalAmount: 500 });
            seedTransaction({ orderId: 'o1', amount: 500 });

            const res = await status('ORD-o1');

            expect(res.body.checkout).toEqual({
                orderCount: 1, totalAmount: 500, paymentAmount: 500,
                orders: [{ orderNumber: 'ORD-o1', totalAmount: 500, paymentStatus: 'PAID' }]
            });
        });

        it('multi-seller checkout: totals every order linked to the payment (primary order number)', async () => {
            seedOrder({ id: 'o1', paymentStatus: 'PAID', paymentMethod: 'online', totalAmount: 500, vendorId: 'vendor-1' });
            seedOrder({ id: 'o2', paymentStatus: 'PAID', paymentMethod: 'online', totalAmount: 300, vendorId: 'vendor-2' });
            linkedPayment();

            const res = await status('ORD-o1');

            expect(res.body.totalAmount).toBe(500); // the requested order itself is unchanged
            expect(res.body.checkout).toMatchObject({ orderCount: 2, totalAmount: 800, paymentAmount: 800 });
            expect(res.body.checkout.orders.map((o: any) => o.orderNumber)).toEqual(['ORD-o1', 'ORD-o2']);
        });

        it('resolves the same checkout total from a secondary order number', async () => {
            seedOrder({ id: 'o1', paymentStatus: 'PAID', totalAmount: 500, vendorId: 'vendor-1' });
            seedOrder({ id: 'o2', paymentStatus: 'PAID', totalAmount: 300, vendorId: 'vendor-2' });
            linkedPayment();

            const res = await status('ORD-o2');

            expect(res.body.checkout).toMatchObject({ orderCount: 2, totalAmount: 800 });
        });

        it.each(['UNPAID', 'FAILED'])('reports the full checkout total while %s, without changing the status', async (paymentStatus) => {
            seedOrder({ id: 'o1', paymentStatus, totalAmount: 500 });
            seedOrder({ id: 'o2', paymentStatus, totalAmount: 300 });
            linkedPayment();

            const res = await status('ORD-o1');

            expect(res.body.paymentStatus).toBe(paymentStatus);
            expect(res.body.checkout).toMatchObject({ orderCount: 2, totalAmount: 800 });
            expect(res.body.checkout.orders.every((o: any) => o.paymentStatus === paymentStatus)).toBe(true);
        });

        it("never adds unrelated orders (other payments, COD) or another customer's order", async () => {
            seedOrder({ id: 'o1', paymentStatus: 'PAID', totalAmount: 500 });
            seedOrder({ id: 'o2', paymentStatus: 'PAID', totalAmount: 300, customerId: OTHER_CUSTOMER_ID }); // tampered link
            seedOrder({ id: 'o3', paymentStatus: 'PAID', totalAmount: 999 }); // same customer, different payment
            seedOrder({ id: 'o4', paymentStatus: 'UNPAID', paymentMethod: 'COD', totalAmount: 120 });
            linkedPayment();
            mockDb.transactions.push({ id: 'txn-3', orderId: 'o3', razorpayOrderId: 'order_rzp_3', amount: 999, currency: 'INR', status: 'PAID', metadata: null });

            const res = await status('ORD-o1');
            const cod = await status('ORD-o4');

            expect(res.body.checkout).toMatchObject({ orderCount: 1, totalAmount: 500 });
            expect(res.body.checkout.orders.map((o: any) => o.orderNumber)).toEqual(['ORD-o1']);
            expect(cod.body.checkout).toMatchObject({ orderCount: 1, totalAmount: 120, paymentAmount: null });
        });

        it('ignores a metadata substring match that is not a real link', async () => {
            seedOrder({ id: 'o1', paymentStatus: 'UNPAID', totalAmount: 500 });
            seedOrder({ id: 'o10', paymentStatus: 'UNPAID', totalAmount: 700 });
            mockDb.transactions.push({ id: 'txn-10', orderId: 'o10', razorpayOrderId: 'order_rzp_10', amount: 700, currency: 'INR',
                status: 'CREATED', metadata: JSON.stringify({ otherOrderIds: ['o100'] }) });

            const res = await status('ORD-o1');

            expect(res.body.checkout).toMatchObject({ orderCount: 1, totalAmount: 500, paymentAmount: null });
        });

        it("a seller sees only their own order, never other sellers' amounts", async () => {
            seedOrder({ id: 'o1', paymentStatus: 'PAID', totalAmount: 500, vendorId: 'vendor-1' });
            seedOrder({ id: 'o2', paymentStatus: 'PAID', totalAmount: 300, vendorId: 'vendor-2' });
            linkedPayment();

            const res = await status('ORD-o2', 'seller-2');

            expect(res.status).toBe(200);
            expect(res.body.checkout).toMatchObject({ orderCount: 1, totalAmount: 300 });
            expect(res.body.checkout.orders.map((o: any) => o.orderNumber)).toEqual(['ORD-o2']);
        });

        it('an admin sees the whole checkout', async () => {
            seedOrder({ id: 'o1', paymentStatus: 'PAID', totalAmount: 500 });
            seedOrder({ id: 'o2', paymentStatus: 'PAID', totalAmount: 300 });
            linkedPayment();

            const res = await status('ORD-o1', SUPER_ADMIN_ID);

            expect(res.body.checkout).toMatchObject({ orderCount: 2, totalAmount: 800 });
        });
    });
});
