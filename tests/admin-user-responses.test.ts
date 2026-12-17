/**
 * Admin suspend/activate responses never include the password hash or password-reset token.
 *
 * The admin controller creates its own PrismaClient, so this file replaces the PrismaClient
 * constructor with one in-memory fake (shared with every other module). No database, payment
 * provider or mail server is touched.
 */
import request from 'supertest';
import jwt from 'jsonwebtoken';
import app from '../src/core/app';
import { PermissionService } from '../src/feat/auth/permission.service';

const PASSWORD_HASH = '$2b$10$abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOP';
const RESET_TOKEN = 'reset-token-secret-value';

const mockDb: any = { users: [], auditLogs: [] };

// PrismaClient is constructed while modules are imported (before this file's consts are
// initialised), so the fake is built by a hoisted function and kept in a var
// eslint-disable-next-line no-var
var mockClientInstance: any;
function mockClient(): any {
    return mockClientInstance ||= mockBuildClient();
}
function mockBuildClient(): any {
    return {
        user: {
            findUnique: async ({ where }: any) => {
                const u = mockDb.users.find((x: any) => x.id === where.id);
                return u ? { ...u, vendor: null } : null;
            },
            update: async ({ where, data }: any) => {
                const u = mockDb.users.find((x: any) => x.id === where.id);
                if (!u) throw new Error('Record to update not found');
                Object.assign(u, data);
                return { ...u }; // every column, as Prisma returns without a select
            }
        },
        auditLog: {
            create: async ({ data }: any) => { mockDb.auditLogs.push(data); return data; }
        },
        $connect: async () => { throw new Error('Real database connections are not allowed in these tests'); },
        $disconnect: async () => undefined
    };
}

jest.mock('@prisma/client', () => ({
    ...jest.requireActual('@prisma/client'),
    PrismaClient: jest.fn(() => mockClient())
}));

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

jest.mock('../src/shared/service/email.service', () => ({
    EmailService: new Proxy({}, { get: () => async () => undefined })
}));

const token = (id: string) => jwt.sign({ id }, process.env.JWT_SECRET as string);
const user = (id: string, role: string, status = 'active') => ({
    id, email: `${id}@example.com`, name: id, role, status,
    password: PASSWORD_HASH, resetToken: RESET_TOKEN, resetTokenExpires: new Date('2026-12-01T00:00:00Z')
});
const post = (path: string, asUser: string, body?: any) =>
    request(app).post(path).set('Authorization', `Bearer ${token(asUser)}`).send(body);

function expectNoSecrets(body: any) {
    const text = JSON.stringify(body);
    expect(text).not.toContain(PASSWORD_HASH);
    expect(text).not.toContain(RESET_TOKEN);
    expect(body.data).not.toHaveProperty('password');
    expect(body.data).not.toHaveProperty('resetToken');
    expect(body.data).not.toHaveProperty('resetTokenExpires');
}

beforeEach(() => {
    mockDb.users = [user('super-1', 'SUPER_ADMIN'), user('admin-1', 'ADMIN'), user('cust-1', 'CUSTOMER')];
    mockDb.auditLogs = [];
    jest.spyOn(PermissionService, 'canPerform').mockResolvedValue(true);
});

afterEach(() => jest.restoreAllMocks());

describe('admin user-management responses', () => {
    it.each(['super-1', 'admin-1'])('POST /api/admin/users/:userId/suspend as %s returns no password hash or reset token', async (asUser) => {
        const res = await post('/api/admin/users/cust-1/suspend', asUser, { reason: 'Policy violation' });

        expect(res.status).toBe(200);
        expectNoSecrets(res.body);
        expect(res.body.data).toMatchObject({ id: 'cust-1', status: 'suspended', suspensionReason: 'Policy violation' });
        expect(mockDb.auditLogs).toHaveLength(1);
    });

    it.each(['super-1', 'admin-1'])('POST /api/admin/users/:userId/activate as %s returns no password hash or reset token', async (asUser) => {
        mockDb.users[2].status = 'suspended';

        const res = await post('/api/admin/users/cust-1/activate', asUser);

        expect(res.status).toBe(200);
        expectNoSecrets(res.body);
        expect(res.body.data).toMatchObject({ id: 'cust-1', status: 'active' });
    });

    it('the stored record keeps its password hash (only the response is redacted)', async () => {
        await post('/api/admin/users/cust-1/suspend', 'super-1', { reason: 'Policy violation' });

        expect(mockDb.users[2].password).toBe(PASSWORD_HASH);
    });
});
