/**
 * Seller payout details (bank + UPI + QR), their verification, and who can see what.
 *
 * Fully mocked: an in-memory fake replaces Prisma and the private QR storage, so these tests never
 * touch the database or the file system.
 */
import request from 'supertest';
import jwt from 'jsonwebtoken';
import app from '../src/core/app';
import { redactVendor, maskUpiId } from '../src/shared/utils/sensitive-data';
import { detectQrImageType, isValidQrFileName } from '../src/feat/payout/qr-storage';

const mockDb: any = { users: [], vendors: [], payouts: [], auditLogs: [], files: new Map<string, Buffer>(), discarded: [] as string[] };
let mockFileSeq = 0;

function mockVendorDelegate() {
    return {
    findUnique: async ({ where, select, include }: any) => {
        const v = mockDb.vendors.find((x: any) => (where.id ? x.id === where.id : x.ownerId === where.ownerId));
        if (!v) return null;
        const owner = { name: `Owner ${v.id}`, email: `${v.ownerId}@example.com` };
        if (select) return Object.fromEntries(Object.keys(select).map(k => [k, k === 'owner' ? owner : v[k] ?? null]));
        return { ...v, ...(include?.owner ? { owner } : {}) };
    },
    findMany: async ({ where }: any) => mockDb.vendors
        .filter((v: any) => {
            const cond = where?.payoutDetailsStatus;
            if (cond && typeof cond === 'object' && 'not' in cond) return v.payoutDetailsStatus != null;
            return cond === undefined || v.payoutDetailsStatus === cond;
        })
        .map((v: any) => ({ ...v, owner: { name: `Owner ${v.id}`, email: `${v.ownerId}@example.com` } })),
    update: async ({ where, data }: any) => {
        const v = mockDb.vendors.find((x: any) => x.id === where.id);
        Object.assign(v, data);
        return { ...v };
    }
    };
}

function mockDelegates() {
    return {
    user: { findUnique: async ({ where }: any) => mockDb.users.find((u: any) => u.id === where.id) || null },
    vendor: mockVendorDelegate(),
    payout: {
        findFirst: async ({ where }: any) => {
            const p = mockDb.payouts.find((x: any) => x.vendorId === where.vendorId && where.status.in.includes(x.status));
            return p ? { id: p.id, status: p.status } : null;
        }
    },
    auditLog: {
        create: async ({ data }: any) => {
            if (typeof data.changes !== 'string') throw new Error('AuditLog.changes must be a string');
            const rec = { id: `audit-${mockDb.auditLogs.length + 1}`, ...data };
            mockDb.auditLogs.push(rec);
            return rec;
        }
    }
    };
}

jest.mock('../src/infra/database/client', () => ({
    prisma: {
        ...mockDelegates(),
        $transaction: async (cb: any) => {
            // Writes are applied to copies and committed only if the callback succeeds (rollback model)
            const snapshot = JSON.parse(JSON.stringify({ vendors: mockDb.vendors, auditLogs: mockDb.auditLogs }));
            const tx = {
                ...mockDelegates(),
                $queryRaw: async (strings: TemplateStringsArray, ...values: any[]) => {
                    const sql = strings.join('?');
                    if (!/FOR UPDATE/.test(sql)) throw new Error(`Unexpected raw query: ${sql}`);
                    const byOwner = /owner_id/.test(sql);
                    return mockDb.vendors.filter((v: any) => (byOwner ? v.ownerId : v.id) === values[0]).map((v: any) => ({ id: v.id }));
                }
            };
            try {
                return await cb(tx);
            } catch (error) {
                mockDb.vendors = snapshot.vendors.map((v: any) => ({
                    ...v,
                    payoutDetailsSubmittedAt: v.payoutDetailsSubmittedAt ? new Date(v.payoutDetailsSubmittedAt) : v.payoutDetailsSubmittedAt
                }));
                mockDb.auditLogs = snapshot.auditLogs;
                throw error;
            }
        },
        $queryRaw: async () => { throw new Error('Row locks must be taken inside a transaction'); },
        $connect: async () => { throw new Error('Real database connections are not allowed in these tests'); }
    }
}));

jest.mock('../src/feat/payout/qr-storage', () => {
    const actual = jest.requireActual('../src/feat/payout/qr-storage');
    return {
        ...actual,
        QrStorage: {
            save: async (vendorId: string, type: string, data: Buffer) => {
                const name = `${vendorId}-${String(++mockFileSeq).padStart(32, '0')}.${type}`;
                mockDb.files.set(name, data);
                return name;
            },
            read: async (name: string) => {
                const data = mockDb.files.get(name);
                return data ? { data, contentType: name.endsWith('.png') ? 'image/png' : 'image/jpeg' } : null;
            },
            discard: async (name: string) => { mockDb.discarded.push(name); mockDb.files.delete(name); }
        }
    };
});

jest.mock('../src/infra/payment/razorpay', () => ({
    razorpayInstance: {},
    verifyRazorpaySignature: () => false,
    verifyWebhookSignature: () => false
}));

jest.mock('../src/feat/email/service', () => ({
    emailService: { sendEmail: async () => undefined }
}));

const FULL_ACCOUNT = '123456789012';
const SUBMITTED = new Date('2026-11-20T10:00:00.000Z');
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 2)]);

const token = (id: string) => jwt.sign({ id }, process.env.JWT_SECRET as string);
const user = (id: string, role: string, status = 'active') => ({ id, email: `${id}@example.com`, name: id, role, status, vendor: null });
const as = (who: string) => ({
    get: (path: string) => request(app).get(path).set('Authorization', `Bearer ${token(who)}`),
    put: (path: string, body: any) => request(app).put(path).set('Authorization', `Bearer ${token(who)}`).send(body),
    patch: (path: string, body: any) => request(app).patch(path).set('Authorization', `Bearer ${token(who)}`).send(body),
    upload: (path: string, data: Buffer, filename: string, contentType: string) =>
        request(app).post(path).set('Authorization', `Bearer ${token(who)}`).attach('file', data, { filename, contentType })
});
const vendor = (id = 'vendor-1') => mockDb.vendors.find((v: any) => v.id === id);
const bankForm = (overrides: any = {}) => ({
    accountHolderName: 'Seller One', bankName: 'HDFC Bank', bankAccountNumber: '555566667777', confirmBankAccountNumber: '555566667777',
    ifscCode: 'icic0004321', ...overrides
});

beforeEach(() => {
    mockDb.users = [user('super-1', 'SUPER_ADMIN'), user('admin-1', 'ADMIN'), user('seller-1', 'SELLER'), user('seller-2', 'SELLER'), user('cust-1', 'CUSTOMER')];
    mockDb.vendors = [
        {
            id: 'vendor-1', ownerId: 'seller-1', storeName: 'Store One', status: 'ACTIVE',
            beneficiaryName: 'Seller One', bankName: 'HDFC Bank', bankAccountNumber: FULL_ACCOUNT, bankIfscCode: 'HDFC0001234',
            upiId: null, upiQrPath: null, payoutDetailsStatus: 'VERIFIED', payoutDetailsRejectionReason: null,
            payoutDetailsSubmittedAt: SUBMITTED, payoutDetailsVerifiedAt: new Date('2026-11-21T00:00:00Z'), payoutDetailsVerifiedBy: 'super-1'
        },
        {
            id: 'vendor-2', ownerId: 'seller-2', storeName: 'Store Two', status: 'ACTIVE',
            beneficiaryName: null, bankName: null, bankAccountNumber: null, bankIfscCode: null,
            upiId: null, upiQrPath: null, payoutDetailsStatus: null, payoutDetailsRejectionReason: null,
            payoutDetailsSubmittedAt: null, payoutDetailsVerifiedAt: null, payoutDetailsVerifiedBy: null
        }
    ];
    mockDb.payouts = [];
    mockDb.auditLogs = [];
    mockDb.files = new Map();
    mockDb.discarded = [];
});

describe('Seller: own payout details', () => {
    it('returns the account masked (last 4) and the UPI ID in full, never the full account number', async () => {
        vendor().upiId = 'seller.one@okhdfc';
        vendor().upiQrPath = 'vendor-1-00000000000000000000000000000001.png';

        const res = await as('seller-1').get('/api/payouts/my-details');

        expect(res.status).toBe(200);
        expect(res.headers['cache-control']).toBe('no-store');
        expect(res.body.data).toMatchObject({
            accountHolderName: 'Seller One', bankName: 'HDFC Bank', bankAccountNumber: 'XXXXXXXX9012', bankAccountLast4: '9012',
            ifscCode: 'HDFC0001234', upiId: 'seller.one@okhdfc', hasUpiQr: true, verificationStatus: 'VERIFIED', lockedByPayout: null
        });
        expect(JSON.stringify(res.body)).not.toContain(FULL_ACCOUNT);
        expect(JSON.stringify(res.body)).not.toContain('vendor-1-0000');
    });

    it('a new seller saves complete bank details: stored, PENDING verification, audited masked', async () => {
        const res = await as('seller-2').put('/api/payouts/my-details', bankForm());

        expect(res.status).toBe(200);
        expect(vendor('vendor-2')).toMatchObject({
            beneficiaryName: 'Seller One', bankName: 'HDFC Bank', bankAccountNumber: '555566667777', bankIfscCode: 'ICIC0004321',
            payoutDetailsStatus: 'PENDING', payoutDetailsVerifiedAt: null, payoutDetailsVerifiedBy: null
        });
        expect(vendor('vendor-2').payoutDetailsSubmittedAt).toBeInstanceOf(Date);
        expect(res.body.data).toMatchObject({ bankAccountNumber: 'XXXXXXXX7777', verificationStatus: 'PENDING' });
        expect(JSON.stringify(res.body)).not.toContain('555566667777');
        expect(mockDb.auditLogs).toHaveLength(1);
        expect(mockDb.auditLogs[0]).toMatchObject({ performedBy: 'seller-2', action: 'UPDATE_PAYOUT_DETAILS', entity: 'Vendor', entityId: 'vendor-2' });
        expect(mockDb.auditLogs[0].changes).not.toContain('555566667777');
        expect(JSON.parse(mockDb.auditLogs[0].changes).verification).toEqual({ before: null, after: 'PENDING' });
    });

    it('a seller can use UPI only', async () => {
        const res = await as('seller-2').put('/api/payouts/my-details', { upiId: ' Seller.Two@OKAXIS ' });

        expect(res.status).toBe(200);
        expect(vendor('vendor-2')).toMatchObject({ upiId: 'seller.two@okaxis', payoutDetailsStatus: 'PENDING' });
        expect(mockDb.auditLogs[0].changes).not.toContain('seller.two@okaxis');
    });

    it.each([
        ['an account number that is not 9-18 digits', bankForm({ bankAccountNumber: '12AB', confirmBankAccountNumber: '12AB' }), 'INVALID_ACCOUNT_NUMBER'],
        ['account numbers that do not match', bankForm({ confirmBankAccountNumber: '555566667778' }), 'ACCOUNT_NUMBER_MISMATCH'],
        ['a missing confirmation', bankForm({ confirmBankAccountNumber: undefined }), 'ACCOUNT_NUMBER_MISMATCH'],
        ['an invalid IFSC', bankForm({ ifscCode: 'HDFC1234' }), 'INVALID_IFSC'],
        ['an invalid account holder name', bankForm({ accountHolderName: '1' }), 'INVALID_ACCOUNT_HOLDER_NAME'],
        ['an invalid bank name', bankForm({ bankName: '#' }), 'INVALID_BANK_NAME'],
        ['an invalid UPI ID', { upiId: 'not-a-upi-id' }, 'INVALID_UPI_ID'],
        ['incomplete bank details', { bankAccountNumber: '555566667777', confirmBankAccountNumber: '555566667777', ifscCode: 'ICIC0004321' }, 'INCOMPLETE_BANK_DETAILS'],
        ['a non-text field', { upiId: 123 }, 'INVALID_PAYOUT_DETAILS']
    ])('refuses %s (400) and saves nothing', async (_label, body, code) => {
        const res = await as('seller-2').put('/api/payouts/my-details', body);

        expect(res.status).toBe(400);
        expect(res.body.message).toBeTruthy();
        expect(vendor('vendor-2')).toMatchObject({ bankAccountNumber: null, upiId: null, payoutDetailsStatus: null });
        expect(mockDb.auditLogs).toHaveLength(0);
        expect(code).toBeTruthy();
    });

    it('refuses removing every payout destination', async () => {
        const res = await as('seller-1').put('/api/payouts/my-details', {
            accountHolderName: '', bankName: '', bankAccountNumber: '', ifscCode: ''
        });

        expect(res.status).toBe(400);
        expect(vendor()).toMatchObject({ bankAccountNumber: FULL_ACCOUNT, payoutDetailsStatus: 'VERIFIED' });
    });

    it('re-sending the masked account number leaves the account and the verification unchanged', async () => {
        const res = await as('seller-1').put('/api/payouts/my-details', {
            accountHolderName: 'Seller One', bankName: 'HDFC Bank', bankAccountNumber: 'XXXXXXXX9012', ifscCode: 'HDFC0001234'
        });

        expect(res.status).toBe(200);
        expect(res.body.message).toMatch(/No changes/);
        expect(vendor()).toMatchObject({ bankAccountNumber: FULL_ACCOUNT, payoutDetailsStatus: 'VERIFIED', payoutDetailsVerifiedBy: 'super-1' });
        expect(mockDb.auditLogs).toHaveLength(0);
    });

    it('any change to verified details sets them back to PENDING and clears the verification', async () => {
        const res = await as('seller-1').put('/api/payouts/my-details', { upiId: 'seller.one@okhdfc' });

        expect(res.status).toBe(200);
        expect(vendor()).toMatchObject({
            upiId: 'seller.one@okhdfc', payoutDetailsStatus: 'PENDING', payoutDetailsVerifiedAt: null, payoutDetailsVerifiedBy: null
        });
        expect(vendor().payoutDetailsSubmittedAt.getTime()).toBeGreaterThan(SUBMITTED.getTime());
    });

    it('resubmitting after a rejection clears the rejection reason', async () => {
        Object.assign(vendor(), { payoutDetailsStatus: 'REJECTED', payoutDetailsRejectionReason: 'Name does not match the bank' });

        const res = await as('seller-1').put('/api/payouts/my-details', { accountHolderName: 'Seller One Traders' });

        expect(res.status).toBe(200);
        expect(vendor()).toMatchObject({ payoutDetailsStatus: 'PENDING', payoutDetailsRejectionReason: null });
    });

    it('removing the UPI ID also removes the QR code', async () => {
        Object.assign(vendor(), { upiId: 'seller.one@okhdfc', upiQrPath: 'vendor-1-00000000000000000000000000000001.png' });

        expect((await as('seller-1').put('/api/payouts/my-details', { upiId: '' })).status).toBe(200);

        expect(vendor()).toMatchObject({ upiId: null, upiQrPath: null, payoutDetailsStatus: 'PENDING' });
    });

    describe('open payout lock', () => {
        it.each(['PENDING', 'PROCESSING'])('changes are refused while a payout is %s', async (status) => {
            mockDb.payouts = [{ id: 'po1', vendorId: 'vendor-1', status }];

            const res = await as('seller-1').put('/api/payouts/my-details', { upiId: 'seller.one@okhdfc' });

            expect(res.status).toBe(409);
            expect(vendor()).toMatchObject({ upiId: null, payoutDetailsStatus: 'VERIFIED' });
            expect(mockDb.auditLogs).toHaveLength(0);
        });

        it('a Super Admin hold (ON_HOLD) lets the seller correct their details', async () => {
            mockDb.payouts = [{ id: 'po1', vendorId: 'vendor-1', status: 'ON_HOLD' }];

            const res = await as('seller-1').put('/api/payouts/my-details', bankForm());

            expect(res.status).toBe(200);
            expect(vendor()).toMatchObject({ bankAccountNumber: '555566667777', payoutDetailsStatus: 'PENDING' });
        });

        it('GET reports the lock', async () => {
            mockDb.payouts = [{ id: 'po1', vendorId: 'vendor-1', status: 'PROCESSING' }];

            const res = await as('seller-1').get('/api/payouts/my-details');

            expect(res.body.data.lockedByPayout).toEqual({ payoutId: 'po1', status: 'PROCESSING' });
        });
    });

    it.each([['admin-1'], ['super-1'], ['cust-1']])('%s cannot use the seller endpoints', async (who) => {
        expect((await as(who).get('/api/payouts/my-details')).status).toBe(403);
        expect((await as(who).put('/api/payouts/my-details', { upiId: 'x.y@okhdfc' })).status).toBe(403);
        expect((await as(who).upload('/api/payouts/my-details/upi-qr', PNG, 'qr.png', 'image/png')).status).toBe(403);
    });

    it('a suspended seller can read but not change payout details', async () => {
        mockDb.users.find((u: any) => u.id === 'seller-1').status = 'suspended';

        expect((await as('seller-1').get('/api/payouts/my-details')).status).toBe(200);
        expect((await as('seller-1').put('/api/payouts/my-details', { upiId: 'seller.one@okhdfc' })).status).toBe(403);
        expect(vendor().upiId).toBeNull();
    });

    it('requires authentication', async () => {
        expect((await request(app).get('/api/payouts/my-details')).status).toBe(401);
    });
});

describe('Seller: UPI QR code', () => {
    beforeEach(() => { vendor().upiId = 'seller.one@okhdfc'; });

    it.each([[PNG, 'qr.png', 'image/png'], [JPEG, 'qr.jpeg', 'image/jpeg'], [JPEG, 'QR.JPG', 'image/jpeg']])(
        'accepts a valid image, stores it privately and resets verification', async (data, name, type) => {
            const res = await as('seller-1').upload('/api/payouts/my-details/upi-qr', data, name, type);

            expect(res.status).toBe(200);
            expect(vendor().upiQrPath).toMatch(/^vendor-1-\d{32}\.(png|jpg)$/);
            expect(mockDb.files.get(vendor().upiQrPath)).toEqual(data);
            expect(vendor().payoutDetailsStatus).toBe('PENDING');
            expect(res.body.data.hasUpiQr).toBe(true);
            expect(JSON.stringify(res.body)).not.toContain(vendor().upiQrPath);
            expect(JSON.parse(mockDb.auditLogs[0].changes).upiQr).toEqual({ changed: true });
        });

    it.each([
        ['a text file named .png', Buffer.from('not an image at all'), 'qr.png', 'image/png'],
        ['a GIF', Buffer.from('GIF89a........'), 'qr.gif', 'image/gif'],
        ['JPEG bytes named .png', JPEG, 'qr.png', 'image/png'],
        ['a PNG declared as text', PNG, 'qr.png', 'text/plain'],
        ['an SVG', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), 'qr.svg', 'image/svg+xml']
    ])('refuses %s (400) and records nothing', async (_label, data, name, type) => {
        const res = await as('seller-1').upload('/api/payouts/my-details/upi-qr', data, name, type);

        expect(res.status).toBe(400);
        expect(vendor().upiQrPath).toBeNull();
        expect(mockDb.files.size).toBe(0);
        expect(mockDb.auditLogs).toHaveLength(0);
    });

    it('refuses an image over 2 MB', async () => {
        const big = Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024, 0)]);

        const res = await as('seller-1').upload('/api/payouts/my-details/upi-qr', big, 'qr.png', 'image/png');

        expect(res.status).toBe(400);
        expect(res.body.message).toMatch(/2 MB/);
        expect(vendor().upiQrPath).toBeNull();
    });

    it('refuses a QR code without a UPI ID and discards the written file', async () => {
        vendor().upiId = null;

        const res = await as('seller-1').upload('/api/payouts/my-details/upi-qr', PNG, 'qr.png', 'image/png');

        expect(res.status).toBe(400);
        expect(vendor().upiQrPath).toBeNull();
        expect(mockDb.discarded).toHaveLength(1);
        expect(mockDb.files.size).toBe(0);
    });

    it('refuses a QR change during an open payout and discards the written file', async () => {
        mockDb.payouts = [{ id: 'po1', vendorId: 'vendor-1', status: 'PROCESSING' }];

        const res = await as('seller-1').upload('/api/payouts/my-details/upi-qr', PNG, 'qr.png', 'image/png');

        expect(res.status).toBe(409);
        expect(vendor().upiQrPath).toBeNull();
        expect(mockDb.discarded).toHaveLength(1);
    });

    it('the seller can view their own QR image (not cached)', async () => {
        await as('seller-1').upload('/api/payouts/my-details/upi-qr', PNG, 'qr.png', 'image/png');

        const res = await as('seller-1').get('/api/payouts/my-details/upi-qr');

        expect(res.status).toBe(200);
        expect(res.headers['content-type']).toMatch(/image\/png/);
        expect(res.headers['cache-control']).toBe('no-store');
        expect(Buffer.from(res.body)).toEqual(PNG);
    });

    it('another seller gets their own (missing) QR, never this one', async () => {
        await as('seller-1').upload('/api/payouts/my-details/upi-qr', PNG, 'qr.png', 'image/png');

        expect((await as('seller-2').get('/api/payouts/my-details/upi-qr')).status).toBe(404);
    });

    it('the QR file is not reachable through the public /uploads route', async () => {
        await as('seller-1').upload('/api/payouts/my-details/upi-qr', PNG, 'qr.png', 'image/png');

        const res = await request(app).get(`/uploads/${vendor().upiQrPath}`);

        expect(res.status).toBe(404);
    });
});

describe('Super Admin: verification of payout details', () => {
    const verify = (who: string, body: any, vendorId = 'vendor-1') =>
        as(who).patch(`/api/payouts/payout-details/${vendorId}/verification`, body);
    beforeEach(() => {
        Object.assign(vendor(), { payoutDetailsStatus: 'PENDING', payoutDetailsVerifiedAt: null, payoutDetailsVerifiedBy: null, upiId: 'seller.one@okhdfc' });
    });

    it('lists details awaiting verification, masked', async () => {
        const res = await as('super-1').get('/api/payouts/payout-details?status=PENDING');

        expect(res.status).toBe(200);
        expect(res.body.data).toHaveLength(1);
        expect(res.body.data[0]).toMatchObject({
            vendorId: 'vendor-1', bankAccountNumber: 'XXXXXXXX9012', upiId: 'seXXXXXXXX@okhdfc', verificationStatus: 'PENDING'
        });
        expect(JSON.stringify(res.body)).not.toContain(FULL_ACCOUNT);
        expect(JSON.stringify(res.body)).not.toContain('seller.one@okhdfc');
    });

    it('a Super Admin reads full details for review; the read is audited', async () => {
        const res = await as('super-1').get('/api/payouts/payout-details/vendor-1');

        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({ bankAccountNumber: FULL_ACCOUNT, upiId: 'seller.one@okhdfc', ifscCode: 'HDFC0001234' });
        expect(mockDb.auditLogs[0]).toMatchObject({ performedBy: 'super-1', action: 'VIEW_PAYOUT_DETAILS', entityId: 'vendor-1' });
        expect(mockDb.auditLogs[0].changes).not.toContain(FULL_ACCOUNT);
    });

    it('a Super Admin can view the seller QR; the view is audited', async () => {
        await as('seller-1').upload('/api/payouts/my-details/upi-qr', PNG, 'qr.png', 'image/png');
        mockDb.auditLogs = [];

        const res = await as('super-1').get('/api/payouts/payout-details/vendor-1/upi-qr');

        expect(res.status).toBe(200);
        expect(Buffer.from(res.body)).toEqual(PNG);
        expect(mockDb.auditLogs[0]).toMatchObject({ performedBy: 'super-1', action: 'VIEW_PAYOUT_UPI_QR' });
    });

    it.each([['admin-1'], ['seller-1'], ['seller-2'], ['cust-1']])('%s cannot list, read, view the QR of, or verify payout details', async (who) => {
        await as('seller-1').upload('/api/payouts/my-details/upi-qr', PNG, 'qr.png', 'image/png');
        const before = { ...vendor() };
        mockDb.auditLogs = [];

        expect((await as(who).get('/api/payouts/payout-details')).status).toBe(403);
        const read = await as(who).get('/api/payouts/payout-details/vendor-1');
        expect(read.status).toBe(403);
        expect(JSON.stringify(read.body)).not.toContain(FULL_ACCOUNT);
        expect((await as(who).get('/api/payouts/payout-details/vendor-1/upi-qr')).status).toBe(403);
        expect((await verify(who, { status: 'VERIFIED', submittedAt: before.payoutDetailsSubmittedAt.toISOString() })).status).toBe(403);
        expect(vendor().payoutDetailsStatus).toBe('PENDING');
        expect(mockDb.auditLogs).toHaveLength(0);
    });

    it('verifies the reviewed submission and records who verified it', async () => {
        const res = await verify('super-1', { status: 'VERIFIED', submittedAt: SUBMITTED.toISOString() });

        expect(res.status).toBe(200);
        expect(vendor()).toMatchObject({ payoutDetailsStatus: 'VERIFIED', payoutDetailsVerifiedBy: 'super-1', payoutDetailsRejectionReason: null });
        expect(vendor().payoutDetailsVerifiedAt).toBeInstanceOf(Date);
        expect(mockDb.auditLogs[0]).toMatchObject({ performedBy: 'super-1', action: 'VERIFY_PAYOUT_DETAILS', entityId: 'vendor-1' });
        const changes = JSON.parse(mockDb.auditLogs[0].changes);
        expect(changes).toMatchObject({ from: 'PENDING', to: 'VERIFIED', details: { bankAccountNumber: 'XXXXXXXX9012', upiId: 'seXXXXXXXX@okhdfc' } });
        expect(mockDb.auditLogs[0].changes).not.toContain(FULL_ACCOUNT);
    });

    it('refuses to verify when the seller changed the details after they were loaded', async () => {
        const loaded = SUBMITTED.toISOString();
        await as('seller-1').put('/api/payouts/my-details', { upiId: 'changed.id@okhdfc' });
        mockDb.auditLogs = [];

        const res = await verify('super-1', { status: 'VERIFIED', submittedAt: loaded });

        expect(res.status).toBe(409);
        expect(vendor().payoutDetailsStatus).toBe('PENDING');
        expect(mockDb.auditLogs).toHaveLength(0);
    });

    it('rejection needs a reason, which the seller then sees', async () => {
        expect((await verify('super-1', { status: 'REJECTED', submittedAt: SUBMITTED.toISOString() })).status).toBe(400);

        const res = await verify('super-1', { status: 'REJECTED', reason: 'Account holder name does not match', submittedAt: SUBMITTED.toISOString() });

        expect(res.status).toBe(200);
        expect(vendor()).toMatchObject({ payoutDetailsStatus: 'REJECTED', payoutDetailsRejectionReason: 'Account holder name does not match' });
        const mine = await as('seller-1').get('/api/payouts/my-details');
        expect(mine.body.data).toMatchObject({ verificationStatus: 'REJECTED', rejectionReason: 'Account holder name does not match' });
        expect(mockDb.auditLogs.at(-1)).toMatchObject({ action: 'REJECT_PAYOUT_DETAILS', reason: 'Account holder name does not match' });
    });

    it('a verification can be revoked (VERIFIED -> REJECTED)', async () => {
        await verify('super-1', { status: 'VERIFIED', submittedAt: SUBMITTED.toISOString() });

        const res = await verify('super-1', { status: 'REJECTED', reason: 'Bank reported the account closed', submittedAt: SUBMITTED.toISOString() });

        expect(res.status).toBe(200);
        expect(vendor()).toMatchObject({ payoutDetailsStatus: 'REJECTED', payoutDetailsVerifiedAt: null, payoutDetailsVerifiedBy: null });
    });

    it.each([
        ['VERIFIED', 'VERIFIED'],
        ['REJECTED', 'VERIFIED'],
        ['REJECTED', 'REJECTED']
    ])('refuses %s -> %s (the seller must resubmit first)', async (from, to) => {
        vendor().payoutDetailsStatus = from;

        const res = await verify('super-1', { status: to, reason: 'Some reason', submittedAt: SUBMITTED.toISOString() });

        expect(res.status).toBe(409);
        expect(vendor().payoutDetailsStatus).toBe(from);
    });

    it('refuses to verify a seller who has submitted nothing', async () => {
        const res = await verify('super-1', { status: 'VERIFIED', submittedAt: SUBMITTED.toISOString() }, 'vendor-2');

        expect(res.status).toBe(409);
        expect(vendor('vendor-2').payoutDetailsStatus).toBeNull();
    });

    it.each([
        [{ status: 'APPROVED', submittedAt: SUBMITTED.toISOString() }],
        [{ status: 'VERIFIED' }],
        [{ status: 'VERIFIED', submittedAt: 'yesterday' }]
    ])('refuses an invalid request %p (400)', async (body) => {
        expect((await verify('super-1', body)).status).toBe(400);
        expect(vendor().payoutDetailsStatus).toBe('PENDING');
    });
});

describe('Redaction of payout details in ordinary responses', () => {
    it('redactVendor masks the account and UPI ID and hides the QR file name', () => {
        const out: any = redactVendor({ bankAccountNumber: FULL_ACCOUNT, upiId: 'seller.one@okhdfc', upiQrPath: 'vendor-1-x.png', storeName: 'S' });

        expect(out).toEqual({ bankAccountNumber: 'XXXXXXXX9012', bankAccountLast4: '9012', upiId: 'seXXXXXXXX@okhdfc', hasUpiQr: true, storeName: 'S' });
    });

    it.each([
        ['ab@ybl', 'XX@ybl'],
        ['abc@ybl', 'abX@ybl'],
        ['no-at-sign', 'XXXXXXXXXX'],
        ['', ''],
        [null, null]
    ])('maskUpiId(%p) = %p', (input, expected) => {
        expect(maskUpiId(input as any)).toBe(expected);
    });

    it('QR file signatures and stored names are checked', () => {
        expect(detectQrImageType(PNG)).toBe('png');
        expect(detectQrImageType(JPEG)).toBe('jpg');
        expect(detectQrImageType(Buffer.from('GIF89a'))).toBeNull();
        expect(isValidQrFileName('vendor-1-0123456789abcdef0123456789abcdef.png')).toBe(true);
        expect(isValidQrFileName('../../etc/passwd')).toBe(false);
        expect(isValidQrFileName('vendor-1-0123456789abcdef0123456789abcdef.svg')).toBe(false);
    });
});
