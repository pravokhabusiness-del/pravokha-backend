/**
 * Role-specific sign-in pages (customer, seller, admin, super-admin) and seller sign-up.
 *
 * Fully mocked: an in-memory fake replaces Prisma; no database or email is touched.
 */
import request from 'supertest';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import app from '../src/core/app';
import { AuthService } from '../src/feat/auth/service';

const mockDb: any = { users: [], vendors: [], auditLogs: [] };

jest.mock('../src/infra/database/client', () => {
    const userDelegate = {
        findUnique: async ({ where }: any) => mockDb.users.find((u: any) =>
            (where.id && u.id === where.id) || (where.email && u.email === where.email) || (where.googleId && u.googleId === where.googleId)) || null,
        create: async ({ data }: any) => {
            const rec = { id: `user-${mockDb.users.length + 1}`, status: 'active', googleId: null, ...data };
            mockDb.users.push(rec);
            return { ...rec };
        },
        update: async ({ where, data }: any) => {
            const u = mockDb.users.find((x: any) => x.id === where.id);
            Object.assign(u, data);
            return { ...u };
        }
    };
    const vendorDelegate = {
        findFirst: async ({ where }: any) => mockDb.vendors.find((v: any) =>
            where.OR.some((c: any) => (c.storeName && v.storeName.toLowerCase() === c.storeName.toLowerCase()) || (c.slug && v.slug === c.slug))) || null,
        findUnique: async ({ where }: any) => mockDb.vendors.find((v: any) => v.ownerId === where.ownerId) || null,
        create: async ({ data }: any) => {
            const rec = { id: `vendor-${mockDb.vendors.length + 1}`, ...data };
            mockDb.vendors.push(rec);
            return { id: rec.id };
        }
    };
    const auditLog = {
        create: async ({ data }: any) => {
            mockDb.auditLogs.push(data);
            return data;
        }
    };
    return {
        prisma: {
            user: userDelegate,
            vendor: vendorDelegate,
            auditLog,
            $transaction: async (cb: any) => {
                const snapshot = { users: [...mockDb.users], vendors: [...mockDb.vendors] };
                try {
                    return await cb({ user: userDelegate, vendor: vendorDelegate, auditLog });
                } catch (error) {
                    mockDb.users = snapshot.users;
                    mockDb.vendors = snapshot.vendors;
                    throw error;
                }
            },
            $connect: async () => { throw new Error('Real database connections are not allowed in these tests'); }
        }
    };
});

jest.mock('../src/shared/service/email.service', () => ({
    // A plain function: the Jest config resets jest.fn() implementations between tests
    EmailService: { sendPasswordResetEmail: async () => undefined }
}));

const PASSWORD = 'CorrectHorse9!';
let HASH = '';
const ROLES = ['CUSTOMER', 'SELLER', 'ADMIN', 'SUPER_ADMIN'] as const;
const PORTAL_FOR: Record<string, string> = { CUSTOMER: 'customer', SELLER: 'seller', ADMIN: 'admin', SUPER_ADMIN: 'super-admin' };
const PATH_FOR: Record<string, string> = { CUSTOMER: '/login', SELLER: '/seller/login', ADMIN: '/admin/login', SUPER_ADMIN: '/super-admin/login' };
const emailOf = (role: string) => `${role.toLowerCase()}@example.com`;

const login = (body: any) => request(app).post('/api/auth/login').send(body);
const roleInToken = (token: string) => (jwt.decode(token) as any)?.role;

beforeAll(async () => {
    HASH = await bcrypt.hash(PASSWORD, 10);
});

beforeEach(() => {
    mockDb.users = ROLES.map((role, i) => ({ id: `u-${i}`, email: emailOf(role), name: role, role, password: HASH, status: 'active', googleId: null }));
    mockDb.vendors = [{ id: 'v-existing', ownerId: 'u-1', storeName: 'Existing Store', slug: 'existing-store', status: 'ACTIVE' }];
    mockDb.auditLogs = [];
});

describe('Role-specific sign-in pages', () => {
    describe.each(ROLES)('%s account', (role) => {
        it(`signs in on its own page (${PATH_FOR[role]}) with a token for its real role`, async () => {
            const res = await login({ email: emailOf(role), password: PASSWORD, portal: PORTAL_FOR[role] });

            expect(res.status).toBe(200);
            expect(res.body.user.role).toBe(role);
            expect(roleInToken(res.body.token)).toBe(role);
        });

        it.each(ROLES.filter(r => r !== role))(`is refused on the %s page (403, no token, audited) and told where to sign in`, async (other) => {
            const res = await login({ email: emailOf(role), password: PASSWORD, portal: PORTAL_FOR[other] });

            expect(res.status).toBe(403);
            expect(res.body.token).toBeUndefined();
            expect(res.body.user).toBeUndefined();
            expect(res.body.message).toContain(PATH_FOR[role]);
            expect(mockDb.auditLogs).toHaveLength(1);
            expect(mockDb.auditLogs[0]).toMatchObject({ action: 'UNAUTHORIZED_ATTEMPT', entityId: mockDb.users.find((u: any) => u.role === role).id });
        });

        it.each(Object.values(PORTAL_FOR))('a wrong password on the %s page is a plain 401 (the role is not revealed)', async (portal) => {
            const res = await login({ email: emailOf(role), password: 'WrongPassword1', portal });

            expect(res.status).toBe(401);
            expect(res.body.message).toBe('Invalid credentials');
            expect(res.body.token).toBeUndefined();
            expect(mockDb.auditLogs).toHaveLength(0);
        });

        it('still signs in through the original page (no portal), unchanged', async () => {
            const res = await login({ email: emailOf(role), password: PASSWORD });

            expect(res.status).toBe(200);
            expect(roleInToken(res.body.token)).toBe(role);
        });
    });

    it('an unknown email is a plain 401 on every page', async () => {
        for (const portal of Object.values(PORTAL_FOR)) {
            const res = await login({ email: 'nobody@example.com', password: PASSWORD, portal });
            expect(res.status).toBe(401);
            expect(res.body.message).toBe('Invalid credentials');
        }
    });

    it('rejects an unknown portal value (400)', async () => {
        const res = await login({ email: emailOf('CUSTOMER'), password: PASSWORD, portal: 'owner' });

        expect(res.status).toBe(400);
        expect(res.body.token).toBeUndefined();
    });

    it('a role sent by the client is ignored: the token carries the real role', async () => {
        const res = await login({ email: emailOf('CUSTOMER'), password: PASSWORD, portal: 'customer', role: 'SUPER_ADMIN' });

        expect(res.status).toBe(200);
        expect(roleInToken(res.body.token)).toBe('CUSTOMER');
    });

    it('a customer cannot reach the super-admin page by claiming a role', async () => {
        const res = await login({ email: emailOf('CUSTOMER'), password: PASSWORD, portal: 'super-admin', role: 'SUPER_ADMIN' });

        expect(res.status).toBe(403);
        expect(res.body.token).toBeUndefined();
    });

    it('a deactivated account is refused before the page check', async () => {
        mockDb.users[0].status = 'deactivated';

        const res = await login({ email: emailOf('CUSTOMER'), password: PASSWORD, portal: 'customer' });

        expect(res.status).toBe(403);
        expect(res.body.message).toMatch(/deactivated/);
    });
});

describe('Google sign-in and sign-in pages', () => {
    it('rejects an unknown portal value before verifying the Google token', async () => {
        const res = await request(app).post('/api/auth/google-login').send({ idToken: 'x', portal: 'owner' });

        expect(res.status).toBe(400);
    });

    it.each(['seller', 'admin', 'super-admin'])('is not available on the %s page', async (portal) => {
        await expect(AuthService.googleLogin({ googleId: 'g1', email: emailOf('SELLER') }, portal as any))
            .rejects.toMatchObject({ statusCode: 400 });
        expect(mockDb.users.find((u: any) => u.email === emailOf('SELLER')).googleId).toBeNull();
    });

    it('on the customer page, a seller account linked to Google is refused (403, no token)', async () => {
        Object.assign(mockDb.users[1], { googleId: 'g-seller' });

        await expect(AuthService.googleLogin({ googleId: 'g-seller', email: emailOf('SELLER') }, 'customer'))
            .rejects.toMatchObject({ statusCode: 403, code: 'WRONG_LOGIN_PORTAL' });
    });

    it('on the customer page, a new Google user is created as a CUSTOMER', async () => {
        const result = await AuthService.googleLogin({ googleId: 'g-new', email: 'new@example.com', name: 'New' }, 'customer');

        expect(result.user.role).toBe('CUSTOMER');
    });
});

describe('Seller sign-up (POST /api/auth/register-seller)', () => {
    const body = (overrides: any = {}) => ({
        name: 'New Seller', email: 'newseller@example.com', password: 'StrongPass1', phoneNumber: '9876543210', storeName: 'Fresh Goods', ...overrides
    });
    const register = (b: any) => request(app).post('/api/auth/register-seller').send(b);

    it('creates a SELLER with a PENDING store, hashes the password and signs the seller in', async () => {
        const res = await register(body());

        expect(res.status).toBe(201);
        expect(res.body.user.role).toBe('SELLER');
        expect(roleInToken(res.body.token)).toBe('SELLER');
        const user = mockDb.users.find((u: any) => u.email === 'newseller@example.com');
        expect(user.password).not.toBe('StrongPass1');
        expect(await bcrypt.compare('StrongPass1', user.password)).toBe(true);
        expect(mockDb.vendors.find((v: any) => v.ownerId === user.id)).toMatchObject({ storeName: 'Fresh Goods', slug: 'fresh-goods', status: 'PENDING' });
        expect(mockDb.auditLogs[0]).toMatchObject({ action: 'CREATE', entityId: user.id });
    });

    it.each(['ADMIN', 'SUPER_ADMIN', 'CUSTOMER'])('ignores a client-sent role %s: the account is always a SELLER', async (role) => {
        const res = await register(body({ role }));

        expect(res.status).toBe(201);
        expect(mockDb.users.find((u: any) => u.email === 'newseller@example.com').role).toBe('SELLER');
    });

    it('ignores a client-sent store status: the store is always PENDING', async () => {
        await register(body({ status: 'ACTIVE', vendorStatus: 'ACTIVE' }));

        expect(mockDb.vendors.at(-1).status).toBe('PENDING');
    });

    it('refuses an email that already has an account (existing accounts are kept)', async () => {
        const res = await register(body({ email: emailOf('CUSTOMER') }));

        expect(res.status).toBe(400);
        expect(mockDb.users.find((u: any) => u.email === emailOf('CUSTOMER')).role).toBe('CUSTOMER');
        expect(mockDb.vendors).toHaveLength(1);
    });

    it('refuses a store name that is already taken', async () => {
        const res = await register(body({ storeName: 'existing store' }));

        expect(res.status).toBe(400);
        expect(res.body.message).toMatch(/store name/i);
        expect(mockDb.users.find((u: any) => u.email === 'newseller@example.com')).toBeUndefined();
    });

    it.each([
        ['no store name', { storeName: undefined }],
        ['a short password', { password: 'short' }],
        ['an invalid email', { email: 'nope' }],
        ['an invalid mobile number', { phoneNumber: '12345' }]
    ])('refuses %s (400)', async (_label, overrides) => {
        const res = await register(body(overrides));

        expect(res.status).toBe(400);
        expect(mockDb.users).toHaveLength(4);
    });

    it('the new seller can sign in on the seller page but not the customer page', async () => {
        await register(body());

        expect((await login({ email: 'newseller@example.com', password: 'StrongPass1', portal: 'seller' })).status).toBe(200);
        expect((await login({ email: 'newseller@example.com', password: 'StrongPass1', portal: 'customer' })).status).toBe(403);
    });
});

describe('Registration permissions', () => {
    it('customer sign-up always creates a CUSTOMER, whatever role is sent', async () => {
        const res = await request(app).post('/api/auth/register')
            .send({ name: 'Cust', email: 'cust2@example.com', password: 'StrongPass1', role: 'SUPER_ADMIN' });

        expect(res.status).toBe(201);
        expect(roleInToken(res.body.token)).toBe('CUSTOMER');
    });

    it.each(['/api/auth/register-admin', '/api/auth/register-super-admin', '/api/auth/admin/register'])('there is no public admin sign-up (%s)', async (path) => {
        const res = await request(app).post(path).send({ name: 'X', email: 'x@example.com', password: 'StrongPass1' });

        expect(res.status).toBe(404);
        expect(mockDb.users).toHaveLength(4);
    });
});

describe('Forgot password works for every role', () => {
    it.each(ROLES)('%s: a reset link is issued for the account', async (role) => {
        const res = await request(app).post('/api/auth/password-reset').send({ email: emailOf(role) });

        expect(res.status).toBe(200);
        expect(res.body.success).toBe(true);
        expect(mockDb.users.find((u: any) => u.role === role).resetToken).toMatch(/^[a-f0-9]{64}$/);
    });

    it('an unknown email gets the same neutral answer', async () => {
        const res = await request(app).post('/api/auth/password-reset').send({ email: 'nobody@example.com' });

        expect(res.status).toBe(200);
        expect(res.body.message).toMatch(/If an account exists/);
    });
});
