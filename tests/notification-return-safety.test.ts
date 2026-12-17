/**
 * Notification and return-request safety tests.
 *
 * Fully mocked: Prisma is an in-memory stub, email transports and Razorpay are stubbed,
 * so these tests never touch the database, send email/SMS, or call a payment API.
 */
import request from 'supertest';
import jwt from 'jsonwebtoken';
import app from '../src/core/app';
import { marketplaceEmitter, MARKETPLACE_EVENTS } from '../src/shared/util/events';

const mockDb: any = { users: [] };
const mockReturnFindMany = jest.fn(async (_args: any) => []);
const mockOrderUpdate = jest.fn(async (args: any) => ({ id: args.where.id, ...args.data }));
const mockMailSends: any[] = [];

jest.mock('../src/infra/database/client', () => ({
    prisma: {
        user: { findUnique: async ({ where }: any) => mockDb.users.find((u: any) => u.id === where.id) || null },
        returnRequest: { findMany: async (args: any) => { mockReturnFindMany(args); return []; } },
        vendor: { findUnique: async () => null },
        order: { update: async (args: any) => { mockOrderUpdate(args); return { id: args.where.id, ...args.data }; } },
        auditLog: { create: async () => ({}) },
        $connect: async () => { throw new Error('Real database connections are not allowed in these tests'); }
    }
}));

jest.mock('../src/services/email.service', () => ({
    EmailService: {
        sendOrderConfirmation: async (to: string) => { mockMailSends.push({ type: 'order_confirmation', to }); },
        sendCancellationNotice: async (to: string) => { mockMailSends.push({ type: 'order_cancellation', to }); }
    }
}));

jest.mock('../src/feat/email/service', () => ({
    emailService: { sendEmail: async () => ({ success: true }), sendOrderConfirmation: async () => undefined, sendPaymentSuccess: async () => undefined }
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

const token = (id: string) => jwt.sign({ id }, process.env.JWT_SECRET as string);
const user = (id: string, role: string) => ({ id, email: `${id}@example.com`, name: id, role, status: 'active', vendor: null });

beforeEach(() => {
    mockDb.users = [
        user('super-1', 'SUPER_ADMIN'),
        user('admin-1', 'ADMIN'),
        user('seller-1', 'SELLER'),
        user('cust-1', 'CUSTOMER'),
        user('legacy-1', 'USER')
    ];
    mockReturnFindMany.mockClear();
    mockOrderUpdate.mockClear();
    mockMailSends.length = 0;
});

describe('POST /api/email/send — not an open mail relay', () => {
    const sendAs = (asUser: string, body: any) =>
        request(app).post('/api/email/send').set('Authorization', `Bearer ${token(asUser)}`).send(body);
    const body = { type: 'order_confirmation', to: 'victim@example.com', data: { orderNumber: 'X', items: [] }, dry_run: false };

    it.each(['cust-1', 'seller-1', 'legacy-1'])('refuses %s and sends nothing', async (id) => {
        const res = await sendAs(id, body);

        expect(res.status).toBe(403);
        expect(mockMailSends).toHaveLength(0);
    });

    it('rejects unauthenticated requests', async () => {
        const res = await request(app).post('/api/email/send').send(body);

        expect(res.status).toBe(401);
        expect(mockMailSends).toHaveLength(0);
    });

    it('still allows a platform admin (dry run, nothing sent)', async () => {
        const res = await sendAs('admin-1', { ...body, dry_run: true });

        expect(res.status).toBe(200);
        expect(mockMailSends).toHaveLength(0);
    });
});

describe('GET /api/returns — scoping and customer data', () => {
    const listAs = (asUser: string) => request(app).get('/api/returns').set('Authorization', `Bearer ${token(asUser)}`);
    const lastWhere = () => mockReturnFindMany.mock.calls[mockReturnFindMany.mock.calls.length - 1][0].where;

    it.each([['cust-1'], ['legacy-1']])('%s sees only its own return requests', async (id) => {
        const res = await listAs(id);

        expect(res.status).toBe(200);
        expect(lastWhere()).toEqual({ customerId: id });
    });

    // Sellers see approved returns on their own vendor's orders (tests/return-workflow.test.ts);
    // a seller without a vendor sees nothing and the returns table is not even queried
    it('a seller without a vendor sees no return requests', async () => {
        const res = await listAs('seller-1');

        expect(res.status).toBe(200);
        expect(res.body.data).toEqual([]);
        expect(mockReturnFindMany).not.toHaveBeenCalled();
    });

    it.each([['admin-1'], ['super-1']])('%s (platform admin) sees all return requests', async (id) => {
        const res = await listAs(id);

        expect(res.status).toBe(200);
        expect(lastWhere()).not.toHaveProperty('customerId');
    });

    it("never returns the customer's password hash or reset token", async () => {
        await listAs('admin-1');

        const customerInclude = mockReturnFindMany.mock.calls[0][0].include.customer;
        expect(customerInclude).toEqual({ select: { id: true, name: true, email: true, phoneNumber: true } });
        expect(customerInclude.select).not.toHaveProperty('password');
        expect(customerInclude.select).not.toHaveProperty('resetToken');
    });
});

describe('Delivery OTP', () => {
    // The OTP is now generated inside the status-update transaction (see tests/delivery-otp.test.ts,
    // which also checks it is never logged). The post-commit listener must not create or log one.
    it('the status-changed listener no longer generates or logs a delivery OTP', async () => {
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        try {
            marketplaceEmitter.emit(MARKETPLACE_EVENTS.ORDER_STATUS_CHANGED, {
                orderId: 'order-1', oldStatus: 'SHIPPED', newStatus: 'OUT_FOR_DELIVERY', userId: 'seller-1', role: 'SELLER', metadata: {}
            });
            await new Promise(resolve => setImmediate(resolve));

            expect(mockOrderUpdate).not.toHaveBeenCalled();
            const logged = logSpy.mock.calls.map(args => args.map(String).join(' ')).join('\n');
            expect(logged).not.toMatch(/OTP/i);
        } finally {
            logSpy.mockRestore();
        }
    });
});
