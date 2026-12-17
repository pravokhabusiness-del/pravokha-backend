/**
 * Customer return workflow: request (24-hour window, reasons, duplicates, server-side refund
 * amount), admin review (approve/reject from REQUESTED only), visibility and refund authorization.
 *
 * Fully mocked: Prisma is an in-memory fake that honours select/include, email and Razorpay are
 * stubbed. No database is touched, no message is sent and no refund is issued.
 */
import request from 'supertest';
import jwt from 'jsonwebtoken';
import app from '../src/core/app';
import { returnService } from '../src/feat/return/service';
import {
    assertWithinReturnWindow, validateReturnInput, decodeReason, RETURN_WINDOW_MS, DESCRIPTION_MAX_LENGTH
} from '../src/feat/return/policy';

const mockDb: any = { users: [], vendors: [], orders: [], returns: [], auditLogs: [] };
const mockEmails: any[] = [];
const mockRefundCalls: any[] = [];
let mockSeq = 0;
/** When true, writing an audit log row fails (to prove the receipt status change rolls back) */
let mockAuditFail = false;

/** Applies a Prisma select (nested selects on to-one relations; to-many relations become []) */
function mockProject(row: any, select: any): any {
    if (!row) return row;
    if (!select) return { ...row };
    const out: any = {};
    for (const [key, spec] of Object.entries(select)) {
        if (!spec) continue;
        if (key === 'items') out.items = [];
        else if (typeof spec === 'object' && (spec as any).select) out[key] = mockProject(row[key], (spec as any).select);
        else out[key] = row[key];
    }
    return out;
}

function mockWithRelations(r: any, include: any) {
    if (!include) return { ...r };
    const out: any = { ...r };
    const order = mockDb.orders.find((o: any) => o.id === r.orderId);
    const customer = mockDb.users.find((u: any) => u.id === r.customerId);
    if (include.order) out.order = include.order === true ? { ...order } : mockProject(order, include.order.select);
    if (include.customer) out.customer = include.customer === true ? { ...customer } : mockProject(customer, include.customer.select);
    return out;
}

function mockMatches(rec: any, where: any = {}): boolean {
    return Object.entries(where).every(([k, c]: [string, any]) => {
        // Relation filter on a return's order, e.g. { order: { vendorId } }
        if (k === 'order' && c && typeof c === 'object') {
            const o = mockDb.orders.find((x: any) => x.id === rec.orderId);
            return !!o && mockMatches(o, c);
        }
        if (c && typeof c === 'object' && 'not' in c) return rec[k] !== c.not;
        if (c && typeof c === 'object' && 'in' in c) return c.in.includes(rec[k]);
        return rec[k] === c;
    });
}

const mockOrderLocks = new Map<string, Promise<void>>();

/** releases: row locks held by a transaction; undo: how to roll back its writes if it fails */
function mockClient(releases?: Array<() => void>, undo?: Array<() => void>): any {
    return {
        user: {
            findUnique: async ({ where, select }: any) =>
                mockProject(mockDb.users.find((u: any) => u.id === where.id) || null, select)
        },
        vendor: {
            findUnique: async ({ where, select }: any) =>
                mockProject(mockDb.vendors.find((v: any) => (where.ownerId ? v.ownerId === where.ownerId : v.id === where.id)) || null, select)
        },
        order: {
            findFirst: async ({ where }: any) => {
                await new Promise(r => setImmediate(r));
                const o = mockDb.orders.find((x: any) => mockMatches(x, where));
                return o ? { ...o } : null;
            },
            findUnique: async ({ where }: any) => {
                const o = mockDb.orders.find((x: any) => x.id === where.id);
                return o ? { ...o } : null;
            }
        },
        returnRequest: {
            findFirst: async ({ where, select }: any) => {
                await new Promise(r => setImmediate(r));
                return mockProject(mockDb.returns.find((x: any) => mockMatches(x, where)) || null, select);
            },
            findUnique: async ({ where, include, select }: any) => {
                const r = mockDb.returns.find((x: any) => x.id === where.id);
                if (!r) return null;
                return select ? mockProject(r, select) : mockWithRelations(r, include);
            },
            findMany: async ({ where, include }: any) =>
                mockDb.returns.filter((x: any) => mockMatches(x, where)).map((r: any) => mockWithRelations(r, include)),
            create: async ({ data, include }: any) => {
                const rec = { id: `ret-${++mockSeq}`, approvedBy: null, approvedAt: null, rejectedReason: null, createdAt: new Date(), ...data };
                mockDb.returns.push(rec);
                undo?.push(() => { mockDb.returns = mockDb.returns.filter((r: any) => r !== rec); });
                return mockWithRelations(rec, include);
            },
            updateMany: async ({ where, data }: any) => {
                await new Promise(r => setImmediate(r));
                const rows = mockDb.returns.filter((x: any) => mockMatches(x, where));
                rows.forEach((r: any) => {
                    const previous = { ...r };
                    Object.assign(r, data);
                    undo?.push(() => Object.assign(r, previous));
                });
                return { count: rows.length };
            }
        },
        auditLog: {
            create: async ({ data }: any) => {
                if (mockAuditFail) throw new Error('audit log write failed');
                const rec = { ...data, createdAt: new Date() };
                mockDb.auditLogs.push(rec);
                undo?.push(() => { mockDb.auditLogs = mockDb.auditLogs.filter((a: any) => a !== rec); });
                return rec;
            },
            findMany: async ({ where, select }: any) =>
                mockDb.auditLogs.filter((a: any) => mockMatches(a, where)).map((a: any) => mockProject(a, select))
        },
        $queryRaw: async (strings: TemplateStringsArray, ...values: any[]) => {
            const sql = strings.join('?');
            if (!/FROM orders WHERE id = \? FOR UPDATE/.test(sql) || !releases) throw new Error(`Unexpected raw query: ${sql}`);
            const id = values[0];
            while (mockOrderLocks.has(id)) await mockOrderLocks.get(id);
            let release!: () => void;
            mockOrderLocks.set(id, new Promise<void>(resolve => { release = () => { mockOrderLocks.delete(id); resolve(); }; }));
            releases.push(release);
            return [{ id }];
        },
        $transaction: async (cb: any) => {
            const releases: Array<() => void> = [];
            const undo: Array<() => void> = [];
            try {
                return await cb(mockClient(releases, undo));
            } catch (error) {
                undo.reverse().forEach(u => u()); // rollback
                throw error;
            } finally {
                releases.forEach(r => r());
            }
        },
        $connect: async () => { throw new Error('Real database connections are not allowed in these tests'); }
    };
}

jest.mock('../src/infra/database/client', () => ({ prisma: mockClient() }));

jest.mock('../src/feat/email/service', () => ({
    emailService: { sendEmail: async (opts: any) => { mockEmails.push(opts); return { success: true }; } }
}));

jest.mock('../src/infra/payment/razorpay', () => ({
    razorpayInstance: {
        orders: { create: async () => { throw new Error('disabled in tests'); } },
        payments: {
            fetch: async () => { throw new Error('disabled in tests'); },
            refund: async (...args: any[]) => { mockRefundCalls.push(args); throw new Error('disabled in tests'); }
        }
    },
    verifyRazorpaySignature: () => false,
    verifyWebhookSignature: () => false
}));

const token = (id: string) => jwt.sign({ id }, process.env.JWT_SECRET as string);
const user = (id: string, role: string) => ({
    id, email: `${id}@example.com`, name: id, role, status: 'active', vendor: null, phoneNumber: '9999999999',
    password: '$2b$10$hashedpasswordvalue', resetToken: 'reset-token-secret'
});
const HOUR = 60 * 60 * 1000;
const order = (overrides: any = {}) => ({
    id: 'order-1', orderNumber: 'ORD-1', customerId: 'cust-1', vendorId: 'vendor-1', status: 'DELIVERED',
    paymentStatus: 'PAID', paymentMethod: 'online', paymentIntentId: 'pay_test_1', totalAmount: 1200, refundedAmount: 0,
    deliveredAt: new Date(Date.now() - 2 * HOUR), deliveryOtp: '424242', customerName: 'Cust One', ...overrides
});
const validBody = { orderId: 'order-1', reasonCode: 'DAMAGED', description: 'The box arrived crushed and the item is broken.' };
const theReturn = () => mockDb.returns[0];

const post = (asUser: string, body: any) =>
    request(app).post('/api/returns/request').set('Authorization', `Bearer ${token(asUser)}`).send(body);
const list = (asUser: string, query = '') =>
    request(app).get(`/api/returns${query}`).set('Authorization', `Bearer ${token(asUser)}`);
const patch = (asUser: string, path: string, body: any = {}) =>
    request(app).patch(`/api/returns/${path}`).set('Authorization', `Bearer ${token(asUser)}`).send(body);

const seller = (id: string, vendorId: string | null, vendorStatus = 'ACTIVE', status = 'active') => ({
    ...user(id, 'SELLER'), status, vendor: vendorId ? { id: vendorId, status: vendorStatus } : null
});

beforeEach(() => {
    mockDb.users = [
        user('cust-1', 'CUSTOMER'), user('cust-2', 'CUSTOMER'), seller('seller-1', 'vendor-1'),
        seller('seller-2', 'vendor-2'), seller('seller-pending', 'vendor-p', 'PENDING'),
        seller('seller-rejected', 'vendor-r', 'REJECTED'), seller('seller-novendor', null),
        seller('seller-suspended', 'vendor-s', 'ACTIVE', 'suspended'),
        user('admin-1', 'ADMIN'), user('super-1', 'SUPER_ADMIN')
    ];
    mockDb.vendors = [
        { id: 'vendor-1', ownerId: 'seller-1' }, { id: 'vendor-2', ownerId: 'seller-2' },
        { id: 'vendor-p', ownerId: 'seller-pending' }, { id: 'vendor-r', ownerId: 'seller-rejected' },
        { id: 'vendor-s', ownerId: 'seller-suspended' }
    ];
    mockAuditFail = false;
    mockDb.orders = [order()];
    mockDb.returns = [];
    mockDb.auditLogs = [];
    mockEmails.length = 0;
    mockRefundCalls.length = 0;
    mockOrderLocks.clear();
});

describe('return policy rules', () => {
    const delivered = new Date('2026-10-27T10:00:00Z');

    it('allows a return up to just before 24 hours after delivery', () => {
        expect(() => assertWithinReturnWindow(delivered, new Date(delivered.getTime() + RETURN_WINDOW_MS - 1))).not.toThrow();
    });

    it('rejects a return at exactly 24 hours and later', () => {
        expect(() => assertWithinReturnWindow(delivered, new Date(delivered.getTime() + RETURN_WINDOW_MS)))
            .toThrow(expect.objectContaining({ code: 'RETURN_WINDOW_CLOSED' }));
        expect(() => assertWithinReturnWindow(delivered, new Date(delivered.getTime() + 3 * RETURN_WINDOW_MS)))
            .toThrow(expect.objectContaining({ code: 'RETURN_WINDOW_CLOSED' }));
    });

    it.each([[null], [undefined], ['not-a-date'], [new Date('invalid')], [new Date(Date.now() + 2 * HOUR)]])(
        'rejects a missing, invalid or future delivery timestamp (%p)', (value) => {
            expect(() => assertWithinReturnWindow(value)).toThrow(expect.objectContaining({ code: 'DELIVERY_DATE_UNKNOWN' }));
        });

    it('validates reason and description', () => {
        expect(() => validateReturnInput({ reasonCode: 'BOGUS', description: 'x'.repeat(30) })).toThrow(expect.objectContaining({ code: 'INVALID_REASON' }));
        expect(() => validateReturnInput({ description: 'x'.repeat(30) })).toThrow(expect.objectContaining({ code: 'INVALID_REASON' }));
        expect(() => validateReturnInput({ reasonCode: 'DAMAGED', description: '   ' })).toThrow(expect.objectContaining({ code: 'DESCRIPTION_TOO_SHORT' }));
        expect(() => validateReturnInput({ reasonCode: 'DAMAGED', description: 42 })).toThrow(expect.objectContaining({ code: 'DESCRIPTION_REQUIRED' }));
        expect(() => validateReturnInput({ reasonCode: 'DAMAGED', description: 'x'.repeat(DESCRIPTION_MAX_LENGTH + 1) }))
            .toThrow(expect.objectContaining({ code: 'DESCRIPTION_TOO_LONG' }));
        expect(() => validateReturnInput({ reasonCode: 'OTHER', description: 'Too short here' }))
            .toThrow(expect.objectContaining({ code: 'DESCRIPTION_TOO_SHORT' }));
        expect(validateReturnInput({ reasonCode: 'OTHER', description: 'I ordered it as a gift and the occasion was cancelled.' }).reasonCode).toBe('OTHER');
    });

    it('accepts only up to 3 photos produced by the upload endpoint', () => {
        const ok = ['/uploads/file-1769155993332-383326044.png'];
        expect(validateReturnInput({ ...validBody, images: ok }).images).toEqual(ok);
        for (const bad of [['https://evil.example/x.png'], ['/uploads/../.env'], ['/uploads/file.exe'], ok.concat(ok, ok, ok), 'not-an-array']) {
            expect(() => validateReturnInput({ ...validBody, images: bad })).toThrow(expect.objectContaining({ code: 'INVALID_EVIDENCE' }));
        }
    });

    it('stores reason code and description together and decodes them for display', () => {
        expect(decodeReason('WRONG_SIZE: Too small')).toEqual({ reasonCode: 'WRONG_SIZE', reasonLabel: 'Wrong size or fit', description: 'Too small' });
        expect(decodeReason('Customer requested return via dashboard').reasonCode).toBe('OTHER');
    });
});

describe('POST /api/returns/request — customer return request', () => {
    it('creates a return for an eligible delivered order with a server-calculated refund amount', async () => {
        const res = await post('cust-1', { ...validBody, refundAmount: 999999 });

        expect(res.status).toBe(201);
        expect(res.body.data).toMatchObject({ status: 'REQUESTED', reasonCode: 'DAMAGED', refundAmount: 1200, images: [] });
        expect(theReturn()).toMatchObject({
            orderId: 'order-1', customerId: 'cust-1', refundAmount: 1200,
            reason: 'DAMAGED: The box arrived crushed and the item is broken.'
        });
    });

    it('uses the remaining refundable balance after earlier refunds', async () => {
        mockDb.orders = [order({ paymentStatus: 'PARTIALLY_REFUNDED', refundedAmount: 200 })];

        const res = await post('cust-1', validBody);

        expect(res.status).toBe(201);
        expect(theReturn().refundAmount).toBe(1000);
    });

    it('records 0 to refund for an unpaid (COD, not collected) order', async () => {
        mockDb.orders = [order({ paymentStatus: 'UNPAID', paymentMethod: 'COD', paymentIntentId: null })];

        const res = await post('cust-1', validBody);

        expect(res.status).toBe(201);
        expect(theReturn().refundAmount).toBe(0);
    });

    it('rejects a request after the 24-hour window', async () => {
        mockDb.orders = [order({ deliveredAt: new Date(Date.now() - RETURN_WINDOW_MS - 1000) })];

        const res = await post('cust-1', validBody);

        expect(res.status).toBe(422);
        expect(res.body.code).toBe('RETURN_WINDOW_CLOSED');
        expect(mockDb.returns).toHaveLength(0);
    });

    it('rejects a delivered order without a delivery timestamp', async () => {
        mockDb.orders = [order({ deliveredAt: null })];

        const res = await post('cust-1', validBody);

        expect(res.status).toBe(422);
        expect(res.body.code).toBe('DELIVERY_DATE_UNKNOWN');
        expect(mockDb.returns).toHaveLength(0);
    });

    it.each(['SHIPPED', 'OUT_FOR_DELIVERY', 'CONFIRMED', 'CANCELLED'])('rejects a %s order', async (status) => {
        mockDb.orders = [order({ status })];

        const res = await post('cust-1', validBody);

        expect(res.status).toBe(422);
        expect(res.body.code).toBe('ORDER_NOT_DELIVERED');
        expect(mockDb.returns).toHaveLength(0);
    });

    it("cannot return another customer's order", async () => {
        const res = await post('cust-2', validBody);

        expect(res.status).toBe(404);
        expect(res.body.code).toBe('ORDER_NOT_FOUND');
        expect(mockDb.returns).toHaveLength(0);
    });

    it.each([
        [{ ...validBody, reasonCode: 'FREE_MONEY' }, 'INVALID_REASON'],
        [{ ...validBody, reasonCode: undefined }, 'INVALID_REASON'],
        [{ ...validBody, description: '' }, 'DESCRIPTION_TOO_SHORT'],
        [{ ...validBody, reasonCode: 'OTHER', description: 'No reason given' }, 'DESCRIPTION_TOO_SHORT'],
        [{ ...validBody, description: 'x'.repeat(500) }, 'DESCRIPTION_TOO_LONG'],
        [{ ...validBody, orderId: undefined }, 'ORDER_REQUIRED']
    ])('rejects invalid input %#', async (body, code) => {
        const res = await post('cust-1', body);

        expect(res.status).toBe(400);
        expect(res.body.code).toBe(code);
        expect(mockDb.returns).toHaveLength(0);
    });

    it('rejects a duplicate active return request for the same order', async () => {
        expect((await post('cust-1', validBody)).status).toBe(201);

        const res = await post('cust-1', validBody);

        expect(res.status).toBe(409);
        expect(res.body.code).toBe('RETURN_ALREADY_REQUESTED');
        expect(mockDb.returns).toHaveLength(1);
    });

    it('two simultaneous requests create only one return', async () => {
        const results = await Promise.all([post('cust-1', validBody), post('cust-1', validBody)]);

        expect(results.map(r => r.status).sort()).toEqual([201, 409]);
        expect(mockDb.returns).toHaveLength(1);
    });

    it('allows a new request after an earlier one was rejected (still within the window)', async () => {
        mockDb.returns = [{ id: 'old', orderId: 'order-1', customerId: 'cust-1', status: 'REJECTED', reason: 'DAMAGED: x', images: null, refundAmount: 1200 }];

        const res = await post('cust-1', validBody);

        expect(res.status).toBe(201);
    });

    it('does not trigger a refund', async () => {
        await post('cust-1', validBody);

        expect(mockRefundCalls).toHaveLength(0);
        expect(theReturn().status).toBe('REQUESTED');
    });

    it('responses never include password hashes, reset tokens or the delivery OTP', async () => {
        const res = await post('cust-1', validBody);
        const body = JSON.stringify(res.body);

        expect(body).not.toContain('hashedpasswordvalue');
        expect(body).not.toContain('reset-token-secret');
        expect(body).not.toContain('424242');
    });
});

describe('Admin review — list, approve, reject', () => {
    const seed = (status = 'REQUESTED') => {
        mockDb.returns = [{
            id: 'ret-1', orderId: 'order-1', customerId: 'cust-1', status, refundAmount: 1200,
            reason: 'DEFECTIVE: Does not switch on at all.', images: JSON.stringify(['/uploads/file-1-2.png']),
            approvedBy: null, approvedAt: null, rejectedReason: null, createdAt: new Date()
        }];
    };

    it('admin sees the request with reason, description, evidence and order details', async () => {
        seed();

        const res = await list('admin-1');

        expect(res.status).toBe(200);
        expect(res.body.data).toHaveLength(1);
        expect(res.body.data[0]).toMatchObject({
            id: 'ret-1', status: 'REQUESTED', reasonCode: 'DEFECTIVE', reasonLabel: 'Defective or not working',
            description: 'Does not switch on at all.', images: ['/uploads/file-1-2.png'],
            order: { orderNumber: 'ORD-1', paymentStatus: 'PAID', totalAmount: 1200 },
            customer: { id: 'cust-1', name: 'cust-1', email: 'cust-1@example.com' }
        });
        const body = JSON.stringify(res.body);
        expect(body).not.toContain('hashedpasswordvalue');
        expect(body).not.toContain('reset-token-secret');
        expect(body).not.toContain('424242');
    });

    it('the customer sees their own request and its status; other customers and sellers do not see a REQUESTED return', async () => {
        seed();

        expect((await list('cust-1', '?orderId=order-1')).body.data).toHaveLength(1);
        expect((await list('cust-2')).body.data).toHaveLength(0);
        expect((await list('cust-2', '?orderId=order-1')).body.data).toHaveLength(0);
        expect((await list('seller-1')).body.data).toHaveLength(0);
        expect((await list('seller-2')).body.data).toHaveLength(0);
    });

    it('admin approves a REQUESTED return, the decision is audited, and no refund is issued', async () => {
        seed();

        const res = await patch('admin-1', 'ret-1/approve');

        expect(res.status).toBe(200);
        expect(theReturn()).toMatchObject({ status: 'APPROVED', approvedBy: 'admin-1' });
        expect(mockDb.auditLogs).toEqual([expect.objectContaining({ action: 'RETURN_APPROVED', performedBy: 'admin-1', entityId: 'ret-1' })]);
        expect(mockRefundCalls).toHaveLength(0);
        expect((await list('cust-1')).body.data[0].status).toBe('APPROVED');
    });

    it('admin rejects a REQUESTED return with a reason the customer can see', async () => {
        seed();

        const res = await patch('admin-1', 'ret-1/reject', { reason: 'Photos show the item was used.' });

        expect(res.status).toBe(200);
        expect(theReturn()).toMatchObject({ status: 'REJECTED', rejectedReason: 'Photos show the item was used.' });
        expect(mockDb.auditLogs[0]).toMatchObject({ action: 'RETURN_REJECTED', performedBy: 'admin-1' });
        expect((await list('cust-1')).body.data[0]).toMatchObject({ status: 'REJECTED', rejectedReason: 'Photos show the item was used.' });
    });

    it('a rejection needs a reason', async () => {
        seed();

        const res = await patch('admin-1', 'ret-1/reject', { reason: ' ' });

        expect(res.status).toBe(400);
        expect(theReturn().status).toBe('REQUESTED');
    });

    it.each(['APPROVED', 'REJECTED', 'REFUND_PENDING', 'REFUNDED', 'REFUND_FAILED'])(
        'approve and reject are refused once the return is %s', async (status) => {
            seed(status);

            const approve = await patch('admin-1', 'ret-1/approve');
            const reject = await patch('super-1', 'ret-1/reject', { reason: 'Changing my decision' });

            expect(approve.status).toBe(409);
            expect(reject.status).toBe(409);
            expect(approve.body.code).toBe('INVALID_RETURN_TRANSITION');
            expect(theReturn().status).toBe(status);
            expect(mockDb.auditLogs).toHaveLength(0);
        });

    it('repeated approval applies only once', async () => {
        seed();

        const results = await Promise.all([patch('admin-1', 'ret-1/approve'), patch('super-1', 'ret-1/approve')]);

        expect(results.map(r => r.status).sort()).toEqual([200, 409]);
        expect(mockDb.auditLogs).toHaveLength(1);
    });

    it('an unknown return is a 404', async () => {
        expect((await patch('admin-1', 'missing/approve')).status).toBe(404);
    });

    it.each(['cust-1', 'seller-1'])('%s cannot approve or reject', async (id) => {
        seed();

        expect((await patch(id, 'ret-1/approve')).status).toBe(403);
        expect((await patch(id, 'ret-1/reject', { reason: 'Not allowed here' })).status).toBe(403);
        expect(theReturn().status).toBe('REQUESTED');
    });
});

describe('Return refunds — authorization and repeat protection', () => {
    const seedApproved = (status = 'APPROVED') => {
        mockDb.returns = [{ id: 'ret-1', orderId: 'order-1', customerId: 'cust-1', status, refundAmount: 1200, reason: 'DAMAGED: x', images: null }];
    };
    const refund = (asUser: string) => request(app).post('/api/returns/ret-1/refund').set('Authorization', `Bearer ${token(asUser)}`);

    it.each(['cust-1', 'seller-1', 'admin-1'])('%s cannot issue a refund', async (id) => {
        seedApproved();

        const res = await refund(id);

        expect(res.status).toBe(403);
        expect(mockRefundCalls).toHaveLength(0);
        expect(theReturn().status).toBe('APPROVED');
    });

    it.each(['REQUESTED', 'REFUND_PENDING', 'REFUNDED', 'REJECTED'])(
        'a super admin cannot refund a %s return again (no provider call)', async (status) => {
            seedApproved(status);

            const res = await refund('super-1');

            expect(res.status).toBe(400);
            expect(res.body.code).toBe('RETURN_NOT_APPROVED');
            expect(mockRefundCalls).toHaveLength(0);
        });

    it('the service refuses a refund for a return that is not approved', async () => {
        seedApproved('REQUESTED');

        await expect(returnService.processRefund('ret-1')).rejects.toMatchObject({ code: 'RETURN_NOT_APPROVED' });
        expect(mockRefundCalls).toHaveLength(0);
    });
});

// ---------------------------------------------------------------------------
// Seller receipt confirmation (APPROVED -> RECEIVED) and the refund gate
// ---------------------------------------------------------------------------
describe('Seller receipt confirmation', () => {
    const seedReturn = (id: string, status: string, orderId = 'order-1') => {
        mockDb.returns.push({
            id, orderId, customerId: 'cust-1', status, refundAmount: 1200, reason: 'DAMAGED: Box crushed on arrival.',
            images: null, approvedBy: 'admin-1', approvedAt: new Date(), rejectedReason: null, createdAt: new Date()
        });
    };
    const receive = (asUser: string, id = 'ret-1') =>
        request(app).patch(`/api/returns/${id}/receive`).set('Authorization', `Bearer ${token(asUser)}`);
    const receipts = () => mockDb.auditLogs.filter((a: any) => a.action === 'RETURN_RECEIVED_BY_SELLER');

    it('the owning, approved seller confirms receipt; who and when are recorded; no refund starts', async () => {
        seedReturn('ret-1', 'APPROVED');

        const res = await receive('seller-1');

        expect(res.status).toBe(200);
        expect(theReturn().status).toBe('RECEIVED');
        expect(receipts()).toEqual([expect.objectContaining({
            performedBy: 'seller-1', performerRole: 'SELLER', entity: 'ReturnRequest', entityId: 'ret-1', createdAt: expect.any(Date)
        })]);
        expect(res.body.data).toMatchObject({ status: 'RECEIVED', receivedBy: 'seller-1' });
        expect(res.body.data.receivedAt).toBeTruthy();
        expect(mockRefundCalls).toHaveLength(0);
    });

    it("another seller cannot confirm receipt (the return is 'not found' to them)", async () => {
        seedReturn('ret-1', 'APPROVED');

        const res = await receive('seller-2');

        expect(res.status).toBe(404);
        expect(theReturn().status).toBe('APPROVED');
        expect(receipts()).toHaveLength(0);
    });

    it.each([['seller-pending'], ['seller-rejected'], ['seller-novendor']])(
        '%s (not an approved seller) cannot confirm receipt', async (id) => {
            seedReturn('ret-1', 'APPROVED');

            const res = await receive(id);

            expect(res.status).toBe(403);
            expect(res.body.code).toBe('SELLER_NOT_APPROVED');
            expect(theReturn().status).toBe('APPROVED');
        });

    it('a suspended seller cannot confirm receipt', async () => {
        mockDb.orders = [order({ vendorId: 'vendor-s' })];
        seedReturn('ret-1', 'APPROVED');

        const res = await receive('seller-suspended');

        expect(res.status).toBe(403);
        expect(theReturn().status).toBe('APPROVED');
    });

    it.each(['cust-1', 'admin-1', 'super-1'])('%s cannot confirm receipt', async (id) => {
        seedReturn('ret-1', 'APPROVED');

        const res = await receive(id);

        expect(res.status).toBe(403);
        expect(theReturn().status).toBe('APPROVED');
        expect(receipts()).toHaveLength(0);
    });

    it.each([['REQUESTED', 'INVALID_RETURN_TRANSITION'], ['REJECTED', 'INVALID_RETURN_TRANSITION'],
        ['RECEIVED', 'RETURN_ALREADY_RECEIVED'], ['REFUND_PENDING', 'RETURN_ALREADY_RECEIVED'], ['REFUNDED', 'RETURN_ALREADY_RECEIVED']])(
        'receipt is refused for a %s return', async (status, code) => {
            seedReturn('ret-1', status);

            const res = await receive('seller-1');

            expect(res.status).toBe(409);
            expect(res.body.code).toBe(code);
            expect(theReturn().status).toBe(status);
            expect(receipts()).toHaveLength(0);
        });

    it('two simultaneous confirmations record receipt only once', async () => {
        seedReturn('ret-1', 'APPROVED');

        const results = await Promise.all([receive('seller-1'), receive('seller-1')]);

        expect(results.map(r => r.status).sort()).toEqual([200, 409]);
        expect(theReturn().status).toBe('RECEIVED');
        expect(receipts()).toHaveLength(1);
    });

    it('if the audit record cannot be written, the status does not change', async () => {
        seedReturn('ret-1', 'APPROVED');
        mockAuditFail = true;

        const res = await receive('seller-1');

        expect(res.status).toBe(500);
        expect(theReturn().status).toBe('APPROVED');
        expect(receipts()).toHaveLength(0);
    });

    it('a seller lists only approved-onwards returns on their own orders, without customer contact details', async () => {
        mockDb.orders = [order(), order({ id: 'order-2', orderNumber: 'ORD-2', vendorId: 'vendor-2' }), order({ id: 'order-3', orderNumber: 'ORD-3' })];
        seedReturn('ret-1', 'APPROVED');
        seedReturn('ret-2', 'APPROVED', 'order-2');
        seedReturn('ret-3', 'REQUESTED', 'order-3');

        const res = await list('seller-1');

        expect(res.status).toBe(200);
        expect(res.body.data.map((r: any) => r.id)).toEqual(['ret-1']);
        expect(res.body.data[0].customer).toEqual({ name: 'cust-1' });
        const body = JSON.stringify(res.body);
        for (const secret of ['cust-1@example.com', '9999999999', 'hashedpasswordvalue', 'reset-token-secret', '424242']) {
            expect(body).not.toContain(secret);
        }
        expect((await list('seller-1', '?status=REQUESTED')).body.data).toEqual([]);
        expect((await list('seller-novendor')).body.data).toEqual([]);
    });

    it('admin sees who confirmed receipt and when', async () => {
        seedReturn('ret-1', 'APPROVED');
        await receive('seller-1');

        const res = await list('admin-1');

        expect(res.body.data[0]).toMatchObject({ status: 'RECEIVED', receivedBy: 'seller-1' });
        expect(res.body.data[0].receivedAt).toBeTruthy();
    });

    it('a super admin cannot refund an APPROVED return before receipt (no provider call)', async () => {
        seedReturn('ret-1', 'APPROVED');

        const res = await request(app).post('/api/returns/ret-1/refund').set('Authorization', `Bearer ${token('super-1')}`);

        expect(res.status).toBe(409);
        expect(res.body.code).toBe('RETURN_NOT_RECEIVED');
        expect(theReturn().status).toBe('APPROVED');
        expect(mockRefundCalls).toHaveLength(0);
    });
});
