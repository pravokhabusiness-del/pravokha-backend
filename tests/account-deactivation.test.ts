/**
 * Admin "terminate account": a soft, reversible deactivation of the administrator's own account.
 * Nothing is deleted; a deactivated account cannot log in or use an existing session; the last
 * active Super Admin cannot deactivate themselves; another administrator can restore access.
 * Also checks the production CORS allow-list for the apex and www domains.
 *
 * Fully mocked: Prisma is an in-memory fake and Razorpay/email are stubbed. No database,
 * payment provider or mail server is touched.
 */
import request from 'supertest';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import app from '../src/core/app';
import { AuthService } from '../src/feat/auth/service';
import { PermissionService } from '../src/feat/auth/permission.service';

const PASSWORD = 'Correct-Horse-9';
const mockDb: any = { users: [], auditLogs: [], deleted: 0 };

jest.mock('../src/infra/database/client', () => {
    const client: any = {
        user: {
            findUnique: async ({ where }: any) => {
                const u = mockDb.users.find((x: any) =>
                    (where.id && x.id === where.id) || (where.email && x.email === where.email) || (where.googleId && x.googleId === where.googleId));
                return u ? { ...u, vendor: null, addresses: [], adminPermission: null } : null;
            },
            update: async ({ where, data }: any) => {
                const u = mockDb.users.find((x: any) => x.id === where.id);
                if (!u) throw new Error('Record to update not found');
                Object.assign(u, data);
                return { ...u };
            },
            delete: async () => { mockDb.deleted++; throw new Error('users must never be deleted'); },
            deleteMany: async () => { mockDb.deleted++; throw new Error('users must never be deleted'); }
        },
        auditLog: {
            create: async ({ data }: any) => {
                if (data.changes != null && typeof data.changes !== 'string') throw new Error('AuditLog.changes must be a string');
                mockDb.auditLogs.push(data);
                return data;
            }
        },
        $queryRaw: async (strings: TemplateStringsArray, ...values: any[]) => {
            const sql = strings.join('?');
            if (/FROM users WHERE role = \? FOR UPDATE/i.test(sql)) {
                return mockDb.users.filter((u: any) => u.role === values[0]).map((u: any) => ({ id: u.id, status: u.status }));
            }
            throw new Error(`Unexpected raw query: ${sql}`);
        },
        $connect: async () => { throw new Error('Real database connections are not allowed in these tests'); }
    };
    client.$transaction = async (cb: any) => {
        // Roll back on failure, like a real transaction
        const snapshot = JSON.stringify({ users: mockDb.users, auditLogs: mockDb.auditLogs });
        try {
            return await cb(client);
        } catch (error) {
            const restored = JSON.parse(snapshot);
            mockDb.users = restored.users; mockDb.auditLogs = restored.auditLogs;
            throw error;
        }
    };
    return { prisma: client };
});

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
const hash = bcrypt.hashSync(PASSWORD, 4);
const user = (id: string, role: string, status = 'active', extra: any = {}) => ({
    id, email: `${id}@example.com`, name: id, role, status, password: hash, resetToken: 'reset-secret', ...extra
});
const deactivate = (asUser: string, confirmEmail: any = `${asUser}@example.com`) =>
    request(app).post('/api/users/me/deactivate').set('Authorization', `Bearer ${token(asUser)}`).send({ confirmEmail });
const find = (id: string) => mockDb.users.find((u: any) => u.id === id);

beforeEach(() => {
    mockDb.users = [
        user('super-1', 'SUPER_ADMIN'), user('super-2', 'SUPER_ADMIN'),
        user('admin-1', 'ADMIN'), user('seller-1', 'SELLER'), user('cust-1', 'CUSTOMER', 'active', { googleId: 'g-cust-1' })
    ];
    mockDb.auditLogs = [];
    mockDb.deleted = 0;
});
afterEach(() => jest.restoreAllMocks());

describe('POST /api/users/me/deactivate', () => {
    it('deactivates the Super Admin’s own account softly, audits it, and deletes nothing', async () => {
        const res = await deactivate('super-1');

        expect(res.status).toBe(200);
        expect(find('super-1')).toMatchObject({ status: 'deactivated', suspendedBy: 'super-1', suspensionReason: 'Account deactivated by its owner' });
        expect(find('super-1').suspendedAt).toBeTruthy();
        expect(mockDb.users).toHaveLength(5);
        expect(mockDb.deleted).toBe(0);
        expect(mockDb.auditLogs).toEqual([expect.objectContaining({ performedBy: 'super-1', action: 'DEACTIVATE_OWN_ACCOUNT', entity: 'User', entityId: 'super-1' })]);
        // The response never includes the password hash or reset token
        expect(JSON.stringify(res.body)).not.toContain(hash);
        expect(JSON.stringify(res.body)).not.toContain('reset-secret');
    });

    it('an Admin can deactivate their own account', async () => {
        expect((await deactivate('admin-1')).status).toBe(200);
        expect(find('admin-1').status).toBe('deactivated');
    });

    it('confirmation is case-insensitive and ignores surrounding spaces', async () => {
        expect((await deactivate('admin-1', '  ADMIN-1@Example.com ')).status).toBe(200);
    });

    it.each([['missing'], [''], ['someone-else@example.com'], [123]])('a wrong or missing confirmation (%p) changes nothing', async (confirmEmail) => {
        const res = confirmEmail === 'missing'
            ? await request(app).post('/api/users/me/deactivate').set('Authorization', `Bearer ${token('super-1')}`).send({})
            : await deactivate('super-1', confirmEmail);

        expect(res.status).toBe(400);
        expect(res.body.code).toBe('CONFIRMATION_MISMATCH');
        expect(find('super-1').status).toBe('active');
        expect(mockDb.auditLogs).toHaveLength(0);
    });

    it('the last active Super Admin cannot deactivate themselves', async () => {
        find('super-2').status = 'suspended'; // a suspended Super Admin cannot administer either

        const res = await deactivate('super-1');

        expect(res.status).toBe(409);
        expect(res.body.code).toBe('LAST_SUPER_ADMIN');
        expect(find('super-1').status).toBe('active');
        expect(mockDb.auditLogs).toHaveLength(0);
    });

    it('two Super Admins cannot both deactivate (the second is the last one left)', async () => {
        expect((await deactivate('super-1')).status).toBe(200);
        expect((await deactivate('super-2')).status).toBe(409);
        expect(find('super-2').status).toBe('active');
    });

    it.each(['seller-1', 'cust-1'])('%s cannot use it (sellers and customers have open orders and payouts)', async (asUser) => {
        expect((await deactivate(asUser)).status).toBe(403);
        expect(find(asUser).status).toBe('active');
    });

    it('it only ever affects the caller, whatever id is sent', async () => {
        const res = await request(app).post('/api/users/me/deactivate')
            .set('Authorization', `Bearer ${token('admin-1')}`)
            .send({ confirmEmail: 'admin-1@example.com', id: 'super-1', userId: 'super-1' });

        expect(res.status).toBe(200);
        expect(find('super-1').status).toBe('active');
        expect(find('admin-1').status).toBe('deactivated');
    });
});

describe('a deactivated account is locked out', () => {
    beforeEach(() => { find('admin-1').status = 'deactivated'; });

    it('an existing session stops working on every authenticated request', async () => {
        const res = await request(app).get('/api/users/profile').set('Authorization', `Bearer ${token('admin-1')}`);

        expect(res.status).toBe(401);
        expect(res.body.code).toBe('ACCOUNT_DEACTIVATED');
    });

    it('cannot log in with the correct password', async () => {
        await expect(AuthService.login({ email: 'admin-1@example.com', password: PASSWORD } as any))
            .rejects.toMatchObject({ statusCode: 403 });
    });

    it('a wrong password still says only "Invalid credentials" (the status is not revealed)', async () => {
        await expect(AuthService.login({ email: 'admin-1@example.com', password: 'wrong-password' } as any))
            .rejects.toMatchObject({ statusCode: 401, message: 'Invalid credentials' });
    });

    it('cannot sign in with Google', async () => {
        find('cust-1').status = 'deactivated';
        await expect(AuthService.googleLogin({ googleId: 'g-cust-1', email: 'cust-1@example.com' }))
            .rejects.toMatchObject({ statusCode: 403 });
    });

    it('a suspended (not deactivated) account still logs in as before', async () => {
        find('cust-1').status = 'suspended';
        await expect(AuthService.login({ email: 'cust-1@example.com', password: PASSWORD } as any)).resolves.toHaveProperty('token');
    });

    it('another administrator can restore access, and the session works again', async () => {
        jest.spyOn(PermissionService, 'canPerform').mockResolvedValue(true);

        const restore = await request(app).patch('/api/users/admin-1/status')
            .set('Authorization', `Bearer ${token('super-1')}`).send({ status: 'active' });

        expect(restore.status).toBe(200);
        expect(find('admin-1').status).toBe('active');
        const res = await request(app).get('/api/users/profile').set('Authorization', `Bearer ${token('admin-1')}`);
        expect(res.status).not.toBe(401);
    });
});

describe('production CORS', () => {
    function productionApp(frontendUrl: string) {
        let prodApp: any;
        jest.isolateModules(() => {
            const actual = jest.requireActual('../src/core/config/env');
            jest.doMock('../src/core/config/env', () => ({ ...actual, config: { ...actual.config, nodeEnv: 'production', frontendUrl } }));
            prodApp = require('../src/core/app').default;
        });
        return prodApp;
    }
    const preflight = (target: any, origin: string) =>
        request(target).options('/api/products').set('Origin', origin).set('Access-Control-Request-Method', 'GET');

    it.each(['https://pravokha.com', 'https://www.pravokha.com'])('allows %s whichever domain FRONTEND_URL names', async (origin) => {
        for (const frontendUrl of ['https://pravokha.com', 'https://www.pravokha.com']) {
            const res = await preflight(productionApp(frontendUrl), origin);
            expect(res.headers['access-control-allow-origin']).toBe(origin);
        }
    });

    it.each(['https://evil.example.com', 'https://pravokha.com.evil.example', 'http://pravokha.com'])('does not allow %s', async (origin) => {
        const res = await preflight(productionApp('https://pravokha.com'), origin);
        expect(res.headers['access-control-allow-origin']).toBeUndefined();
    });
});
