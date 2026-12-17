/**
 * Payout status safety tests.
 *
 * Fully mocked: an in-memory fake replaces Prisma and the Razorpay client is stubbed,
 * so these tests never touch the database or any payment/payout API.
 */
import request from 'supertest';
import jwt from 'jsonwebtoken';
import app from '../src/core/app';
import { PayoutService } from '../src/feat/payout/service';
import { PaymentController } from '../src/feat/payment/controller';

const mockDb: any = { users: [], payouts: [], vendors: [], orders: [], auditLogs: [] };

// --- Fake transaction support, modelling MySQL row locks taken by SELECT ... FOR UPDATE ---
// Every fake query yields to the event loop, so concurrent requests interleave as they would
// against a real database; only the vendor row lock makes them run one after another.
const mockTick = () => new Promise(resolve => setImmediate(resolve));
// key: a vendor id, or 'ALL' for SELECT ... FROM vendors ORDER BY id FOR UPDATE (every vendor row)
const mockVendorLocks = new Map<string, { tx: number; done: Promise<void> }>();
async function mockAcquireLock(key: string, txId: number): Promise<() => void> {
    for (;;) {
        const blockers = [...mockVendorLocks.entries()]
            .filter(([k, l]) => l.tx !== txId && (key === 'ALL' || k === key || k === 'ALL'))
            .map(([, l]) => l.done);
        if (blockers.length === 0) break;
        await Promise.race(blockers);
    }
    const held = mockVendorLocks.get(key);
    if (held && held.tx === txId) return () => undefined; // re-entrant within one transaction
    let release!: () => void;
    const done = new Promise<void>(resolve => { release = () => { mockVendorLocks.delete(key); resolve(); }; });
    mockVendorLocks.set(key, { tx: txId, done });
    return release;
}
const mockTxLog: string[] = [];
const mockTxOptions: any[] = [];
let mockPayoutSeq = 0;
// The unique index on payouts.transaction_id (migration 20261103120000); off only in control tests
let mockUtrUniqueIndex = true;
// When set, the next settlement write (updateMany with a transactionId) throws this error
let mockSettleWriteError: any = null;

function mockDelegates(log: (op: string) => void) {
    return {
        user: { findUnique: async ({ where }: any) => mockDb.users.find((u: any) => u.id === where.id) || null },
        vendor: {
            findUnique: async ({ where }: any) => {
                await mockTick();
                log('vendor.findUnique');
                const v = mockDb.vendors.find((x: any) => (where.id ? x.id === where.id : x.ownerId === where.ownerId));
                return v ? { ...v } : null;
            },
            findMany: async () => {
                await mockTick();
                log('vendor.findMany');
                return mockDb.vendors.map((v: any) => ({ ...v, owner: { name: `Owner of ${v.id}`, email: `${v.ownerId}@example.com` } }));
            }
        },
        order: {
            findMany: async ({ where }: any) => {
                await mockTick();
                log('order.findMany');
                // Models the payout eligibility filter: equality, deliveredAt.lte or .gt (null never
                // matches) and returnRequests.none over each order's returns
                const blocking: string[] | undefined = where.returnRequests?.none?.status?.in;
                const delivered = (d: Date) => where.deliveredAt.lte
                    ? d.getTime() <= where.deliveredAt.lte.getTime()
                    : d.getTime() > where.deliveredAt.gt.getTime();
                return mockDb.orders
                    .filter((o: any) => o.vendorId === where.vendorId && o.status === where.status &&
                        o.paymentStatus === where.paymentStatus &&
                        o.deliveredAt != null && delivered(o.deliveredAt) &&
                        (!blocking || !(o.returnRequests || []).some((r: any) => blocking.includes(r.status))))
                    .map((o: any) => ({ ...o }));
            }
        },
        auditLog: {
            create: async ({ data }: any) => {
                if (typeof data.changes !== 'undefined' && data.changes !== null && typeof data.changes !== 'string') {
                    throw new Error('AuditLog.changes must be a string'); // text column
                }
                log('auditLog.create');
                const rec = { id: `audit-${mockDb.auditLogs.length + 1}`, createdAt: new Date(), ...data };
                mockDb.auditLogs.push(rec);
                return rec;
            },
            findMany: async ({ where }: any) => mockDb.auditLogs
                .filter((a: any) => a.entity === where.entity && a.entityId === where.entityId && (!where.action?.in || where.action.in.includes(a.action)))
                .map((a: any) => ({ ...a }))
        },
        payout: {
            findUnique: async ({ where, include }: any) => {
                const p = mockDb.payouts.find((x: any) => mockMatch(x, where));
                return p ? mockWithVendor({ ...p }, include) : null;
            },
            findFirst: async ({ where }: any) => {
                const p = mockDb.payouts.find((x: any) => mockMatch(x, where));
                return p ? { ...p } : null;
            },
            findMany: async ({ where = {}, include }: any = {}) => {
                await mockTick();
                log('payout.findMany');
                return mockDb.payouts.filter((x: any) => mockMatch(x, where)).map((x: any) => mockWithVendor({ ...x }, include));
            },
            create: async ({ data }: any) => {
                await mockTick();
                log('payout.create');
                const rec = { id: `payout-new-${++mockPayoutSeq}`, transactionId: null, paidAt: null, rejectionReason: null, paymentMethod: null, paymentRemarks: null, createdAt: new Date(), ...data };
                mockDb.payouts.push(rec);
                return { ...rec };
            },
            updateMany: async ({ where, data }: any) => {
                if (mockSettleWriteError && data.transactionId != null) {
                    const error = mockSettleWriteError;
                    mockSettleWriteError = null;
                    throw error;
                }
                const rows = mockDb.payouts.filter((x: any) => mockMatch(x, where));
                // Models UNIQUE INDEX payouts_transaction_id_key: NULLs never clash; the column's
                // utf8mb4_unicode_ci collation compares case-insensitively
                if (mockUtrUniqueIndex && data.transactionId != null) {
                    const utr = String(data.transactionId).toUpperCase();
                    const clash = mockDb.payouts.some((x: any) => !rows.includes(x) && x.transactionId != null && String(x.transactionId).toUpperCase() === utr);
                    if (clash || rows.length > 1) {
                        log('payout.updateMany:P2002');
                        const { Prisma } = jest.requireActual('@prisma/client');
                        throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed on the constraint: `payouts_transaction_id_key`',
                            { code: 'P2002', clientVersion: 'test', meta: { target: 'payouts_transaction_id_key' } });
                    }
                }
                rows.forEach((r: any) => Object.assign(r, data));
                return { count: rows.length };
            }
        }
    };
}

/** Models include: { vendor: { select } } by copying the selected vendor fields */
function mockWithVendor(rec: any, include: any) {
    const select = include?.vendor?.select;
    if (!select) return rec;
    const v = mockDb.vendors.find((x: any) => x.id === rec.vendorId);
    rec.vendor = v ? Object.fromEntries(Object.keys(select).filter(k => k !== 'owner').map(k => [k, v[k] ?? null])) : null;
    if (rec.vendor && select.owner) rec.vendor.owner = { name: `Owner of ${v.id}`, email: `${v.ownerId}@example.com` };
    return rec;
}

async function mockTransaction(cb: (tx: any) => Promise<any>, options?: any) {
    mockTxOptions.push(options);
    const releases: Array<() => void> = [];
    const txId = mockTxOptions.length;
    const log = (op: string) => mockTxLog.push(`tx${txId}:${op}`);
    const tx = {
        ...mockDelegates(log),
        $queryRaw: async (strings: TemplateStringsArray, ...values: any[]) => {
            const sql = strings.join('?');
            if (!/FOR UPDATE/i.test(sql) || !/FROM vendors/i.test(sql)) throw new Error(`Unexpected raw query: ${sql}`);
            // "SELECT id FROM vendors ORDER BY id FOR UPDATE" locks every vendor row
            const all = !/WHERE/i.test(sql);
            const key = all ? 'ALL' : values[0];
            releases.push(await mockAcquireLock(key, txId));
            log(`lock:${key}`);
            await mockTick();
            return mockDb.vendors.filter((v: any) => all || v.id === key).map((v: any) => ({ id: v.id }));
        }
    };
    try {
        return await cb(tx);
    } finally {
        // Commit or rollback releases the row locks
        releases.forEach(release => release());
    }
}

function mockMatch(rec: any, where: any = {}): boolean {
    return Object.entries(where).every(([key, cond]: [string, any]) => {
        if (cond && typeof cond === 'object' && 'not' in cond) return rec[key] !== cond.not;
        if (cond && typeof cond === 'object' && 'in' in cond) return cond.in.includes(rec[key]);
        return rec[key] === cond;
    });
}

jest.mock('../src/infra/database/client', () => ({
    prisma: {
        ...mockDelegates(() => undefined),
        $transaction: (cb: any, options?: any) => mockTransaction(cb, options),
        $queryRaw: async () => { throw new Error('Row locks must be taken inside a transaction'); },
        $connect: async () => { throw new Error('Real database connections are not allowed in these tests'); }
    }
}));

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
    emailService: { sendEmail: async () => undefined, sendOrderConfirmation: async () => undefined, sendPaymentSuccess: async () => undefined }
}));

/** An approved seller with verified bank details on file */
const mockBank = { status: 'ACTIVE', bankAccountNumber: '123456789012', bankIfscCode: 'HDFC0001234', beneficiaryName: 'Seller One', bankName: 'HDFC Bank', upiId: null, payoutDetailsStatus: 'VERIFIED' };

/** A valid manual payment record (method + date), required with the UTR to mark a payout PAID */
const mockPayment = () => ({ paymentMethod: 'BANK_TRANSFER', paymentDate: new Date().toISOString() });

const token = (id: string) => jwt.sign({ id }, process.env.JWT_SECRET as string);
const user = (id: string, role: string) => ({ id, email: `${id}@example.com`, name: id, role, status: 'active', vendor: null });

// Settling requests get a valid payment method and date unless the test sets its own (or sets
// rawStatusBody to check what happens without them)
const patchStatus = (asUser: string, body: any, payoutId = 'p1') => {
    const settles = ['PAID', 'COMPLETED'].includes(String(body?.status).toUpperCase());
    const sent = settles && !('paymentMethod' in body) && !('paymentDate' in body) ? { ...mockPayment(), ...body } : body;
    return request(app).patch(`/api/payouts/${payoutId}/status`).set('Authorization', `Bearer ${token(asUser)}`).send(sent);
};
const rawPatchStatus = (asUser: string, body: any, payoutId = 'p1') =>
    request(app).patch(`/api/payouts/${payoutId}/status`).set('Authorization', `Bearer ${token(asUser)}`).send(body);

const payout = (id = 'p1') => mockDb.payouts.find((p: any) => p.id === id);

function seedPayout(overrides: any = {}) {
    // Settling re-checks the eligible balance: give the default vendor ample payable earnings
    if (!mockDb.vendors.some((v: any) => v.id === 'vendor-1')) {
        mockDb.vendors.push({ id: 'vendor-1', ownerId: 'seller-1', storeName: 'vendor-1', commissionRate: 10, ...mockBank });
        mockDb.orders.push({ id: 'order-seed', vendorId: 'vendor-1', status: 'DELIVERED', paymentStatus: 'PAID', deliveredAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000), vendorEarnings: 100000 });
    }
    mockDb.payouts.push({
        id: 'p1', vendorId: 'vendor-1', amount: 1500, status: 'PENDING',
        transactionId: null, paidAt: null, rejectionReason: null, ...overrides
    });
}

beforeEach(() => {
    mockDb.users = [
        user('super-1', 'SUPER_ADMIN'),
        user('admin-1', 'ADMIN'),
        user('seller-1', 'SELLER'),
        user('cust-1', 'CUSTOMER')
    ];
    mockDb.payouts = [];
    mockDb.vendors = [];
    mockDb.orders = [];
    mockDb.auditLogs = [];
    mockUtrUniqueIndex = true;
    mockSettleWriteError = null;
    mockVendorLocks.clear();
    mockTxLog.length = 0;
    mockTxOptions.length = 0;
});

describe('PATCH /api/payouts/:id/status — role enforcement', () => {
    it.each([['admin-1', 'ADMIN'], ['seller-1', 'SELLER'], ['cust-1', 'CUSTOMER']])(
        'denies %s (%s) and leaves the payout unchanged', async (id) => {
            seedPayout();

            const res = await patchStatus(id, { status: 'PAID', transactionId: 'UTR1234567890' });

            expect(res.status).toBe(403);
            expect(payout()).toMatchObject({ status: 'PENDING', transactionId: null, paidAt: null });
        });

    it('the service itself also refuses a non-super-admin (defence in depth)', async () => {
        seedPayout();

        await expect(PayoutService.updatePayoutStatus('p1', 'PAID', null, 'ADMIN' as any, { transactionId: 'UTR1234567890', ...mockPayment() }))
            .rejects.toMatchObject({ statusCode: 403 });
        expect(payout().status).toBe('PENDING');
    });
});

describe('PATCH /api/payouts/:id/status — transfer reference (UTR)', () => {
    it('requires a transfer reference to mark a payout PAID', async () => {
        seedPayout();

        const res = await patchStatus('super-1', { status: 'PAID' });

        expect(res.status).toBe(400);
        expect(payout()).toMatchObject({ status: 'PENDING', transactionId: null, paidAt: null });
    });

    it.each(['', '   ', 'abc', 'has spaces 123', 'UTR#123456', 'x'.repeat(41), 12345678])(
        'rejects an invalid transfer reference %p for COMPLETED', async (ref) => {
            seedPayout();

            const res = await patchStatus('super-1', { status: 'COMPLETED', transactionId: ref });

            expect(res.status).toBe(400);
            expect(payout().status).toBe('PENDING');
        });

    it('records PAID with the UTR and paidAt, and says no money was transferred by the system', async () => {
        seedPayout();

        const res = await patchStatus('super-1', { status: 'PAID', transactionId: ' hdfc0001234567 ' });

        expect(res.status).toBe(200);
        expect(payout()).toMatchObject({ status: 'PAID', transactionId: 'HDFC0001234567' });
        expect(payout().paidAt).toBeInstanceOf(Date);
        expect(res.body.message).toMatch(/did not transfer any money/);
    });

    it('accepts the reference under the "utr" field too', async () => {
        seedPayout({ status: 'PROCESSING' });

        const res = await patchStatus('super-1', { status: 'COMPLETED', utr: 'SBIN998877665544' });

        expect(res.status).toBe(200);
        expect(payout()).toMatchObject({ status: 'COMPLETED', transactionId: 'SBIN998877665544' });
    });

    it('rejects a transfer reference already recorded on another payout', async () => {
        seedPayout({ id: 'p0', status: 'PAID', transactionId: 'UTR1234567890' });
        seedPayout({ id: 'p1' });

        const res = await patchStatus('super-1', { status: 'PAID', transactionId: 'utr1234567890' });

        expect(res.status).toBe(409);
        expect(payout('p1').status).toBe('PENDING');
    });

    it('does not need a reference for non-settling changes', async () => {
        seedPayout();

        const res = await patchStatus('super-1', { status: 'PROCESSING' });

        expect(res.status).toBe(200);
        expect(payout()).toMatchObject({ status: 'PROCESSING', transactionId: null, paidAt: null });
    });
});

describe('PATCH /api/payouts/:id/status — status validation and transitions', () => {
    it('rejects an unknown status value', async () => {
        seedPayout();

        const res = await patchStatus('super-1', { status: 'SENT' });

        expect(res.status).toBe(400);
        expect(payout().status).toBe('PENDING');
    });

    it.each([
        ['PAID', 'PAID'],
        ['PAID', 'COMPLETED'],
        ['PAID', 'PENDING'],
        ['PAID', 'PROCESSING'],
        ['PAID', 'REJECTED'],
        ['COMPLETED', 'PAID'],
        ['COMPLETED', 'PENDING'],
        ['COMPLETED', 'REJECTED'],
        ['REJECTED', 'PAID'],
        ['REJECTED', 'PENDING'],
        ['PROCESSING', 'PENDING']
    ])('rejects %s -> %s and keeps the existing record', async (from, to) => {
        seedPayout({ status: from, transactionId: from === 'PAID' || from === 'COMPLETED' ? 'UTR1111111111' : null });

        const res = await patchStatus('super-1', { status: to, transactionId: 'UTR2222222222' });

        expect(res.status).toBe(409);
        expect(payout().status).toBe(from);
        if (from === 'PAID' || from === 'COMPLETED') {
            expect(payout().transactionId).toBe('UTR1111111111'); // reference never overwritten
        }
    });

    it.each([
        ['PENDING', 'PROCESSING'],
        ['PENDING', 'REJECTED'],
        ['PROCESSING', 'REJECTED']
    ])('allows %s -> %s', async (from, to) => {
        seedPayout({ status: from });

        const res = await patchStatus('super-1', { status: to, rejectionReason: 'Bank details mismatch' });

        expect(res.status).toBe(200);
        expect(payout().status).toBe(to);
    });

    it('FAILED is no longer an alias for REJECTED: a PENDING payout cannot be marked FAILED', async () => {
        seedPayout();

        const res = await patchStatus('super-1', { status: 'FAILED', rejectionReason: 'Invalid IFSC' });

        expect(res.status).toBe(409);
        expect(payout()).toMatchObject({ status: 'PENDING', rejectionReason: null });
    });

    it('cannot mark the same payout paid twice under concurrent requests', async () => {
        seedPayout();

        const [a, b] = await Promise.allSettled([
            PayoutService.updatePayoutStatus('p1', 'PAID', null, 'SUPER_ADMIN' as any, { transactionId: 'UTRAAAA11111', ...mockPayment() }),
            PayoutService.updatePayoutStatus('p1', 'PAID', null, 'SUPER_ADMIN' as any, { transactionId: 'UTRBBBB22222', ...mockPayment() })
        ]);

        expect([a, b].filter(r => r.status === 'fulfilled')).toHaveLength(1);
        expect([a, b].filter(r => r.status === 'rejected')).toHaveLength(1);
        expect(payout().status).toBe('PAID');
    });

    it('returns 404 for an unknown payout', async () => {
        const res = await patchStatus('super-1', { status: 'PROCESSING' }, 'missing');

        expect(res.status).toBe(404);
    });
});

// ---------------------------------------------------------------------------
// Payout request reservation (concurrency)
// ---------------------------------------------------------------------------
const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000);

/** A vendor with `earnings` of settled (delivered, paid, past cooling-off) order earnings */
function seedVendor(id: string, ownerId: string, earnings: number) {
    mockDb.vendors.push({ id, ownerId, storeName: id, commissionRate: 10, ...mockBank });
    mockDb.orders.push({ id: `order-${id}`, vendorId: id, status: 'DELIVERED', paymentStatus: 'PAID', deliveredAt: daysAgo(10), vendorEarnings: earnings });
}

const reserved = (vendorId: string) => mockDb.payouts
    .filter((p: any) => p.vendorId === vendorId && ['PENDING', 'PROCESSING', 'PAID', 'COMPLETED'].includes(p.status))
    .reduce((sum: number, p: any) => sum + p.amount, 0);

describe('PayoutService.createPayoutRequest — concurrent reservations', () => {
    it('control: the fake reproduces the race when the re-check is not locked (the previous implementation)', async () => {
        seedVendor('vendor-1', 'seller-1', 1000);
        const { prisma } = jest.requireMock('../src/infra/database/client');

        // The previous logic: re-check through the shared client inside a transaction, no row lock
        const unlockedRequest = (amount: number) => prisma.$transaction(async (tx: any) => {
            const { pendingBalance } = await PayoutService.getVendorBalance('vendor-1');
            if (amount > pendingBalance) throw new Error('Insufficient balance');
            return tx.payout.create({ data: { vendorId: 'vendor-1', amount, status: 'PENDING' } });
        });

        await Promise.allSettled([unlockedRequest(600), unlockedRequest(600)]);

        expect(reserved('vendor-1')).toBe(1200); // over-reserved: what the lock now prevents
    });

    it('two simultaneous requests cannot reserve more than the available balance', async () => {
        seedVendor('vendor-1', 'seller-1', 1000);

        const results = await Promise.allSettled([
            PayoutService.createPayoutRequest('vendor-1', 600),
            PayoutService.createPayoutRequest('vendor-1', 600)
        ]);

        expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
        const rejected = results.filter(r => r.status === 'rejected') as PromiseRejectedResult[];
        expect(rejected).toHaveLength(1);
        expect(rejected[0].reason.message).toMatch(/Insufficient balance/);
        expect(mockDb.payouts).toHaveLength(1);
        expect(reserved('vendor-1')).toBe(600);
    });

    it('many simultaneous requests reserve at most the available balance', async () => {
        seedVendor('vendor-1', 'seller-1', 1200);

        const results = await Promise.allSettled(
            Array.from({ length: 5 }, () => PayoutService.createPayoutRequest('vendor-1', 500))
        );

        expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(2);
        expect(reserved('vendor-1')).toBe(1000);
        expect(reserved('vendor-1')).toBeLessThanOrEqual(1200);
    });

    it('locks the vendor row before re-reading the balance, under READ COMMITTED', async () => {
        seedVendor('vendor-1', 'seller-1', 1000);

        await PayoutService.createPayoutRequest('vendor-1', 600);

        expect(mockTxOptions).toEqual([{ isolationLevel: 'ReadCommitted' }]);
        const txOps = mockTxLog.filter(op => op.startsWith('tx1:'));
        expect(txOps[0]).toBe('tx1:lock:vendor-1');
        expect(txOps).toEqual(expect.arrayContaining(['tx1:order.findMany', 'tx1:payout.findMany', 'tx1:payout.create']));
        expect(txOps.indexOf('tx1:payout.findMany')).toBeLessThan(txOps.indexOf('tx1:payout.create'));
    });

    it('requests for different vendors do not block each other', async () => {
        seedVendor('vendor-1', 'seller-1', 1000);
        seedVendor('vendor-2', 'seller-2', 1000);

        const results = await Promise.allSettled([
            PayoutService.createPayoutRequest('vendor-1', 1000),
            PayoutService.createPayoutRequest('vendor-2', 1000)
        ]);

        expect(results.every(r => r.status === 'fulfilled')).toBe(true);
        expect(reserved('vendor-1')).toBe(1000);
        expect(reserved('vendor-2')).toBe(1000);
    });

    it('a sequential request after a reservation sees the reduced balance', async () => {
        seedVendor('vendor-1', 'seller-1', 1000);

        await PayoutService.createPayoutRequest('vendor-1', 600);
        await expect(PayoutService.createPayoutRequest('vendor-1', 600)).rejects.toThrow(/Insufficient balance/);
        expect(reserved('vendor-1')).toBe(600);
    });

    it.each([-500, 0, Number.NaN, Number.POSITIVE_INFINITY, '600', null, undefined])(
        'rejects the invalid amount %p with 400 and reserves nothing', async (amount) => {
            seedVendor('vendor-1', 'seller-1', 1000);

            await expect(PayoutService.createPayoutRequest('vendor-1', amount as any))
                .rejects.toMatchObject({ statusCode: 400, code: 'INVALID_AMOUNT' });
            expect(mockDb.payouts).toHaveLength(0);
        });
});

// ---------------------------------------------------------------------------
// Suspended accounts
// ---------------------------------------------------------------------------
const suspend = (id: string, status = 'suspended') => { mockDb.users.find((u: any) => u.id === id).status = status; };
const postAs = (asUser: string, path: string, body: any = {}) =>
    request(app).post(path).set('Authorization', `Bearer ${token(asUser)}`).send(body);

describe('Suspended accounts — payouts', () => {
    it.each(['suspended', 'SUSPENDED', 'Suspended'])('a seller with status %p cannot request a payout', async (status) => {
        seedVendor('vendor-1', 'seller-1', 1000);
        suspend('seller-1', status);

        const res = await postAs('seller-1', '/api/payouts/request', { amount: 600 });

        expect(res.status).toBe(403);
        expect(res.body.code).toBe('ACCOUNT_SUSPENDED');
        expect(mockDb.payouts).toHaveLength(0);
    });

    it('an active seller can still request a payout', async () => {
        seedVendor('vendor-1', 'seller-1', 1000);

        const res = await postAs('seller-1', '/api/payouts/request', { amount: 600 });

        expect(res.status).toBe(201);
        expect(reserved('vendor-1')).toBe(600);
    });

    it('a suspended seller can still read their payout history', async () => {
        seedVendor('vendor-1', 'seller-1', 1000);
        suspend('seller-1', 'SUSPENDED');

        const res = await request(app).get('/api/payouts').set('Authorization', `Bearer ${token('seller-1')}`);

        expect(res.status).toBe(200);
    });

    it('a suspended super admin cannot change payout status', async () => {
        seedPayout();
        suspend('super-1', 'SUSPENDED');

        const res = await patchStatus('super-1', { status: 'PAID', transactionId: 'UTR1234567890' });

        expect(res.status).toBe(403);
        expect(res.body.code).toBe('ACCOUNT_SUSPENDED');
        expect(payout()).toMatchObject({ status: 'PENDING', transactionId: null, paidAt: null });
    });
});

describe('Suspended accounts — payments', () => {
    const checkoutBody = { items: [{ productId: 'product-1', quantity: 1, price: 100 }], shippingAddress: { pincode: '560001' } };

    it.each(['/api/payments/create-intent', '/api/payments/create-razorpay-order'])(
        'a suspended customer cannot start a payment via %s', async (path) => {
            suspend('cust-1', 'SUSPENDED');

            const res = await postAs('cust-1', path, checkoutBody);

            expect(res.status).toBe(403);
            expect(res.body.code).toBe('ACCOUNT_SUSPENDED');
        });

    it('payment verification is not blocked for a suspended customer (an already-made payment must still be matched)', async () => {
        suspend('cust-1', 'SUSPENDED');

        const res = await postAs('cust-1', '/api/payments/verify-payment', {});

        // Rejected for the missing details, not for the account status
        expect(res.status).toBe(400);
        expect(res.body.code).not.toBe('ACCOUNT_SUSPENDED');
    });

    it.each(['suspended', 'SUSPENDED'])('the controller check also blocks status %p (defence in depth)', async (status) => {
        const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
        const next = jest.fn();

        await PaymentController.createPaymentIntent({ user: { id: 'cust-1', status }, body: checkoutBody } as any, res, next);

        expect(res.status).toHaveBeenCalledWith(403);
        expect(next).not.toHaveBeenCalled();
    });
});

// ---------------------------------------------------------------------------
// Payout eligibility: delivered + paid + 7 full 24h periods + no open return
// ---------------------------------------------------------------------------
const HOLD_MS = 7 * 24 * 60 * 60 * 1000;

function seedOrderFor(vendorId: string, overrides: any = {}) {
    if (!mockDb.vendors.some((v: any) => v.id === vendorId)) {
        mockDb.vendors.push({ id: vendorId, ownerId: `owner-${vendorId}`, storeName: vendorId, commissionRate: 10, ...mockBank });
    }
    const rec = {
        // A fixed date well before both the fixed test clock below and the real clock, so the
        // default order is past the hold whichever "now" a test uses
        id: `o-${mockDb.orders.length + 1}`, vendorId, status: 'DELIVERED', paymentStatus: 'PAID',
        deliveredAt: new Date('2026-10-01T00:00:00.000Z'), vendorEarnings: 100, returnRequests: [], ...overrides
    };
    mockDb.orders.push(rec);
    return rec;
}

describe('Payout eligibility', () => {
    const NOW = new Date('2026-10-29T12:00:00.000Z');
    const earnings = () => PayoutService.getEligibleEarnings('vendor-1', undefined, NOW);

    it('is not eligible 1 ms before seven full 24-hour periods have passed', async () => {
        seedOrderFor('vendor-1', { deliveredAt: new Date(NOW.getTime() - HOLD_MS + 1) });

        expect(await earnings()).toBe(0);
    });

    it('is eligible at exactly seven full 24-hour periods', async () => {
        seedOrderFor('vendor-1', { deliveredAt: new Date(NOW.getTime() - HOLD_MS) });

        expect(await earnings()).toBe(100);
    });

    it('six days and 23 hours is not eligible; eight days is', async () => {
        seedOrderFor('vendor-1', { deliveredAt: new Date(NOW.getTime() - (6 * 24 + 23) * 3600_000), vendorEarnings: 50 });
        seedOrderFor('vendor-1', { deliveredAt: new Date(NOW.getTime() - 8 * 24 * 3600_000), vendorEarnings: 70 });

        expect(await earnings()).toBe(70);
    });

    it('an order with no delivery time is not eligible', async () => {
        seedOrderFor('vendor-1', { deliveredAt: null });

        expect(await earnings()).toBe(0);
    });

    it.each(['PENDING', 'CONFIRMED', 'SHIPPED', 'OUT_FOR_DELIVERY', 'CANCELLED', 'REFUNDED'])(
        'an order in status %s is not eligible', async (status) => {
            seedOrderFor('vendor-1', { status });

            expect(await earnings()).toBe(0);
        });

    it.each(['UNPAID', 'REFUND_PENDING', 'REFUND_FAILED', 'REFUNDED', 'PARTIALLY_REFUNDED'])(
        'payment status %s is not eligible (PARTIALLY_REFUNDED is a temporary, documented exclusion)', async (paymentStatus) => {
            seedOrderFor('vendor-1', { paymentStatus });

            expect(await earnings()).toBe(0);
        });

    it('a delivered COD order is not eligible (it is never PAID in the app)', async () => {
        seedOrderFor('vendor-1', { paymentMethod: 'COD', paymentStatus: 'UNPAID' });

        expect(await earnings()).toBe(0);
    });

    it.each(['REQUESTED', 'APPROVED', 'RECEIVED', 'REFUND_PENDING', 'REFUND_FAILED', 'PICKUP_SCHEDULED', 'PICKED_UP'])(
        'an open return in status %s blocks the order', async (status) => {
            seedOrderFor('vendor-1', { returnRequests: [{ status }] });

            expect(await earnings()).toBe(0);
        });

    it('a REJECTED return does not block the order', async () => {
        seedOrderFor('vendor-1', { returnRequests: [{ status: 'REJECTED' }] });

        expect(await earnings()).toBe(100);
    });

    it('a rejected return followed by a new open one blocks the order', async () => {
        seedOrderFor('vendor-1', { returnRequests: [{ status: 'REJECTED' }, { status: 'REQUESTED' }] });

        expect(await earnings()).toBe(0);
    });

    it("blocks only the order with the open return, not the seller's other orders", async () => {
        seedOrderFor('vendor-1', { vendorEarnings: 300, returnRequests: [{ status: 'APPROVED' }] });
        seedOrderFor('vendor-1', { vendorEarnings: 200 });

        expect(await earnings()).toBe(200);
    });

    it('the query sent to the database encodes every rule', () => {
        const where: any = PayoutService.eligibleOrderWhere('vendor-1', NOW);

        expect(where).toMatchObject({ vendorId: 'vendor-1', status: 'DELIVERED', paymentStatus: 'PAID' });
        expect(where.deliveredAt.lte.getTime()).toBe(NOW.getTime() - HOLD_MS);
        expect([...where.returnRequests.none.status.in].sort()).toEqual(
            ['APPROVED', 'PICKED_UP', 'PICKUP_SCHEDULED', 'RECEIVED', 'REFUND_FAILED', 'REFUND_PENDING', 'REQUESTED']);
        expect(where.returnRequests.none.status.in).not.toContain('REJECTED');
    });

    it('the seller balance and payout requests use the same rule', async () => {
        seedOrderFor('vendor-1', { vendorEarnings: 900, returnRequests: [{ status: 'RECEIVED' }] });
        seedOrderFor('vendor-1', { vendorEarnings: 600, deliveredAt: daysAgo(6) });
        seedOrderFor('vendor-1', { vendorEarnings: 550 });

        expect((await PayoutService.getVendorBalance('vendor-1')).pendingBalance).toBe(550);
        await expect(PayoutService.createPayoutRequest('vendor-1', 600)).rejects.toThrow(/Insufficient balance/);
        await PayoutService.createPayoutRequest('vendor-1', 550);
        expect(reserved('vendor-1')).toBe(550);
    });
});

// ---------------------------------------------------------------------------
// Settlement (PAID / COMPLETED) re-checks the eligible balance under the vendor lock
// ---------------------------------------------------------------------------
describe('Payout settlement re-checks the eligible balance', () => {
    const settle = (id: string, utr: string, status = 'PAID') =>
        PayoutService.updatePayoutStatus(id, status, null, 'SUPER_ADMIN' as any, { transactionId: utr, ...mockPayment() });

    it('refuses to settle a payout larger than the eligible balance and changes nothing', async () => {
        seedVendor('vendor-1', 'seller-1', 1000);
        seedPayout({ id: 'p1', amount: 1500 });

        const res = await patchStatus('super-1', { status: 'PAID', transactionId: 'UTR1234567890' });

        expect(res.status).toBe(409);
        expect(res.body.message).toMatch(/currently eligible balance is ₹1000\.00, less than the payout amount of ₹1500\.00/);
        expect(payout('p1')).toMatchObject({ status: 'PENDING', transactionId: null, paidAt: null });
    });

    it.each(['PAID', 'COMPLETED'])('refuses %s when an open return has since blocked the earnings', async (status) => {
        seedVendor('vendor-1', 'seller-1', 800);
        await PayoutService.createPayoutRequest('vendor-1', 800);
        const requested = mockDb.payouts[0];
        mockDb.orders[0].returnRequests = [{ status: 'REQUESTED' }];

        await expect(settle(requested.id, 'UTR5555566666', status)).rejects.toMatchObject({ statusCode: 409, code: 'INSUFFICIENT_ELIGIBLE_BALANCE' });
        expect(requested.status).toBe('PENDING');

        // Once the return is rejected the earnings are eligible again
        mockDb.orders[0].returnRequests = [{ status: 'REJECTED' }];
        await settle(requested.id, 'UTR5555566666', status);
        expect(requested).toMatchObject({ status, transactionId: 'UTR5555566666' });
    });

    it('counts payouts already settled', async () => {
        seedVendor('vendor-1', 'seller-1', 1000);
        seedPayout({ id: 'p0', amount: 700, status: 'PAID', transactionId: 'UTR0000000001' });
        seedPayout({ id: 'p1', amount: 400 });
        seedPayout({ id: 'p2', amount: 300 });

        await expect(settle('p1', 'UTR0000000002')).rejects.toMatchObject({ code: 'INSUFFICIENT_ELIGIBLE_BALANCE' });
        await settle('p2', 'UTR0000000003');

        expect(payout('p1').status).toBe('PENDING');
        expect(payout('p2').status).toBe('PAID');
    });

    it('control: without the lock, two concurrent settlements would overspend', async () => {
        seedVendor('vendor-1', 'seller-1', 1000);
        seedPayout({ id: 'p1', amount: 600 });
        seedPayout({ id: 'p2', amount: 600 });
        const { prisma } = jest.requireMock('../src/infra/database/client');

        // Check-then-write with no row lock: both read the same balance before either writes
        const unlockedSettle = (id: string) => prisma.$transaction(async (tx: any) => {
            await mockTick();
            const eligible = await PayoutService.getEligibleEarnings('vendor-1', tx);
            const settled = (await tx.payout.findMany({ where: { vendorId: 'vendor-1', status: { in: ['PAID', 'COMPLETED'] } } }))
                .reduce((s: number, p: any) => s + p.amount, 0);
            const p = await tx.payout.findUnique({ where: { id } });
            if (p.amount > eligible - settled) throw new Error('insufficient');
            await mockTick();
            await tx.payout.updateMany({ where: { id, status: 'PENDING' }, data: { status: 'PAID' } });
        });

        await Promise.allSettled([unlockedSettle('p1'), unlockedSettle('p2')]);

        expect(mockDb.payouts.filter((p: any) => p.status === 'PAID')).toHaveLength(2); // what the lock prevents
    });

    it('two concurrent settlements cannot overspend the same eligible balance', async () => {
        seedVendor('vendor-1', 'seller-1', 1000);
        seedPayout({ id: 'p1', amount: 600 });
        seedPayout({ id: 'p2', amount: 600 });

        const results = await Promise.allSettled([settle('p1', 'UTRAAAA00001'), settle('p2', 'UTRBBBB00002')]);

        expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
        const rejected = results.filter(r => r.status === 'rejected') as PromiseRejectedResult[];
        expect(rejected).toHaveLength(1);
        expect(rejected[0].reason.code).toBe('INSUFFICIENT_ELIGIBLE_BALANCE');
        const settled = mockDb.payouts.filter((p: any) => p.status === 'PAID').reduce((s: number, p: any) => s + p.amount, 0);
        expect(settled).toBe(600);
    });

    it('many concurrent settlements settle at most the eligible balance', async () => {
        seedVendor('vendor-1', 'seller-1', 1000);
        for (let i = 1; i <= 5; i++) seedPayout({ id: `p${i}`, amount: 300 });

        await Promise.allSettled([1, 2, 3, 4, 5].map(i => settle(`p${i}`, `UTRCONC0000${i}`)));

        const settled = mockDb.payouts.filter((p: any) => p.status === 'PAID').reduce((s: number, p: any) => s + p.amount, 0);
        expect(settled).toBe(900);
    });

    it("locks only this seller's vendor row before re-reading the balance, under READ COMMITTED", async () => {
        seedVendor('vendor-1', 'seller-1', 1000);
        seedPayout({ id: 'p1', amount: 500 });

        await settle('p1', 'UTR7777788888');

        expect(mockTxOptions).toEqual([{ isolationLevel: 'ReadCommitted' }]);
        const txOps = mockTxLog.filter(op => op.startsWith('tx1:'));
        expect(txOps[0]).toBe('tx1:lock:vendor-1');
        expect(txOps).not.toContain('tx1:lock:ALL'); // never every vendor row
        expect(txOps).toEqual(expect.arrayContaining(['tx1:order.findMany', 'tx1:payout.findMany']));
    });

    it('rejecting or moving to PROCESSING does not need a balance', async () => {
        seedVendor('vendor-1', 'seller-1', 0);
        seedPayout({ id: 'p1', amount: 900 });
        seedPayout({ id: 'p2', amount: 900 });

        await PayoutService.updatePayoutStatus('p1', 'REJECTED', 'Return opened', 'SUPER_ADMIN' as any);
        await PayoutService.updatePayoutStatus('p2', 'PROCESSING', null, 'SUPER_ADMIN' as any);

        expect(payout('p1').status).toBe('REJECTED');
        expect(payout('p2').status).toBe('PROCESSING');
    });

    it('still validates the UTR before checking the balance', async () => {
        seedVendor('vendor-1', 'seller-1', 0);
        seedPayout({ id: 'p1', amount: 900 });

        await expect(settle('p1', 'bad')).rejects.toMatchObject({ statusCode: 400, code: 'TRANSFER_REFERENCE_REQUIRED' });
    });
});

// ---------------------------------------------------------------------------
// Bank details: masked everywhere; full details only via the audited SUPER_ADMIN endpoint
// ---------------------------------------------------------------------------
describe('Payout bank details', () => {
    const getAs = (asUser: string, path: string) => request(app).get(path).set('Authorization', `Bearer ${token(asUser)}`);

    it.each(['super-1', 'admin-1', 'seller-1'])('GET /api/payouts as %s returns only the masked account number', async (asUser) => {
        seedPayout();

        const res = await getAs(asUser, '/api/payouts');

        expect(res.status).toBe(200);
        expect(JSON.stringify(res.body)).not.toContain('123456789012');
        expect(res.body.data[0].vendor).toMatchObject({ bankAccountNumber: 'XXXXXXXX9012', bankAccountLast4: '9012', bankIfscCode: 'HDFC0001234' });
    });

    it('a super admin gets the full details, uncached, and the access is audited', async () => {
        seedPayout();

        const res = await getAs('super-1', '/api/payouts/p1/bank-details');

        expect(res.status).toBe(200);
        expect(res.headers['cache-control']).toBe('no-store');
        expect(res.body.data).toMatchObject({ payoutId: 'p1', accountNumber: '123456789012', ifsc: 'HDFC0001234', beneficiaryName: 'Seller One' });
        expect(mockDb.auditLogs).toHaveLength(1);
        expect(mockDb.auditLogs[0]).toMatchObject({ performedBy: 'super-1', action: 'VIEW_PAYOUT_BANK_DETAILS', entity: 'Payout', entityId: 'p1' });
        expect(mockDb.auditLogs[0].changes).not.toContain('123456789012');
    });

    it.each(['admin-1', 'seller-1', 'cust-1'])('%s cannot get the full details and nothing is logged as viewed', async (asUser) => {
        seedPayout();

        const res = await getAs(asUser, '/api/payouts/p1/bank-details');

        expect(res.status).toBe(403);
        expect(JSON.stringify(res.body)).not.toContain('123456789012');
        expect(mockDb.auditLogs).toHaveLength(0);
    });

    it('the service also refuses a non-super-admin (defence in depth)', async () => {
        seedPayout();

        await expect(PayoutService.getPayoutBankDetails('p1', { id: 'admin-1', role: 'ADMIN' }))
            .rejects.toMatchObject({ statusCode: 403 });
    });

    it('returns nothing when the access cannot be audited', async () => {
        seedPayout();
        const { prisma } = jest.requireMock('../src/infra/database/client');
        const original = prisma.auditLog.create;
        prisma.auditLog.create = async () => { throw new Error('audit write failed'); };
        try {
            const res = await getAs('super-1', '/api/payouts/p1/bank-details');

            expect(res.status).toBe(500);
            expect(JSON.stringify(res.body)).not.toContain('123456789012');
        } finally {
            prisma.auditLog.create = original;
        }
    });

    it('an unknown payout is a 404', async () => {
        expect((await getAs('super-1', '/api/payouts/missing/bank-details')).status).toBe(404);
    });
});

// ---------------------------------------------------------------------------
// Audit trail and rejection reasons
// ---------------------------------------------------------------------------
describe('Payout audit trail', () => {
    it('records who settled a payout, with the UTR, in the same transaction', async () => {
        seedPayout();

        const res = await patchStatus('super-1', { status: 'PAID', transactionId: 'UTR1234567890' });

        expect(res.status).toBe(200);
        expect(mockDb.auditLogs).toHaveLength(1);
        expect(mockDb.auditLogs[0]).toMatchObject({ performedBy: 'super-1', performerRole: 'SUPER_ADMIN', action: 'PAYOUT_SETTLED', entityId: 'p1' });
        expect(JSON.parse(mockDb.auditLogs[0].changes)).toMatchObject({ from: 'PENDING', to: 'PAID', amount: 1500, transactionId: 'UTR1234567890' });
        expect(mockTxLog).toEqual(expect.arrayContaining(['tx1:auditLog.create']));
    });

    it.each([['PROCESSING', null], ['REJECTED', 'No transfer was made: account closed']])(
        'records a change to %s with its reason', async (status, reason) => {
            seedPayout();

            const res = await patchStatus('super-1', { status, rejectionReason: reason });

            expect(res.status).toBe(200);
            expect(mockDb.auditLogs).toHaveLength(1);
            expect(mockDb.auditLogs[0]).toMatchObject({ performedBy: 'super-1', action: 'PAYOUT_STATUS_CHANGE', reason });
            expect(JSON.parse(mockDb.auditLogs[0].changes)).toMatchObject({ from: 'PENDING', to: status });
        });

    it('a refused settlement writes no audit entry', async () => {
        seedVendor('vendor-1', 'seller-1', 100);
        seedPayout({ amount: 1500 });

        expect((await patchStatus('super-1', { status: 'PAID', transactionId: 'UTR1234567890' })).status).toBe(409);
        expect(mockDb.auditLogs).toHaveLength(0);
    });

    it.each([undefined, '', '  ', 'no', 'x'.repeat(192)])('rejecting needs a reason (%p is refused)', async (reason) => {
        seedPayout({ status: 'PROCESSING' });

        const res = await patchStatus('super-1', { status: 'REJECTED', rejectionReason: reason });

        expect(res.status).toBe(400);
        expect(payout()).toMatchObject({ status: 'PROCESSING', rejectionReason: null });
        expect(mockDb.auditLogs).toHaveLength(0);
    });
});

// ---------------------------------------------------------------------------
// One UTR cannot be recorded twice, even for different sellers at the same moment:
// per-seller locks plus the unique index on payouts.transaction_id
// ---------------------------------------------------------------------------
describe('Settlement locking and unique transfer references', () => {
    const settle = (id: string, utr: string) =>
        PayoutService.updatePayoutStatus(id, 'PAID', null, 'SUPER_ADMIN' as any, { transactionId: utr, ...mockPayment() });

    function twoSellers() {
        seedVendor('vendor-1', 'seller-1', 1000);
        seedVendor('vendor-2', 'seller-2', 1000);
        seedPayout({ id: 'p1', vendorId: 'vendor-1', amount: 500 });
        seedPayout({ id: 'p2', vendorId: 'vendor-2', amount: 500 });
    }

    it('control: without the unique index, per-seller locks alone record the same UTR on two sellers’ payouts', async () => {
        twoSellers();
        mockUtrUniqueIndex = false;
        const { prisma } = jest.requireMock('../src/infra/database/client');

        // Each settlement locks only its own seller's row, so the "not already used" checks interleave
        const perSellerSettle = (id: string, vendorId: string) => prisma.$transaction(async (tx: any) => {
            await tx.$queryRaw`SELECT id FROM vendors WHERE id = ${vendorId} FOR UPDATE`;
            const reused = await tx.payout.findFirst({ where: { transactionId: 'UTRSHARED0001', id: { not: id } } });
            if (reused) throw new Error('in use');
            await mockTick();
            await tx.payout.updateMany({ where: { id, status: 'PENDING' }, data: { status: 'PAID', transactionId: 'UTRSHARED0001' } });
        });

        await Promise.allSettled([perSellerSettle('p1', 'vendor-1'), perSellerSettle('p2', 'vendor-2')]);

        expect(mockDb.payouts.filter((p: any) => p.transactionId === 'UTRSHARED0001')).toHaveLength(2);
    });

    it('two sellers’ payouts settled at the same moment with the same UTR: exactly one succeeds', async () => {
        twoSellers();

        const results = await Promise.allSettled([settle('p1', 'UTRSHARED0001'), settle('p2', 'UTRSHARED0001')]);

        expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
        const rejected = results.filter(r => r.status === 'rejected') as PromiseRejectedResult[];
        expect(rejected[0].reason).toMatchObject({ statusCode: 409, code: 'TRANSFER_REFERENCE_IN_USE' });
        expect(mockDb.payouts.filter((p: any) => p.transactionId === 'UTRSHARED0001')).toHaveLength(1);
        // Both passed the "not already used" check; the unique index stopped the second write
        expect(mockTxLog.filter(op => op.endsWith(':payout.updateMany:P2002'))).toHaveLength(1);
        // The refused settlement left its payout untouched and wrote no audit entry
        const loser = mockDb.payouts.find((p: any) => p.transactionId !== 'UTRSHARED0001');
        expect(loser).toMatchObject({ status: 'PENDING', transactionId: null, paidAt: null });
        expect(mockDb.auditLogs).toHaveLength(1);
    });

    it('settlements for different sellers lock different rows and do not wait for each other', async () => {
        twoSellers();
        const { prisma } = jest.requireMock('../src/infra/database/client');

        // Another transaction holds seller 2's vendor row (as a payout request or checkout insert might)
        let finish!: () => void;
        const held = new Promise<void>(resolve => { finish = resolve; });
        let locked!: () => void;
        const isLocked = new Promise<void>(resolve => { locked = resolve; });
        const holder = prisma.$transaction(async (tx: any) => {
            await tx.$queryRaw`SELECT id FROM vendors WHERE id = ${'vendor-2'} FOR UPDATE`;
            locked();
            await held;
        });
        await isLocked;

        await settle('p1', 'UTRSELLER0001'); // would hang here if settlements locked every vendor row

        expect(payout('p1').status).toBe('PAID');
        finish();
        await holder;
    });

    it('unpaid payouts keep a NULL reference, and any number of them can exist', async () => {
        seedVendor('vendor-1', 'seller-1', 5000);
        for (let i = 1; i <= 4; i++) seedPayout({ id: `p${i}`, amount: 500 });
        await PayoutService.updatePayoutStatus('p3', 'REJECTED', 'No transfer was made', 'SUPER_ADMIN' as any);

        await settle('p1', 'UTRNULLS00001');

        expect(mockDb.payouts.filter((p: any) => p.transactionId === null)).toHaveLength(3);
        expect(payout('p3')).toMatchObject({ status: 'REJECTED', transactionId: null });
    });

    const p2002 = (target: unknown) => {
        const { Prisma } = jest.requireActual('@prisma/client');
        return new Prisma.PrismaClientKnownRequestError('Unique constraint failed',
            { code: 'P2002', clientVersion: 'test', meta: target === undefined ? undefined : { target } });
    };

    it.each([
        ['the MySQL index name', 'payouts_transaction_id_key'],
        ['the column name', ['transaction_id']],
        ['the field name', ['transactionId']]
    ])('a unique-constraint error naming %s is reported as TRANSFER_REFERENCE_IN_USE', async (_label, target) => {
        seedPayout();
        mockSettleWriteError = p2002(target);

        const res = await patchStatus('super-1', { status: 'PAID', transactionId: 'UTR1234567890' });

        expect(res.status).toBe(409);
        expect(res.body.message).toBe('This transfer reference is already recorded on another payout');
        expect(payout('p1')).toMatchObject({ status: 'PENDING', transactionId: null, paidAt: null });
        expect(mockDb.auditLogs).toHaveLength(0);

        // The service error carries the code
        mockSettleWriteError = p2002(target);
        await expect(settle('p1', 'UTR1234567890')).rejects.toMatchObject({ statusCode: 409, code: 'TRANSFER_REFERENCE_IN_USE' });
    });

    it.each([
        ['another index', 'payouts_other_column_key'],
        ['other fields', ['status']],
        ['a name that only contains transaction_id', 'payouts_transaction_id_vendor_id_key'],
        ['no target', undefined]
    ])('an unrelated unique-constraint error (%s) is re-thrown unchanged', async (_label, target) => {
        seedPayout();
        const error = p2002(target);
        mockSettleWriteError = error;

        await expect(settle('p1', 'UTR1234567890')).rejects.toBe(error);
        expect(payout('p1')).toMatchObject({ status: 'PENDING', transactionId: null, paidAt: null });
        expect(mockDb.auditLogs).toHaveLength(0);
    });

    it('isTransferReferenceConflict ignores errors that are not P2002', () => {
        expect(PayoutService.isTransferReferenceConflict({ code: 'P2003', meta: { target: 'payouts_transaction_id_key' } })).toBe(false);
        expect(PayoutService.isTransferReferenceConflict(new Error('boom'))).toBe(false);
        expect(PayoutService.isTransferReferenceConflict(null)).toBe(false);
        expect(PayoutService.isTransferReferenceConflict(undefined)).toBe(false);
    });

    it('a reference differing only in letter case counts as the same reference', async () => {
        twoSellers();
        await settle('p1', 'UTRCASE00001');

        await expect(settle('p2', 'utrcase00001')).rejects.toMatchObject({ statusCode: 409, code: 'TRANSFER_REFERENCE_IN_USE' });
        expect(payout('p2').status).toBe('PENDING');
    });

    it('different UTRs for different sellers both settle', async () => {
        twoSellers();

        const results = await Promise.allSettled([settle('p1', 'UTRSELLER0001'), settle('p2', 'UTRSELLER0002')]);

        expect(results.every(r => r.status === 'fulfilled')).toBe(true);
    });

    it('a settlement waits for a payout request holding the seller lock, and sees its reservation', async () => {
        seedVendor('vendor-1', 'seller-1', 1200);
        seedPayout({ id: 'p1', amount: 600 });

        // The request (600, above the 500 minimum) and the settlement (600) together fit in 1200;
        // whichever runs second must see the first one's committed result
        const [request, settlement] = await Promise.allSettled([
            PayoutService.createPayoutRequest('vendor-1', 600),
            settle('p1', 'UTRWAIT000001')
        ]);

        expect(request.status).toBe('fulfilled');
        expect(settlement.status).toBe('fulfilled');
        expect(reserved('vendor-1')).toBe(1200);
        await expect(PayoutService.createPayoutRequest('vendor-1', 600)).rejects.toThrow(/Insufficient balance/);
    });
});

// ---------------------------------------------------------------------------
// Payout requests need an approved seller with bank details
// ---------------------------------------------------------------------------
describe('Payout request preconditions', () => {
    it('a seller whose account is not approved cannot request a payout', async () => {
        seedVendor('vendor-1', 'seller-1', 1000);
        mockDb.vendors[0].status = 'PENDING';

        const res = await postAs('seller-1', '/api/payouts/request', { amount: 600 });

        expect(res.status).toBe(403);
        expect(res.body.code).toBe('SELLER_NOT_ACTIVE');
        expect(mockDb.payouts).toHaveLength(0);
    });

    it.each(['bankAccountNumber', 'bankIfscCode'])('a seller without %s cannot request a payout', async (field) => {
        seedVendor('vendor-1', 'seller-1', 1000);
        mockDb.vendors[0][field] = null;

        const res = await postAs('seller-1', '/api/payouts/request', { amount: 600 });

        expect(res.status).toBe(400);
        expect(res.body.code).toBe('BANK_DETAILS_MISSING');
        expect(mockDb.payouts).toHaveLength(0);
    });
});

// ---------------------------------------------------------------------------
// Payables view and Super Admin payout creation
// ---------------------------------------------------------------------------
describe('Seller payables and Super Admin payout creation', () => {
    const getPayables = (asUser: string) => request(app).get('/api/payouts/payables').set('Authorization', `Bearer ${token(asUser)}`);
    const createFor = (asUser: string, vendorId = 'vendor-1') =>
        request(app).post(`/api/payouts/vendor/${vendorId}`).set('Authorization', `Bearer ${token(asUser)}`).send({});
    const superActor = { id: 'super-1', role: 'SUPER_ADMIN' };
    const row = (body: any, vendorId = 'vendor-1') => body.data.payables.find((p: any) => p.vendorId === vendorId);
    /** A vendor like the old seller accounts: no bank account number or IFSC on file */
    const withoutDetails = (vendorId = 'vendor-1') => {
        const v = mockDb.vendors.find((x: any) => x.id === vendorId);
        v.bankAccountNumber = null;
        v.bankIfscCode = null;
    };

    describe('GET /api/payouts/payables', () => {
        it('shows a seller with eligible earnings, with the order details and no bank details', async () => {
            seedOrderFor('vendor-1', { orderNumber: 'ORD-A', vendorEarnings: 676.3, deliveredAt: daysAgo(40) });
            seedOrderFor('vendor-1', { orderNumber: 'ORD-B', vendorEarnings: 831.1, deliveredAt: daysAgo(29) });

            const res = await getPayables('super-1');

            expect(res.status).toBe(200);
            expect(res.headers['cache-control']).toBe('no-store');
            expect(row(res.body)).toMatchObject({
                storeName: 'vendor-1', payableNow: 1507.4, onHold: 0, eligibleOrderCount: 2, heldOrderCount: 0,
                payoutDetailsStatus: 'COMPLETE', missingPayoutDetails: [], reservedOrPaid: 0
            });
            expect(row(res.body).eligibleOrders.map((o: any) => o.orderNumber).sort()).toEqual(['ORD-A', 'ORD-B']);
            expect(res.body.data.totals).toMatchObject({ payableNow: 1507.4, onHold: 0, sellers: 1, sellersMissingPayoutDetails: 0 });
            expect(JSON.stringify(res.body)).not.toContain('123456789012');
            expect(JSON.stringify(res.body)).not.toContain('HDFC0001234');
        });

        it('shows earnings still in the seven-day hold as on hold, not payable, with the release time', async () => {
            const deliveredAt = daysAgo(2);
            seedOrderFor('vendor-1', { orderNumber: 'ORD-NEW', vendorEarnings: 803.2, deliveredAt });

            const res = await getPayables('super-1');

            expect(row(res.body)).toMatchObject({ payableNow: 0, onHold: 803.2, eligibleOrderCount: 0, heldOrderCount: 1 });
            const releaseAt = deliveredAt.getTime() + HOLD_MS;
            expect(new Date(row(res.body).nextReleaseAt).getTime()).toBe(releaseAt);
            expect(new Date(row(res.body).heldOrders[0].payableFrom).getTime()).toBe(releaseAt);
        });

        it('lists a seller without payout details with their full payable balance, flagged MISSING', async () => {
            seedOrderFor('vendor-1', { vendorEarnings: 900 });
            withoutDetails();

            const res = await getPayables('admin-1');

            expect(res.status).toBe(200);
            expect(row(res.body)).toMatchObject({
                payableNow: 900, payoutDetailsStatus: 'MISSING', missingPayoutDetails: ['bankAccountNumber', 'bankIfscCode', 'upiId']
            });
            expect(res.body.data.totals.sellersMissingPayoutDetails).toBe(1);
        });

        it('uses the same rules as the seller balance: returns, unpaid and undelivered orders are excluded; reservations are subtracted', async () => {
            seedOrderFor('vendor-1', { vendorEarnings: 500 });
            seedOrderFor('vendor-1', { vendorEarnings: 300, returnRequests: [{ status: 'REQUESTED' }] });
            seedOrderFor('vendor-1', { vendorEarnings: 200, paymentStatus: 'UNPAID' });
            seedOrderFor('vendor-1', { vendorEarnings: 100, status: 'SHIPPED' });
            seedOrderFor('vendor-1', { vendorEarnings: 40, deliveredAt: daysAgo(1), returnRequests: [{ status: 'APPROVED' }] });
            mockDb.payouts.push({ id: 'p-old', vendorId: 'vendor-1', amount: 150, status: 'PAID', transactionId: 'UTROLD000001' });

            const res = await getPayables('super-1');

            expect(row(res.body)).toMatchObject({ eligibleEarnings: 500, reservedOrPaid: 150, payableNow: 350, onHold: 0, eligibleOrderCount: 1, heldOrderCount: 0 });
            expect(row(res.body).payableNow).toBe((await PayoutService.getVendorBalance('vendor-1')).pendingBalance);
        });

        it('leaves out sellers with no delivered, paid orders', async () => {
            seedOrderFor('vendor-1', { vendorEarnings: 100 });
            seedOrderFor('vendor-2', { vendorEarnings: 100, status: 'SHIPPED' });

            const res = await getPayables('super-1');

            expect(res.body.data.payables.map((p: any) => p.vendorId)).toEqual(['vendor-1']);
        });

        it('is read-only', async () => {
            seedOrderFor('vendor-1', { vendorEarnings: 900 });

            await getPayables('super-1');

            expect(mockDb.payouts).toHaveLength(0);
            expect(mockDb.auditLogs).toHaveLength(0);
        });
    });

    describe('POST /api/payouts/vendor/:vendorId', () => {
        it('reserves the whole payable balance as a PENDING payout, audited in the same transaction', async () => {
            seedOrderFor('vendor-1', { vendorEarnings: 676.3 });
            seedOrderFor('vendor-1', { vendorEarnings: 831.1 });
            seedOrderFor('vendor-1', { vendorEarnings: 803.2, deliveredAt: daysAgo(1) }); // on hold: not included

            const res = await createFor('super-1');

            expect(res.status).toBe(201);
            expect(res.body.data).toMatchObject({ vendorId: 'vendor-1', amount: 1507.4, status: 'PENDING', transactionId: null });
            expect(res.body.missingPayoutDetails).toEqual([]);
            expect(mockTxOptions).toEqual([{ isolationLevel: 'ReadCommitted' }]);
            const txOps = mockTxLog.filter(op => op.startsWith('tx1:'));
            expect(txOps[0]).toBe('tx1:lock:vendor-1');
            expect(txOps.indexOf('tx1:payout.findMany')).toBeLessThan(txOps.indexOf('tx1:payout.create'));
            expect(mockDb.auditLogs).toHaveLength(1);
            expect(mockDb.auditLogs[0]).toMatchObject({ performedBy: 'super-1', action: 'PAYOUT_CREATED', entity: 'Payout', entityId: res.body.data.id });
            expect(JSON.parse(mockDb.auditLogs[0].changes)).toMatchObject({ vendorId: 'vendor-1', amount: 1507.4 });

            // The reserved amount is no longer payable; the held order is still on hold
            const after = await getPayables('super-1');
            expect(row(after.body)).toMatchObject({ payableNow: 0, reservedOrPaid: 1507.4, onHold: 803.2 });
        });

        it('creates the payout for a seller without payout details, and says it cannot be paid yet', async () => {
            seedOrderFor('vendor-1', { vendorEarnings: 900 });
            withoutDetails();

            const res = await createFor('super-1');

            expect(res.status).toBe(201);
            expect(res.body.data).toMatchObject({ amount: 900, status: 'PENDING' });
            expect(res.body.missingPayoutDetails).toEqual(['bankAccountNumber', 'bankIfscCode', 'upiId']);
            expect(res.body.message).toMatch(/cannot be marked paid until they add them/);
        });

        it('allows an amount below the seller-request minimum', async () => {
            seedOrderFor('vendor-1', { vendorEarnings: 120 });

            const res = await createFor('super-1');

            expect(res.status).toBe(201);
            expect(res.body.data.amount).toBe(120);
        });

        it('refuses when nothing is payable (only held earnings) and creates nothing', async () => {
            seedOrderFor('vendor-1', { vendorEarnings: 803.2, deliveredAt: daysAgo(3) });

            const res = await createFor('super-1');

            expect(res.status).toBe(409);
            expect(res.body.message).toMatch(/no payable balance/);
            expect(mockDb.payouts).toHaveLength(0);
            expect(mockDb.auditLogs).toHaveLength(0);
        });

        it('returns 404 for an unknown vendor', async () => {
            const res = await createFor('super-1', 'no-such-vendor');

            expect(res.status).toBe(404);
            expect(mockDb.payouts).toHaveLength(0);
        });
    });

    describe('duplicate payout prevention', () => {
        it('a second creation for the same seller finds nothing left to pay', async () => {
            seedOrderFor('vendor-1', { vendorEarnings: 1000 });

            expect((await createFor('super-1')).status).toBe(201);
            const second = await createFor('super-1');

            expect(second.status).toBe(409);
            expect(second.body.message).toMatch(/no payable balance/);
            expect(mockDb.payouts).toHaveLength(1);
            expect(reserved('vendor-1')).toBe(1000);
        });

        it('two simultaneous creations for the same seller reserve the balance once', async () => {
            seedOrderFor('vendor-1', { vendorEarnings: 1000 });

            const results = await Promise.allSettled([
                PayoutService.createVendorPayout('vendor-1', superActor),
                PayoutService.createVendorPayout('vendor-1', superActor)
            ]);

            expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
            const rejected = results.filter(r => r.status === 'rejected') as PromiseRejectedResult[];
            expect(rejected[0].reason).toMatchObject({ statusCode: 409, code: 'NOTHING_PAYABLE' });
            expect(mockDb.payouts).toHaveLength(1);
            expect(reserved('vendor-1')).toBe(1000);
        });

        it('a Super Admin creation and a seller self-request at the same moment never exceed the balance', async () => {
            seedVendor('vendor-1', 'seller-1', 1000);

            const results = await Promise.allSettled([
                PayoutService.createPayoutRequest('vendor-1', 600),
                PayoutService.createVendorPayout('vendor-1', superActor)
            ]);

            expect(results.some(r => r.status === 'fulfilled')).toBe(true);
            expect(reserved('vendor-1')).toBe(1000);
        });

        it('after a seller request, the Super Admin can only reserve the remainder', async () => {
            seedVendor('vendor-1', 'seller-1', 1000);
            const sellerRes = await postAs('seller-1', '/api/payouts/request', { amount: 600 });
            expect(sellerRes.status).toBe(201); // the seller self-request flow still works

            const res = await createFor('super-1');

            expect(res.status).toBe(201);
            expect(res.body.data.amount).toBe(400);
            expect(reserved('vendor-1')).toBe(1000);
            await expect(PayoutService.createPayoutRequest('vendor-1', 500)).rejects.toThrow(/Insufficient balance/);
        });

        it('a rejected payout returns its amount to the payable balance', async () => {
            seedOrderFor('vendor-1', { vendorEarnings: 1000 });
            const created = await createFor('super-1');
            await PayoutService.updatePayoutStatus(created.body.data.id, 'REJECTED', 'Seller asked to wait', 'SUPER_ADMIN' as any);

            const res = await getPayables('super-1');

            expect(row(res.body).payableNow).toBe(1000);
        });
    });

    describe('marking a payout PAID needs payout details and a UTR', () => {
        it('refuses PAID and COMPLETED while the seller has no payout details, and changes nothing', async () => {
            seedOrderFor('vendor-1', { vendorEarnings: 900 });
            withoutDetails();
            const created = await createFor('super-1');
            const id = created.body.data.id;

            for (const status of ['PAID', 'COMPLETED']) {
                const res = await patchStatus('super-1', { status, transactionId: 'UTR1234567890' }, id);
                expect(res.status).toBe(409);
                expect(res.body.message).toMatch(/no payout details on file/);
            }
            expect(payout(id)).toMatchObject({ status: 'PENDING', transactionId: null, paidAt: null });
            expect(mockDb.auditLogs.map((a: any) => a.action)).toEqual(['PAYOUT_CREATED']);
        });

        it.each([['bankAccountNumber'], ['bankIfscCode']])('refuses PAID when only %s is missing', async (field) => {
            seedOrderFor('vendor-1', { vendorEarnings: 900 });
            mockDb.vendors[0][field] = '   ';
            const created = await createFor('super-1');

            await expect(PayoutService.updatePayoutStatus(created.body.data.id, 'PAID', null, 'SUPER_ADMIN' as any, { transactionId: 'UTR1234567890', ...mockPayment() }))
                .rejects.toMatchObject({ statusCode: 409, code: 'PAYOUT_DETAILS_MISSING' });
        });

        it('still requires a UTR once the details are added, then records PAID', async () => {
            seedOrderFor('vendor-1', { vendorEarnings: 900 });
            withoutDetails();
            const id = (await createFor('super-1')).body.data.id;
            Object.assign(mockDb.vendors[0], { bankAccountNumber: '123456789012', bankIfscCode: 'HDFC0001234' });

            expect((await patchStatus('super-1', { status: 'PAID' }, id)).status).toBe(400);
            expect(payout(id).status).toBe('PENDING');

            const res = await patchStatus('super-1', { status: 'PAID', transactionId: 'UTR1234567890' }, id);
            expect(res.status).toBe(200);
            expect(payout(id)).toMatchObject({ status: 'PAID', transactionId: 'UTR1234567890' });
        });

        it('moving to PROCESSING or rejecting does not need payout details', async () => {
            seedOrderFor('vendor-1', { vendorEarnings: 2000 });
            withoutDetails();
            mockDb.payouts.push({ id: 'pa', vendorId: 'vendor-1', amount: 500, status: 'PENDING', transactionId: null });
            mockDb.payouts.push({ id: 'pb', vendorId: 'vendor-1', amount: 500, status: 'PENDING', transactionId: null });

            expect((await patchStatus('super-1', { status: 'PROCESSING' }, 'pa')).status).toBe(200);
            expect((await patchStatus('super-1', { status: 'REJECTED', rejectionReason: 'No payout details' }, 'pb')).status).toBe(200);
        });
    });

    describe('authorization', () => {
        it.each([['super-1', 200], ['admin-1', 200], ['seller-1', 403], ['cust-1', 403]])(
            'GET /api/payouts/payables as %s -> %i', async (asUser, expected) => {
                seedOrderFor('vendor-1', { vendorEarnings: 900 });

                expect((await getPayables(asUser)).status).toBe(expected);
            });

        it('GET /api/payouts/payables without a token is 401', async () => {
            expect((await request(app).get('/api/payouts/payables')).status).toBe(401);
        });

        it.each(['admin-1', 'seller-1', 'cust-1'])('POST /api/payouts/vendor/:vendorId is refused for %s and creates nothing', async (asUser) => {
            seedOrderFor('vendor-1', { vendorEarnings: 900 });
            mockDb.vendors[0].ownerId = 'seller-1'; // even the seller who owns the vendor

            const res = await createFor(asUser);

            expect(res.status).toBe(403);
            expect(mockDb.payouts).toHaveLength(0);
            expect(mockDb.auditLogs).toHaveLength(0);
        });

        it('POST /api/payouts/vendor/:vendorId without a token is 401', async () => {
            seedOrderFor('vendor-1', { vendorEarnings: 900 });

            expect((await request(app).post('/api/payouts/vendor/vendor-1')).status).toBe(401);
            expect(mockDb.payouts).toHaveLength(0);
        });

        it('a suspended Super Admin cannot create a payout', async () => {
            seedOrderFor('vendor-1', { vendorEarnings: 900 });
            suspend('super-1', 'SUSPENDED');

            const res = await createFor('super-1');

            expect(res.status).toBe(403);
            expect(res.body.code).toBe('ACCOUNT_SUSPENDED');
            expect(mockDb.payouts).toHaveLength(0);
        });

        it('the service refuses the wrong roles too (defence in depth)', async () => {
            seedOrderFor('vendor-1', { vendorEarnings: 900 });

            for (const role of ['ADMIN', 'SELLER', 'CUSTOMER']) {
                await expect(PayoutService.createVendorPayout('vendor-1', { id: 'x', role })).rejects.toMatchObject({ statusCode: 403 });
            }
            for (const role of ['SELLER', 'CUSTOMER']) {
                await expect(PayoutService.getPayables(role as any)).rejects.toMatchObject({ statusCode: 403 });
            }
            await expect(PayoutService.getPayables('ADMIN' as any)).resolves.toMatchObject({ totals: { sellers: 1 } });
            expect(mockDb.payouts).toHaveLength(0);
        });
    });
});

// ---------------------------------------------------------------------------
// Manual payment record, verified destinations, FAILED and ON_HOLD
// ---------------------------------------------------------------------------
describe('Manual payout statuses and payment records', () => {
    const getAs = (asUser: string, path: string) => request(app).get(path).set('Authorization', `Bearer ${token(asUser)}`);
    const vendor = () => mockDb.vendors.find((v: any) => v.id === 'vendor-1');
    const today = () => new Date().toISOString();
    const daysFromNow = (d: number) => new Date(Date.now() + d * 24 * 60 * 60 * 1000).toISOString();
    const pay = (overrides: any = {}) => ({ status: 'PAID', transactionId: 'UTR1234567890', paymentMethod: 'BANK_TRANSFER', paymentDate: today(), ...overrides });

    describe('marking PAID needs the method, date and verified details', () => {
        it.each([
            ['no payment method', { paymentMethod: undefined }],
            ['an unknown payment method', { paymentMethod: 'CHEQUE' }],
            ['no payment date', { paymentDate: undefined }],
            ['an invalid payment date', { paymentDate: 'not-a-date' }],
            ['a payment date in the future', { paymentDate: daysFromNow(3) }],
            ['remarks over 500 characters', { remarks: 'x'.repeat(501) }],
            ['remarks that are not text', { remarks: 12345 }]
        ])('refuses PAID with %s (400) and changes nothing', async (_label, overrides) => {
            seedPayout();

            const res = await rawPatchStatus('super-1', pay(overrides));

            expect(res.status).toBe(400);
            expect(payout()).toMatchObject({ status: 'PENDING', transactionId: null, paidAt: null });
            expect(payout().paymentMethod).toBeUndefined();
            expect(mockDb.auditLogs).toHaveLength(0);
        });

        it('refuses a payment date before the payout was created', async () => {
            seedPayout({ createdAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000) });

            const res = await rawPatchStatus('super-1', pay({ paymentDate: daysFromNow(-10) }));

            expect(res.status).toBe(400);
            expect(payout().status).toBe('PENDING');
        });

        it.each([[null], ['PENDING'], ['REJECTED']])('refuses PAID when the payout details verification is %p (409)', async (verification) => {
            seedPayout();
            vendor().payoutDetailsStatus = verification;

            const res = await rawPatchStatus('super-1', pay());

            expect(res.status).toBe(409);
            expect(res.body.message).toMatch(/not verified/);
            expect(payout()).toMatchObject({ status: 'PENDING', transactionId: null, paidAt: null });
            expect(mockDb.auditLogs).toHaveLength(0);
        });

        it('refuses PAID by UPI when the seller has no UPI ID, even with verified bank details', async () => {
            seedPayout();

            const res = await rawPatchStatus('super-1', pay({ paymentMethod: 'UPI' }));

            expect(res.status).toBe(409);
            expect(res.body.message).toMatch(/UPI ID/);
            expect(payout().status).toBe('PENDING');
        });

        it('refuses PAID by bank transfer when the seller only has a UPI ID', async () => {
            seedPayout();
            Object.assign(vendor(), { bankAccountNumber: null, bankIfscCode: null, upiId: 'seller.one@okhdfc' });

            const res = await rawPatchStatus('super-1', pay());

            expect(res.status).toBe(409);
            expect(payout().status).toBe('PENDING');
        });

        it('records a verified UPI payment: method, entered date, remarks, UTR, with a masked audit entry', async () => {
            seedPayout({ status: 'PROCESSING' });
            vendor().upiId = 'seller.one@okhdfc';
            const paymentDate = new Date(Date.now() - 60 * 60 * 1000).toISOString();

            const res = await rawPatchStatus('super-1', pay({ paymentMethod: 'upi', paymentDate, remarks: '  Paid from business UPI  ' }));

            expect(res.status).toBe(200);
            expect(payout()).toMatchObject({
                status: 'PAID', transactionId: 'UTR1234567890', paymentMethod: 'UPI', paymentRemarks: 'Paid from business UPI'
            });
            expect(payout().paidAt.toISOString()).toBe(paymentDate);
            expect(mockDb.auditLogs).toHaveLength(1);
            const changes = JSON.parse(mockDb.auditLogs[0].changes);
            expect(changes).toMatchObject({ to: 'PAID', paymentMethod: 'UPI', paymentDate, paidTo: { upiId: 'seXXXXXXXX@okhdfc' } });
            expect(mockDb.auditLogs[0].changes).not.toContain('seller.one@okhdfc');
        });

        it('a bank-transfer payment audits the masked account number only', async () => {
            seedPayout();

            expect((await rawPatchStatus('super-1', pay())).status).toBe(200);

            const changes = JSON.parse(mockDb.auditLogs[0].changes);
            expect(changes.paidTo).toEqual({ bankAccountNumber: 'XXXXXXXX9012', bankIfscCode: 'HDFC0001234' });
            expect(mockDb.auditLogs[0].changes).not.toContain('123456789012');
        });

        it('a PAID payout cannot be paid again, and its record is never overwritten', async () => {
            seedPayout();
            expect((await rawPatchStatus('super-1', pay())).status).toBe(200);
            const recorded = { ...payout() };

            const again = await rawPatchStatus('super-1', pay({ transactionId: 'UTR9999999999', paymentMethod: 'UPI' }));

            expect(again.status).toBe(409);
            expect(payout()).toMatchObject({ status: 'PAID', transactionId: recorded.transactionId, paymentMethod: 'BANK_TRANSFER' });
        });
    });

    describe('FAILED', () => {
        it('a PROCESSING payout can be marked FAILED with a reason; the amount returns to the balance', async () => {
            seedVendor('vendor-1', 'seller-1', 1000);
            mockDb.payouts.push({ id: 'p1', vendorId: 'vendor-1', amount: 800, status: 'PROCESSING', transactionId: null, paidAt: null, rejectionReason: null });
            expect((await PayoutService.getVendorBalance('vendor-1')).pendingBalance).toBe(200);

            const res = await rawPatchStatus('super-1', { status: 'FAILED', rejectionReason: 'Transfer bounced: account closed' });

            expect(res.status).toBe(200);
            expect(payout()).toMatchObject({ status: 'FAILED', rejectionReason: 'Transfer bounced: account closed', transactionId: null });
            expect((await PayoutService.getVendorBalance('vendor-1')).pendingBalance).toBe(1000);
            expect(mockDb.auditLogs[0]).toMatchObject({ action: 'PAYOUT_STATUS_CHANGE', reason: 'Transfer bounced: account closed' });
        });

        it('needs a reason', async () => {
            seedPayout({ status: 'PROCESSING' });

            const res = await rawPatchStatus('super-1', { status: 'FAILED' });

            expect(res.status).toBe(400);
            expect(payout().status).toBe('PROCESSING');
        });

        it.each(['PENDING', 'PROCESSING', 'PAID', 'ON_HOLD', 'REJECTED'])('FAILED is final: FAILED -> %s is refused', async (to) => {
            seedPayout({ status: 'FAILED', rejectionReason: 'Bounced' });

            const res = await rawPatchStatus('super-1', { ...pay(), status: to, rejectionReason: 'Try again' });

            expect(res.status).toBe(409);
            expect(payout().status).toBe('FAILED');
        });
    });

    describe('ON_HOLD', () => {
        it.each(['PENDING', 'PROCESSING'])('a %s payout can be put ON_HOLD with a reason', async (from) => {
            seedPayout({ status: from });

            const res = await rawPatchStatus('super-1', { status: 'ON_HOLD', rejectionReason: 'Seller must correct the IFSC' });

            expect(res.status).toBe(200);
            expect(payout()).toMatchObject({ status: 'ON_HOLD', rejectionReason: 'Seller must correct the IFSC' });
            expect(JSON.parse(mockDb.auditLogs[0].changes)).toMatchObject({ from, to: 'ON_HOLD' });
        });

        it('needs a reason', async () => {
            seedPayout({ status: 'PROCESSING' });

            expect((await rawPatchStatus('super-1', { status: 'ON_HOLD' })).status).toBe(400);
            expect(payout().status).toBe('PROCESSING');
        });

        it('keeps the amount reserved, so it cannot be requested again', async () => {
            seedVendor('vendor-1', 'seller-1', 1000);
            mockDb.payouts.push({ id: 'p1', vendorId: 'vendor-1', amount: 800, status: 'ON_HOLD', transactionId: null, paidAt: null, rejectionReason: 'Hold' });

            expect((await PayoutService.getVendorBalance('vendor-1')).pendingBalance).toBe(200);
            const res = await postAs('seller-1', '/api/payouts/request', { amount: 600 });

            expect(res.status).not.toBe(201);
            expect(mockDb.payouts).toHaveLength(1);
        });

        it('resumes to PROCESSING (clearing the hold reason, kept in the audit log) and can then be paid', async () => {
            seedPayout({ status: 'ON_HOLD', rejectionReason: 'Seller must correct the IFSC' });

            const resumed = await rawPatchStatus('super-1', { status: 'PROCESSING' });
            expect(resumed.status).toBe(200);
            expect(payout()).toMatchObject({ status: 'PROCESSING', rejectionReason: null });

            expect((await rawPatchStatus('super-1', pay())).status).toBe(200);
            expect(payout().status).toBe('PAID');
        });

        it.each(['PAID', 'COMPLETED', 'FAILED', 'PENDING'])('ON_HOLD -> %s is refused (resume to PROCESSING first)', async (to) => {
            seedPayout({ status: 'ON_HOLD', rejectionReason: 'Hold' });

            const res = await rawPatchStatus('super-1', { ...pay(), status: to, rejectionReason: 'Reason here' });

            expect(res.status).toBe(409);
            expect(payout().status).toBe('ON_HOLD');
        });

        it('ON_HOLD -> REJECTED returns the amount to the balance', async () => {
            seedPayout({ status: 'ON_HOLD', rejectionReason: 'Hold' });

            const res = await rawPatchStatus('super-1', { status: 'REJECTED', rejectionReason: 'Seller never corrected details' });

            expect(res.status).toBe(200);
            expect(payout()).toMatchObject({ status: 'REJECTED', rejectionReason: 'Seller never corrected details' });
        });

        it.each([['admin-1'], ['seller-1']])('%s cannot put a payout on hold', async (who) => {
            seedPayout({ status: 'PROCESSING' });

            expect((await rawPatchStatus(who, { status: 'ON_HOLD', rejectionReason: 'Hold it' })).status).toBe(403);
            expect(payout().status).toBe('PROCESSING');
        });
    });

    describe('ledgers and the request audit trail', () => {
        it('a seller request is audited as PAYOUT_REQUESTED in the same transaction', async () => {
            seedVendor('vendor-1', 'seller-1', 1000);

            const res = await postAs('seller-1', '/api/payouts/request', { amount: 600 });

            expect(res.status).toBe(201);
            expect(mockDb.auditLogs).toHaveLength(1);
            expect(mockDb.auditLogs[0]).toMatchObject({ performedBy: 'seller-1', performerRole: 'SELLER', action: 'PAYOUT_REQUESTED', entityId: res.body.data.id });
            expect(mockTxLog).toEqual(expect.arrayContaining(['tx1:payout.create', 'tx1:auditLog.create']));
        });

        it('a seller request with only a UPI ID on file is accepted', async () => {
            seedVendor('vendor-1', 'seller-1', 1000);
            Object.assign(vendor(), { bankAccountNumber: null, bankIfscCode: null, upiId: 'seller.one@okhdfc' });

            expect((await postAs('seller-1', '/api/payouts/request', { amount: 600 })).status).toBe(201);
        });

        it('the seller ledger shows method, paid date and UTR but not the internal remarks', async () => {
            seedPayout();
            await rawPatchStatus('super-1', pay({ remarks: 'Internal: paid from HDFC current account' }));

            const seller = await getAs('seller-1', '/api/payouts');
            const admin = await getAs('super-1', '/api/payouts');

            expect(seller.body.data[0]).toMatchObject({ status: 'PAID', paymentMethod: 'BANK_TRANSFER', transactionId: 'UTR1234567890' });
            expect(seller.body.data[0].paidAt).toBeTruthy();
            expect(seller.body.data[0]).not.toHaveProperty('paymentRemarks');
            expect(admin.body.data[0].paymentRemarks).toBe('Internal: paid from HDFC current account');
        });
    });
});

// ---------------------------------------------------------------------------
// Withdrawal detail view (ledger row click)
// ---------------------------------------------------------------------------
describe('GET /api/payouts/:id/details', () => {
    const getAs = (asUser: string, path: string) => request(app).get(path).set('Authorization', `Bearer ${token(asUser)}`);
    const withUpi = () => Object.assign(mockDb.vendors.find((v: any) => v.id === 'vendor-1'), {
        upiId: 'seller.one@okhdfc', upiQrPath: 'vendor-1-0123456789abcdef0123456789abcdef.png'
    });

    it('a Super Admin sees the full payout details, and the read is audited first', async () => {
        seedPayout({ createdAt: new Date('2026-11-20T10:00:00Z') });
        withUpi();

        const res = await getAs('super-1', '/api/payouts/p1/details');

        expect(res.status).toBe(200);
        expect(res.headers['cache-control']).toBe('no-store');
        expect(res.body.data).toMatchObject({
            payoutId: 'p1', amount: 1500, status: 'PENDING', requestedAt: '2026-11-20T10:00:00.000Z',
            seller: { vendorId: 'vendor-1', email: 'seller-1@example.com' },
            payoutDetails: {
                accountHolderName: 'Seller One', bankName: 'HDFC Bank', bankAccountNumber: '123456789012', ifscCode: 'HDFC0001234',
                upiId: 'seller.one@okhdfc', hasUpiQr: true, verificationStatus: 'VERIFIED', masked: false
            }
        });
        expect(JSON.stringify(res.body)).not.toContain('vendor-1-0123456789abcdef');
        expect(mockDb.auditLogs[0]).toMatchObject({ performedBy: 'super-1', action: 'VIEW_PAYOUT_DETAILS', entity: 'Payout', entityId: 'p1' });
        expect(mockDb.auditLogs[0].changes).not.toContain('123456789012');
    });

    it('an Admin sees the same withdrawal with the account number and UPI ID masked and no QR, without an audit entry', async () => {
        seedPayout();
        withUpi();

        const res = await getAs('admin-1', '/api/payouts/p1/details');

        expect(res.status).toBe(200);
        expect(res.body.data.payoutDetails).toMatchObject({
            bankAccountNumber: 'XXXXXXXX9012', upiId: 'seXXXXXXXX@okhdfc', hasUpiQr: false, masked: true
        });
        expect(JSON.stringify(res.body)).not.toContain('123456789012');
        expect(JSON.stringify(res.body)).not.toContain('seller.one@okhdfc');
        expect(mockDb.auditLogs).toHaveLength(0);
    });

    it.each([['seller-1'], ['cust-1']])('%s is refused, even for the seller\'s own payout', async (who) => {
        seedPayout();

        const res = await getAs(who, '/api/payouts/p1/details');

        expect(res.status).toBe(403);
        expect(JSON.stringify(res.body)).not.toContain('123456789012');
    });

    it('the service refuses a seller too (defence in depth)', async () => {
        seedPayout();

        await expect(PayoutService.getPayoutDetail('p1', { id: 'seller-1', role: 'SELLER' })).rejects.toMatchObject({ statusCode: 403 });
    });

    it('returns 404 for an unknown payout', async () => {
        expect((await getAs('super-1', '/api/payouts/missing/details')).status).toBe(404);
    });

    it('shows the status history in order, with who made each change, and the manual payment record', async () => {
        seedPayout();
        await patchStatus('super-1', { status: 'PROCESSING' });
        await patchStatus('super-1', { status: 'ON_HOLD', rejectionReason: 'Seller must confirm the IFSC' });
        await patchStatus('super-1', { status: 'PROCESSING' });
        await rawPatchStatus('super-1', {
            status: 'PAID', transactionId: 'UTR1234567890', paymentMethod: 'BANK_TRANSFER', paymentDate: new Date().toISOString(), remarks: 'NEFT from HDFC'
        });

        const res = await getAs('super-1', '/api/payouts/p1/details');

        expect(res.body.data).toMatchObject({ status: 'PAID', paymentMethod: 'BANK_TRANSFER', transactionId: 'UTR1234567890', paymentRemarks: 'NEFT from HDFC' });
        expect(res.body.data.history.map((h: any) => [h.action, h.changes?.to])).toEqual([
            ['PAYOUT_STATUS_CHANGE', 'PROCESSING'],
            ['PAYOUT_STATUS_CHANGE', 'ON_HOLD'],
            ['PAYOUT_STATUS_CHANGE', 'PROCESSING'],
            ['PAYOUT_SETTLED', 'PAID']
        ]);
        expect(res.body.data.history[1]).toMatchObject({ performerRole: 'SUPER_ADMIN', performerEmail: 'super-1@example.com', reason: 'Seller must confirm the IFSC' });
        // Viewing the details is audited but is not part of the status history
        expect(res.body.data.history.some((h: any) => h.action === 'VIEW_PAYOUT_DETAILS')).toBe(false);
    });
});
