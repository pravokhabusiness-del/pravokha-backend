import request from 'supertest';
import app from '../src/core/app';
import { prisma } from '../src/infra/database/client';
import { config } from '../src/core/config/env';

// Mock Prisma
jest.mock('../src/infra/database/client', () => ({
    prisma: {
        user: {
            findUnique: jest.fn(),
            create: jest.fn(),
            update: jest.fn(),
        },
    },
}));

// Mock Google token verification (delegates lazily so the mock can be configured per test)
const mockVerifyIdToken = jest.fn();
jest.mock('google-auth-library', () => ({
    OAuth2Client: class {
        verifyIdToken(...args: any[]) {
            return mockVerifyIdToken(...args);
        }
    },
}));

describe('Auth API', () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    describe('POST /api/auth/register', () => {
        it('should register a new user', async () => {
            (prisma.user.findUnique as jest.Mock).mockResolvedValue(null);
            (prisma.user.create as jest.Mock).mockResolvedValue({
                id: '1',
                email: 'test@example.com',
                password: 'hashedpassword',
                name: 'Test User',
                role: 'DEALER',
            });

            const res = await request(app).post('/api/auth/register').send({
                email: 'test@example.com',
                password: 'password123',
                name: 'Test User',
            });

            expect(res.status).toBe(201);
            expect(res.body.success).toBe(true);
            expect(res.body.user.email).toBe('test@example.com');
        });

        it('should fail if email exists', async () => {
            (prisma.user.findUnique as jest.Mock).mockResolvedValue({ id: '1', email: 'test@example.com' });

            const res = await request(app).post('/api/auth/register').send({
                email: 'test@example.com',
                password: 'password123',
                name: 'Test User',
            });

            expect(res.status).toBe(400);
            expect(res.body.message).toBe('Email already exists');
        });

        it('should accept phoneNumber and name correctly', async () => {
            (prisma.user.findUnique as jest.Mock).mockResolvedValue(null);
            (prisma.user.create as jest.Mock).mockResolvedValue({
                id: '2',
                email: 'foo@bar.com',
                password: 'hashed',
                name: 'Foo',
                phoneNumber: '9876543210',
                role: 'CUSTOMER'
            });

            const res = await request(app).post('/api/auth/register').send({
                email: 'foo@bar.com',
                password: 'password123',
                name: 'Foo',
                phoneNumber: '9876543210'
            });

            expect(res.status).toBe(201);
            expect(res.body.success).toBe(true);
            expect(res.body.user.email).toBe('foo@bar.com');
        });

        it.each(['ADMIN', 'SUPER_ADMIN', 'SELLER'])('should ignore a requested %s role and create a CUSTOMER', async (role) => {
            (prisma.user.findUnique as jest.Mock).mockResolvedValue(null);
            (prisma.user.create as jest.Mock).mockResolvedValue({
                id: '3', email: 'evil@example.com', name: 'Evil', role: 'CUSTOMER',
            });

            const res = await request(app).post('/api/auth/register').send({
                email: 'evil@example.com',
                password: 'password123',
                name: 'Evil',
                role,
            });

            expect(res.status).toBe(201);
            expect(prisma.user.create).toHaveBeenCalledTimes(1);
            const { data } = (prisma.user.create as jest.Mock).mock.calls[0][0];
            expect(data.role).toBe('CUSTOMER');
        });

        it('should never pass privileged or unknown fields to user creation', async () => {
            (prisma.user.findUnique as jest.Mock).mockResolvedValue(null);
            (prisma.user.create as jest.Mock).mockResolvedValue({
                id: '4', email: 'x@example.com', name: 'Xavier', role: 'CUSTOMER',
            });

            const res = await request(app).post('/api/auth/register').send({
                email: 'x@example.com',
                password: 'password123',
                name: 'Xavier',
                role: 'ADMIN',
                status: 'active',
                googleId: 'attacker-google-id',
                resetToken: 'attacker-token',
                resetTokenExpires: '2099-01-01',
            });

            expect(res.status).toBe(201);
            const { data } = (prisma.user.create as jest.Mock).mock.calls[0][0];
            expect(Object.keys(data).sort()).toEqual(['email', 'name', 'password', 'role']);
            expect(data.role).toBe('CUSTOMER');
            expect(data.password).not.toBe('password123');
        });
    });

    describe('POST /api/auth/google-login', () => {
        const originalClientId = config.google.clientId;
        const originalNodeEnv = config.nodeEnv;

        const validPayload = {
            sub: 'google-sub-123',
            email: 'real@gmail.com',
            email_verified: true,
            name: 'Real User',
            picture: 'https://example.com/a.png',
        };
        const mockTicket = (payload: any) => ({ getPayload: () => payload });

        beforeEach(() => {
            config.google.clientId = 'test-client-id';
        });

        afterAll(() => {
            config.google.clientId = originalClientId;
            config.nodeEnv = originalNodeEnv;
        });

        it.each(['mock_test_token', 'test_anything'])('should reject fake token "%s"', async (idToken) => {
            mockVerifyIdToken.mockRejectedValue(new Error('Wrong number of segments'));

            const res = await request(app).post('/api/auth/google-login').send({ idToken });

            expect(res.status).toBe(401);
            expect(res.body.token).toBeUndefined();
            expect(prisma.user.findUnique).not.toHaveBeenCalled();
            expect(prisma.user.create).not.toHaveBeenCalled();
        });

        it('should reject login when Google Client ID is not configured', async () => {
            config.google.clientId = undefined;

            const res = await request(app).post('/api/auth/google-login').send({ idToken: 'mock_test_token' });

            expect(res.status).toBe(503);
            expect(res.body.token).toBeUndefined();
            expect(mockVerifyIdToken).not.toHaveBeenCalled();
            expect(prisma.user.findUnique).not.toHaveBeenCalled();
        });

        it.each(['development', 'production'] as const)('should reject a token Google fails to verify (%s)', async (env) => {
            config.nodeEnv = env;
            mockVerifyIdToken.mockRejectedValue(new Error('Invalid token signature'));

            const res = await request(app).post('/api/auth/google-login').send({ idToken: 'forged.jwt.token' });

            expect(res.status).toBe(401);
            expect(res.body.token).toBeUndefined();
            expect(prisma.user.findUnique).not.toHaveBeenCalled();
            expect(prisma.user.create).not.toHaveBeenCalled();
            config.nodeEnv = originalNodeEnv;
        });

        it.each([
            ['email_verified is false', { ...validPayload, email_verified: false }],
            ['email_verified is missing', { ...validPayload, email_verified: undefined }],
            ['email is missing', { ...validPayload, email: undefined }],
            ['sub is missing', { ...validPayload, sub: undefined }],
            ['payload is empty', undefined],
        ])('should reject when %s', async (_label, payload) => {
            mockVerifyIdToken.mockResolvedValue(mockTicket(payload));

            const res = await request(app).post('/api/auth/google-login').send({ idToken: 'valid.looking.token' });

            expect(res.status).toBe(401);
            expect(res.body.token).toBeUndefined();
            expect(prisma.user.findUnique).not.toHaveBeenCalled();
        });

        it.each([undefined, 12345, { a: 1 }])('should return 400 for missing or non-string idToken (%p)', async (idToken) => {
            const res = await request(app).post('/api/auth/google-login').send({ idToken });

            expect(res.status).toBe(400);
            expect(mockVerifyIdToken).not.toHaveBeenCalled();
        });

        it.each(['ADMIN', 'SUPER_ADMIN'])('should not auto-link Google to an existing %s account', async (role) => {
            mockVerifyIdToken.mockResolvedValue(mockTicket(validPayload));
            (prisma.user.findUnique as jest.Mock)
                .mockResolvedValueOnce(null) // lookup by googleId
                .mockResolvedValueOnce({ id: 'admin-1', email: validPayload.email, role, googleId: null }); // lookup by email

            const res = await request(app).post('/api/auth/google-login').send({ idToken: 'valid.google.token' });

            expect(res.status).toBe(403);
            expect(res.body.token).toBeUndefined();
            expect(prisma.user.update).not.toHaveBeenCalled();
        });

        it('should link Google to an existing CUSTOMER account with a verified matching email', async () => {
            mockVerifyIdToken.mockResolvedValue(mockTicket(validPayload));
            (prisma.user.findUnique as jest.Mock)
                .mockResolvedValueOnce(null)
                .mockResolvedValueOnce({ id: 'cust-1', email: validPayload.email, role: 'CUSTOMER', googleId: null });
            (prisma.user.update as jest.Mock).mockResolvedValue({
                id: 'cust-1', email: validPayload.email, name: 'Real User', role: 'CUSTOMER', googleId: validPayload.sub,
            });

            const res = await request(app).post('/api/auth/google-login').send({ idToken: 'valid.google.token' });

            expect(res.status).toBe(200);
            expect(res.body.token).toEqual(expect.any(String));
            expect(prisma.user.update).toHaveBeenCalledWith({ where: { id: 'cust-1' }, data: { googleId: validPayload.sub } });
        });

        it('should create a CUSTOMER for a new, verified Google user', async () => {
            mockVerifyIdToken.mockResolvedValue(mockTicket(validPayload));
            (prisma.user.findUnique as jest.Mock).mockResolvedValue(null);
            (prisma.user.create as jest.Mock).mockResolvedValue({
                id: 'new-1', email: validPayload.email, name: 'Real User', role: 'CUSTOMER', googleId: validPayload.sub,
            });

            const res = await request(app).post('/api/auth/google-login').send({ idToken: 'valid.google.token' });

            expect(res.status).toBe(200);
            expect(res.body.token).toEqual(expect.any(String));
            expect(mockVerifyIdToken).toHaveBeenCalledWith({ idToken: 'valid.google.token', audience: 'test-client-id' });
            expect(prisma.user.findUnique).toHaveBeenCalledWith({ where: { googleId: validPayload.sub } });
            const { data } = (prisma.user.create as jest.Mock).mock.calls[0][0];
            expect(data.role).toBe('CUSTOMER');
            expect(data.googleId).toBe(validPayload.sub);
        });

        it('should still log in an existing Google-linked user by subject', async () => {
            mockVerifyIdToken.mockResolvedValue(mockTicket(validPayload));
            (prisma.user.findUnique as jest.Mock).mockResolvedValueOnce({
                id: 'cust-2', email: validPayload.email, name: 'Real User', role: 'CUSTOMER', googleId: validPayload.sub,
            });

            const res = await request(app).post('/api/auth/google-login').send({ idToken: 'valid.google.token' });

            expect(res.status).toBe(200);
            expect(res.body.token).toEqual(expect.any(String));
            expect(prisma.user.create).not.toHaveBeenCalled();
            expect(prisma.user.update).not.toHaveBeenCalled();
        });
    });

    describe('POST /api/auth/login', () => {
        it('should return 401 for unknown user', async () => {
            (prisma.user.findUnique as jest.Mock).mockResolvedValue(null);

            const res = await request(app).post('/api/auth/login').send({
                email: 'nonexistent@example.com',
                password: 'password123',
            });

            expect(res.status).toBe(401);
            expect(res.body.message).toBe('Invalid credentials');
        });

        it('should return 401 for wrong password', async () => {
            const bcrypt = require('bcryptjs');
            const hashed = await bcrypt.hash('correct', 10);

            (prisma.user.findUnique as jest.Mock).mockResolvedValue({
                id: '1',
                email: 'test@example.com',
                password: hashed,
                name: 'Test User',
                role: 'CUSTOMER',
            });

            const res = await request(app).post('/api/auth/login').send({
                email: 'test@example.com',
                password: 'wrongpassword',
            });

            expect(res.status).toBe(401);
            expect(res.body.message).toBe('Invalid credentials');
        });
    });
});
