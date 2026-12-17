/**
 * Sensitive-data exposure tests: seller bank account numbers, password hashes and password-reset
 * tokens never appear in ordinary API responses; seller settings are seller-only; masked account
 * numbers never overwrite the stored one; bank-detail changes are blocked during open payouts and
 * audited.
 *
 * Fully mocked: Prisma is an in-memory fake and Razorpay/email are stubbed. No database, payment
 * provider or mail server is touched.
 */
import request from 'supertest';
import jwt from 'jsonwebtoken';
import app from '../src/core/app';
import { PermissionService } from '../src/feat/auth/permission.service';
import { ProductService } from '../src/feat/product/service';
import { AuditService } from '../src/shared/service/audit.service';
import { maskAccountNumber, isMaskedAccountNumber, redactUser } from '../src/shared/utils/sensitive-data';

const FULL_ACCOUNT = '123456789012';
const PASSWORD_HASH = '$2b$10$abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOP';
const RESET_TOKEN = 'reset-token-secret-value';

const mockDb: any = { users: [], vendors: [], payouts: [], orders: [], auditLogs: [], log: [] };

function mockVendorView(vendor: any, spec: any) {
    if (!vendor) return null;
    if (spec && typeof spec === 'object' && spec.select) {
        return Object.fromEntries(Object.keys(spec.select).map(k => [k, vendor[k] ?? null]));
    }
    return { ...vendor }; // vendor: true -> every column, as Prisma does
}

function mockClient(): any {
    const client: any = {
        user: {
            findUnique: async ({ where, include }: any) => {
                const u = mockDb.users.find((x: any) => x.id === where.id);
                if (!u) return null;
                const vendor = mockDb.vendors.find((v: any) => v.ownerId === u.id) || null;
                return { ...u, vendor: include?.vendor ? mockVendorView(vendor, include.vendor) : (vendor ? { status: vendor.status, storeName: vendor.storeName } : null), adminPermission: null };
            },
            findMany: async ({ include }: any) => mockDb.users.map((u: any) => {
                const vendor = mockDb.vendors.find((v: any) => v.ownerId === u.id) || null;
                return { ...u, vendor: include?.vendor ? mockVendorView(vendor, include.vendor) : undefined };
            }),
            count: async () => mockDb.users.length,
            update: async ({ where, data }: any) => {
                const u = mockDb.users.find((x: any) => x.id === where.id);
                Object.assign(u, data);
                return { ...u };
            }
        },
        vendor: {
            findUnique: async ({ where }: any) => {
                const v = mockDb.vendors.find((x: any) => (where.id ? x.id === where.id : x.ownerId === where.ownerId));
                return v ? { ...v } : null;
            },
            upsert: async ({ where, update, create }: any) => {
                mockDb.log.push('vendor.upsert');
                let v = mockDb.vendors.find((x: any) => x.ownerId === where.ownerId);
                if (v) Object.assign(v, update);
                else { v = { id: `vendor-new-${mockDb.vendors.length + 1}`, ...create }; mockDb.vendors.push(v); }
                return { ...v };
            },
            update: async ({ where, data }: any) => {
                const v = mockDb.vendors.find((x: any) => x.ownerId === where.ownerId || x.id === where.id);
                Object.assign(v, data);
                return { ...v };
            }
        },
        payout: {
            findFirst: async ({ where }: any) =>
                mockDb.payouts.find((p: any) => p.vendorId === where.vendorId && where.status.in.includes(p.status)) || null
        },
        order: {
            findMany: async ({ where, include }: any) => mockDb.orders
                .filter((o: any) => (!where.customerId || o.customerId === where.customerId) && (!where.vendorId || o.vendorId === where.vendorId))
                .map((o: any) => ({
                    ...o,
                    items: [],
                    vendor: include?.vendor ? mockVendorView(mockDb.vendors.find((v: any) => v.id === o.vendorId), include.vendor) : undefined
                }))
        },
        auditLog: {
            create: async ({ data }: any) => {
                if (data.changes !== undefined && data.changes !== null && typeof data.changes !== 'string') {
                    throw new Error('AuditLog.changes must be a string'); // text column
                }
                mockDb.log.push('auditLog.create');
                mockDb.auditLogs.push(data);
                return data;
            }
        },
        $queryRaw: async (strings: TemplateStringsArray) => {
            mockDb.log.push(`raw:${strings.join('?').trim()}`);
            return [];
        },
        $connect: async () => { throw new Error('Real database connections are not allowed in these tests'); }
    };
    client.$transaction = async (cb: any) => {
        if (Array.isArray(cb)) return Promise.all(cb); // batch form: prisma.$transaction([a, b])
        // Roll back on failure, like a real transaction
        const snapshot = JSON.stringify({ vendors: mockDb.vendors, users: mockDb.users, auditLogs: mockDb.auditLogs });
        try {
            return await cb(client);
        } catch (error) {
            const restored = JSON.parse(snapshot);
            mockDb.vendors = restored.vendors; mockDb.users = restored.users; mockDb.auditLogs = restored.auditLogs;
            throw error;
        }
    };
    return client;
}

jest.mock('../src/infra/database/client', () => ({ prisma: mockClient() }));

jest.mock('../src/infra/payment/razorpay', () => ({
    razorpayInstance: {
        orders: { create: async () => { throw new Error('disabled in tests'); } },
        payments: { fetch: async () => { throw new Error('disabled in tests'); }, refund: async () => { throw new Error('disabled in tests'); } }
    },
    verifyRazorpaySignature: () => false,
    verifyWebhookSignature: () => false
}));

jest.mock('../src/feat/email/service', () => ({
    emailService: new Proxy({}, { get: () => async () => ({ success: true, accepted: true }) })
}));

const token = (id: string) => jwt.sign({ id }, process.env.JWT_SECRET as string);
const user = (id: string, role: string) => ({
    id, email: `${id}@example.com`, name: id, role, status: 'active', verificationStatus: 'verified',
    password: PASSWORD_HASH, resetToken: RESET_TOKEN, resetTokenExpires: new Date('2026-12-01T00:00:00Z')
});
const sellerVendor = () => ({
    id: 'vendor-1', ownerId: 'seller-1', storeName: 'Seller Store', slug: 'seller-store', status: 'ACTIVE',
    bankAccountNumber: FULL_ACCOUNT, bankIfscCode: 'HDFC0001234', beneficiaryName: 'Seller One', bankName: 'HDFC Bank',
    panNumber: 'ABCDE1234F', gstNumber: '29ABCDE1234F1Z5', description: 'Old description', commissionRate: 10
});
const vendor = () => mockDb.vendors.find((v: any) => v.id === 'vendor-1');
const call = (method: 'get' | 'patch' | 'put' | 'post', path: string, asUser: string, body?: any) =>
    request(app)[method](path).set('Authorization', `Bearer ${token(asUser)}`).send(body);

/** Fails if the response contains any secret this test file seeds */
function expectNoSecrets(body: unknown) {
    const text = JSON.stringify(body);
    expect(text).not.toContain(FULL_ACCOUNT);
    expect(text).not.toContain(PASSWORD_HASH);
    expect(text).not.toContain(RESET_TOKEN);
    expect(text).not.toContain('resetTokenExpires');
}

beforeEach(() => {
    mockDb.users = [user('cust-1', 'CUSTOMER'), user('seller-1', 'SELLER'), user('admin-1', 'ADMIN'), user('super-1', 'SUPER_ADMIN')];
    mockDb.vendors = [sellerVendor()];
    mockDb.payouts = [];
    mockDb.orders = [{ id: 'order-1', orderNumber: 'ORD-1', customerId: 'cust-1', vendorId: 'vendor-1', status: 'DELIVERED', totalAmount: 500, notes: 'private seller note', createdAt: new Date(), deletedAt: null }];
    mockDb.auditLogs = [];
    mockDb.log = [];
});

describe('masking helpers', () => {
    it('masks all but the last 4 characters', () => {
        expect(maskAccountNumber(FULL_ACCOUNT)).toBe('XXXXXXXX9012');
        expect(maskAccountNumber('1234')).toBe('XXXX');
        expect(maskAccountNumber('')).toBe('');
        expect(maskAccountNumber(null)).toBeNull();
    });

    it('recognises masked values (which must never be saved)', () => {
        expect(isMaskedAccountNumber('XXXXXXXX9012')).toBe(true);
        expect(isMaskedAccountNumber('****9012')).toBe(true);
        expect(isMaskedAccountNumber(FULL_ACCOUNT)).toBe(false);
        expect(isMaskedAccountNumber('')).toBe(false);
        expect(isMaskedAccountNumber(undefined)).toBe(false);
    });

    it('redactUser removes the password hash and reset token and masks the vendor account', () => {
        const out: any = redactUser({ ...user('seller-1', 'SELLER'), vendor: sellerVendor() });
        expect(out).not.toHaveProperty('password');
        expect(out).not.toHaveProperty('resetToken');
        expect(out).not.toHaveProperty('resetTokenExpires');
        expect(out.vendor).toMatchObject({ bankAccountNumber: 'XXXXXXXX9012', bankAccountLast4: '9012' });
    });
});

describe('GET /api/reports/orders', () => {
    it.each(['cust-1', 'seller-1', 'admin-1', 'super-1'])('as %s returns no bank, PAN or GST details', async (asUser) => {
        const res = await call('get', '/api/reports/orders', asUser);

        expect(res.status).toBe(200);
        expectNoSecrets(res.body);
        const text = JSON.stringify(res.body);
        expect(text).not.toContain('HDFC0001234');
        expect(text).not.toContain('ABCDE1234F');
        expect(text).not.toContain('29ABCDE1234F1Z5');
        expect(res.body.data[0].vendor).toEqual({ id: 'vendor-1', storeName: 'Seller Store', slug: 'seller-store' });
    });

    it('hides the seller notes from the customer but not from the seller', async () => {
        expect((await call('get', '/api/reports/orders', 'cust-1')).body.data[0]).not.toHaveProperty('notes');
        expect((await call('get', '/api/reports/orders', 'seller-1')).body.data[0].notes).toBe('private seller note');
    });
});

describe('profile and user-management responses', () => {
    it.each(['/api/users/profile', '/api/users/me'])('GET %s returns no password hash or reset token, and a masked account', async (path) => {
        const res = await call('get', path, 'seller-1');

        expect(res.status).toBe(200);
        expectNoSecrets(res.body);
        expect(res.body.user.vendor.bankAccountNumber).toBe('XXXXXXXX9012');
    });

    it('GET /api/users/:id (own and full-permission views) never includes secrets', async () => {
        // PermissionService has its own Prisma client; model its answer (only SUPER_ADMIN may view users)
        jest.spyOn(PermissionService, 'canPerform').mockImplementation(async (_id, role) => role === 'SUPER_ADMIN');
        const own = await call('get', '/api/users/seller-1', 'seller-1');
        expect(own.status).toBe(200);
        expectNoSecrets(own.body);
        expect(own.body.user.vendor.bankAccountNumber).toBe('XXXXXXXX9012');

        const asSuper = await call('get', '/api/users/seller-1', 'super-1');
        expect(asSuper.status).toBe(200);
        expectNoSecrets(asSuper.body);
    });

    it.each(['super-1', 'admin-1'])('GET /api/users as %s returns no password hashes, reset tokens or full accounts', async (asUser) => {
        jest.spyOn(PermissionService, 'canPerform').mockResolvedValue(true);

        const res = await call('get', '/api/users', asUser);

        expect(res.status).toBe(200);
        expect(res.body.users).toHaveLength(4);
        expectNoSecrets(res.body);
        const seller = res.body.users.find((u: any) => u.id === 'seller-1');
        expect(seller.vendor.bankAccountNumber).toBe('XXXXXXXX9012');
    });

    it('PATCH /api/users/profile returns no password hash or reset token', async () => {
        const res = await call('patch', '/api/users/profile', 'cust-1', { name: 'New Name' });

        expect(res.status).toBe(200);
        expectNoSecrets(res.body);
    });

    it.each(['super-1', 'admin-1'])('PATCH /api/users/:id/status as %s returns no password hash or reset token', async (asUser) => {
        jest.spyOn(PermissionService, 'canPerform').mockResolvedValue(true);

        const res = await call('patch', '/api/users/cust-1/status', asUser, { status: 'suspended' });

        expect(res.status).toBe(200);
        expectNoSecrets(res.body);
        expect(res.body.user).toMatchObject({ id: 'cust-1', status: 'suspended' });
        expect(res.body.user).not.toHaveProperty('password');
        expect(res.body.user).not.toHaveProperty('resetToken');
    });

    it('PATCH /api/users/:id/role returns no password hash or reset token', async () => {
        const res = await call('patch', '/api/users/cust-1/role', 'super-1', { role: 'ADMIN' });

        expect(res.status).toBe(200);
        expectNoSecrets(res.body);
        expect(res.body.user).toMatchObject({ id: 'cust-1', role: 'ADMIN' });
        expect(res.body.user).not.toHaveProperty('password');
        expect(res.body.user).not.toHaveProperty('resetToken');
    });

    it('POST /api/users/:id/verify returns a masked account', async () => {
        jest.spyOn(PermissionService, 'canPerform').mockResolvedValue(true);

        const res = await call('post', '/api/users/seller-1/verify', 'super-1', { status: 'approved' });

        expect(res.status).toBe(200);
        expectNoSecrets(res.body);
        expect(res.body.vendor.bankAccountNumber).toBe('XXXXXXXX9012');
    });

    it('product creation returns only the store identity of the vendor', async () => {
        const { prisma } = jest.requireMock('../src/infra/database/client');
        let createArgs: any = null;
        prisma.product = {
            create: async (args: any) => { createArgs = args; return { id: 'p1', title: 'T', status: 'DRAFT', vendor: mockVendorView(sellerVendor(), args.include.vendor) }; }
        };

        const product: any = await ProductService.createProduct('seller-1', { title: 'T', status: 'DRAFT', price: 100 });

        expect(createArgs.include.vendor.select).not.toHaveProperty('bankAccountNumber');
        expectNoSecrets(product);
        expect(product.vendor).toMatchObject({ id: 'vendor-1', storeName: 'Seller Store' });
    });
});

describe('seller settings are seller-only', () => {
    it.each([
        ['get', 'cust-1'], ['patch', 'cust-1'], ['put', 'cust-1'],
        ['get', 'admin-1'], ['patch', 'admin-1'],
        ['get', 'super-1'], ['patch', 'super-1']
    ])('%s /api/users/settings/vendor as %s is refused and creates nothing', async (method, asUser) => {
        const res = await call(method as any, '/api/users/settings/vendor', asUser, { storeName: 'Fake Store', bankAccountNumber: '999988887777' });

        expect(res.status).toBe(403);
        expect(mockDb.vendors).toHaveLength(1);
        expect(mockDb.log).not.toContain('vendor.upsert');
        expect(JSON.stringify(res.body)).not.toContain(FULL_ACCOUNT);
    });

    it('the seller reads their settings with a masked account number', async () => {
        const res = await call('get', '/api/users/settings/vendor', 'seller-1');

        expect(res.status).toBe(200);
        expect(res.body.settings).toMatchObject({ bankAccount: 'XXXXXXXX9012', bankAccountLast4: '9012', ifsc: 'HDFC0001234' });
        expectNoSecrets(res.body);
    });
});

describe('saving seller settings', () => {
    const save = (body: any) => call('patch', '/api/users/settings/vendor', 'seller-1', body);
    // What the seller settings page sends: every field, including the masked number it was shown
    const pageSave = (overrides: any = {}) => save({
        storeName: 'Seller Store', storeDescription: 'New description', bankAccountNumber: 'XXXXXXXX9012',
        bankIfscCode: 'HDFC0001234', beneficiaryName: 'Seller One', ...overrides
    });

    it('saving other settings with the masked number keeps the real number and logs no bank change', async () => {
        const res = await pageSave();

        expect(res.status).toBe(200);
        expect(vendor()).toMatchObject({ bankAccountNumber: FULL_ACCOUNT, description: 'New description' });
        expect(mockDb.auditLogs).toHaveLength(0);
        expectNoSecrets(res.body);
        expect(res.body.settings.bankAccountNumber).toBe('XXXXXXXX9012');
    });

    it.each(['****9012', 'XXXX9012', 'xxxxxxxx9012'])('a masked value %p is never saved', async (masked) => {
        await pageSave({ bankAccountNumber: masked });

        expect(vendor().bankAccountNumber).toBe(FULL_ACCOUNT);
    });

    it('a new account number is saved and audited (masked) in the same transaction, after taking the seller lock', async () => {
        const res = await pageSave({ bankAccountNumber: '555566667777' });

        expect(res.status).toBe(200);
        expect(vendor().bankAccountNumber).toBe('555566667777');
        expect(JSON.stringify(res.body)).not.toContain('555566667777');
        expect(mockDb.auditLogs).toHaveLength(1);
        const entry = mockDb.auditLogs[0];
        expect(entry).toMatchObject({ performedBy: 'seller-1', action: 'UPDATE_BANK_DETAILS', entity: 'Vendor', entityId: 'vendor-1' });
        expect(JSON.parse(entry.changes)).toEqual({
            bankAccountNumber: { before: 'XXXXXXXX9012', after: 'XXXXXXXX7777' },
            verification: { before: null, after: 'PENDING' }
        });
        expect(entry.changes).not.toContain(FULL_ACCOUNT);
        expect(entry.changes).not.toContain('555566667777');
        const lockIndex = mockDb.log.findIndex((l: string) => /FROM vendors WHERE owner_id = \? FOR UPDATE/.test(l));
        expect(lockIndex).toBeGreaterThanOrEqual(0);
        expect(lockIndex).toBeLessThan(mockDb.log.indexOf('vendor.upsert'));
    });

    it('an IFSC or beneficiary change is audited with before and after values', async () => {
        await pageSave({ bankIfscCode: 'ICIC0004321', beneficiaryName: 'Seller One Pvt Ltd' });

        expect(JSON.parse(mockDb.auditLogs[0].changes)).toEqual({
            bankIfscCode: { before: 'HDFC0001234', after: 'ICIC0004321' },
            beneficiaryName: { before: 'Seller One', after: 'Seller One Pvt Ltd' },
            verification: { before: null, after: 'PENDING' }
        });
    });

    it.each(['PENDING', 'PROCESSING'])('bank changes are refused while a payout is %s, and nothing is saved', async (status) => {
        mockDb.payouts = [{ id: 'po1', vendorId: 'vendor-1', status, amount: 500 }];

        const res = await pageSave({ bankAccountNumber: '555566667777', storeDescription: 'Changed too' });

        expect(res.status).toBe(409);
        expect(res.body.code).toBe('PAYOUT_IN_PROGRESS');
        expect(vendor()).toMatchObject({ bankAccountNumber: FULL_ACCOUNT, description: 'Old description' });
        expect(mockDb.auditLogs).toHaveLength(0);
    });

    it('an IFSC-only change is also refused during an open payout', async () => {
        mockDb.payouts = [{ id: 'po1', vendorId: 'vendor-1', status: 'PENDING', amount: 500 }];

        expect((await pageSave({ bankIfscCode: 'ICIC0004321' })).status).toBe(409);
        expect(vendor().bankIfscCode).toBe('HDFC0001234');
    });

    it('a seller with no payout details can add them during an open payout (one reserved by a Super Admin)', async () => {
        mockDb.payouts = [{ id: 'po1', vendorId: 'vendor-1', status: 'PENDING', amount: 500 }];
        vendor().bankAccountNumber = null;
        vendor().bankIfscCode = '';

        const res = await pageSave({ bankAccountNumber: '555566667777', bankIfscCode: 'ICIC0004321' });

        expect(res.status).toBe(200);
        expect(vendor()).toMatchObject({ bankAccountNumber: '555566667777', bankIfscCode: 'ICIC0004321' });
        expect(mockDb.auditLogs).toHaveLength(1);
        expect(mockDb.auditLogs[0].action).toBe('UPDATE_BANK_DETAILS');
    });

    it('adding a missing IFSC does not allow replacing the existing account number in the same save', async () => {
        mockDb.payouts = [{ id: 'po1', vendorId: 'vendor-1', status: 'PENDING', amount: 500 }];
        vendor().bankIfscCode = null;

        const res = await pageSave({ bankAccountNumber: '555566667777', bankIfscCode: 'ICIC0004321' });

        expect(res.status).toBe(409);
        expect(res.body.code).toBe('PAYOUT_IN_PROGRESS');
        expect(vendor()).toMatchObject({ bankAccountNumber: FULL_ACCOUNT, bankIfscCode: null });
    });

    it.each(['beneficiaryName', 'bankName'])('%s stays locked during an open payout even when it is currently empty', async (field) => {
        mockDb.payouts = [{ id: 'po1', vendorId: 'vendor-1', status: 'PENDING', amount: 500 }];
        vendor()[field] = null;

        const res = await pageSave({ [field]: 'New Value' });

        expect(res.status).toBe(409);
        expect(res.body.code).toBe('PAYOUT_IN_PROGRESS');
        expect(vendor()[field]).toBeNull();
        expect(mockDb.auditLogs).toHaveLength(0);
    });

    it('adding a missing account number together with an empty beneficiary name is refused as a whole', async () => {
        mockDb.payouts = [{ id: 'po1', vendorId: 'vendor-1', status: 'PENDING', amount: 500 }];
        vendor().bankAccountNumber = null;
        vendor().beneficiaryName = null;

        const res = await pageSave({ bankAccountNumber: '555566667777', beneficiaryName: 'Seller One' });

        expect(res.status).toBe(409);
        expect(vendor()).toMatchObject({ bankAccountNumber: null, beneficiaryName: null });
    });

    it.each(['bankAccountNumber', 'bankIfscCode'])('removing an existing %s stays blocked during an open payout', async (field) => {
        mockDb.payouts = [{ id: 'po1', vendorId: 'vendor-1', status: 'PROCESSING', amount: 500 }];
        const before = vendor()[field];

        const res = await pageSave({ [field]: null });

        expect(res.status).toBe(409);
        expect(res.body.code).toBe('PAYOUT_IN_PROGRESS');
        expect(vendor()[field]).toBe(before);
    });

    it('other settings can still be saved during an open payout (bank details unchanged)', async () => {
        mockDb.payouts = [{ id: 'po1', vendorId: 'vendor-1', status: 'PENDING', amount: 500 }];

        const res = await pageSave();

        expect(res.status).toBe(200);
        expect(vendor()).toMatchObject({ bankAccountNumber: FULL_ACCOUNT, description: 'New description' });
    });

    it('bank changes are allowed once payouts are settled or rejected', async () => {
        mockDb.payouts = [{ id: 'po1', vendorId: 'vendor-1', status: 'PAID', amount: 500 }, { id: 'po2', vendorId: 'vendor-1', status: 'REJECTED', amount: 500 }];

        expect((await pageSave({ bankAccountNumber: '555566667777' })).status).toBe(200);
        expect(vendor().bankAccountNumber).toBe('555566667777');
    });

    it('a bank change through the settings form resets verified payout details to PENDING', async () => {
        Object.assign(vendor(), { payoutDetailsStatus: 'VERIFIED', payoutDetailsVerifiedAt: new Date(), payoutDetailsVerifiedBy: 'super-1' });

        expect((await pageSave({ bankIfscCode: 'ICIC0004321' })).status).toBe(200);

        expect(vendor()).toMatchObject({
            bankIfscCode: 'ICIC0004321', payoutDetailsStatus: 'PENDING', payoutDetailsVerifiedAt: null, payoutDetailsVerifiedBy: null
        });
        expect(JSON.parse(mockDb.auditLogs[0].changes).verification).toEqual({ before: 'VERIFIED', after: 'PENDING' });
    });

    it('saving other settings keeps verified payout details VERIFIED', async () => {
        Object.assign(vendor(), { payoutDetailsStatus: 'VERIFIED', payoutDetailsVerifiedBy: 'super-1' });

        expect((await pageSave()).status).toBe(200);

        expect(vendor()).toMatchObject({ payoutDetailsStatus: 'VERIFIED', payoutDetailsVerifiedBy: 'super-1' });
    });
});

describe('AuditService.logAction', () => {
    it('stores changes as a JSON string (the column is text)', async () => {
        await AuditService.logAction({
            performedBy: 'super-1', performerRole: 'SUPER_ADMIN' as any, action: 'TEST', entity: 'User', entityId: 'u1',
            changes: { role: 'SELLER' }
        });

        expect(mockDb.auditLogs).toHaveLength(1);
        expect(mockDb.auditLogs[0].changes).toBe('{"role":"SELLER"}');
    });
});
