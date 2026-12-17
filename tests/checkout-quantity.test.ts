/**
 * Checkout item validation: a zero, fractional, negative or non-numeric quantity is refused on
 * both checkout paths before shipping is calculated or anything is written. Also covers the
 * system audit entry written when a return refund completes.
 *
 * Fully mocked: Prisma is a recording fake and Razorpay/email/shipping are stubbed. No database,
 * payment provider or mail server is touched.
 */
import request from 'supertest';
import jwt from 'jsonwebtoken';
import app from '../src/core/app';
import { OrderService, assertValidOrderItems } from '../src/feat/order/service';
import { AuditService } from '../src/shared/service/audit.service';
import { ShippingService } from '../src/services/ShippingService';

const mockCalls: string[] = [];
const mockUsers: any[] = [];
const mockAuditRows: any[] = [];

jest.mock('../src/infra/database/client', () => {
    const client: any = new Proxy({}, {
        get: (_t, model: string) => {
            if (model === '$transaction') return async (cb: any) => { mockCalls.push('$transaction'); return cb(client); };
            if (model === '$connect') return async () => { throw new Error('Real database connections are not allowed in these tests'); };
            if (model === 'then') return undefined;
            return new Proxy({}, {
                get: (_m, op: string) => async (args: any) => {
                    mockCalls.push(`${model}.${op}`);
                    if (model === 'user' && op === 'findUnique') return mockUsers.find(u => u.id === args?.where?.id) || null;
                    if (model === 'auditLog' && op === 'create') { mockAuditRows.push(args.data); return args.data; }
                    if (model === 'siteSetting') return null;
                    return null;
                }
            });
        }
    });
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
const address = { name: 'A', email: 'a@example.com', phone: '9999999999', address: '1 Road', city: 'Pune', state: 'MH', pincode: '411001' };
const validId = '7f1c2a50-1d1b-4c2e-9a35-2b8f0d6a1e11';

const BAD_QUANTITIES: Array<[string, unknown]> = [
    ['negative', -1], ['zero', 0], ['fractional', 1.5], ['a string', '2'], ['missing', undefined], ['NaN', Number.NaN]
];

let shippingSpy: jest.SpyInstance;
beforeEach(() => {
    mockCalls.length = 0;
    mockUsers.length = 0;
    mockAuditRows.length = 0;
    mockUsers.push({ id: 'cust-1', email: 'cust-1@example.com', name: 'cust-1', role: 'CUSTOMER', status: 'active', vendor: null });
    shippingSpy = jest.spyOn(ShippingService, 'calculateShipping').mockImplementation(async () => {
        throw new Error('shipping must not be calculated for an invalid cart');
    });
});
afterEach(() => jest.restoreAllMocks());

describe('assertValidOrderItems', () => {
    it('accepts whole-number quantities of at least 1', () => {
        expect(() => assertValidOrderItems([{ productId: validId, quantity: 1 }, { productId: validId, quantity: 7 }])).not.toThrow();
    });

    it.each(BAD_QUANTITIES)('refuses a %s quantity with a 400', (_label, quantity) => {
        expect(() => assertValidOrderItems([{ productId: validId, quantity }])).toThrow(expect.objectContaining({ statusCode: 400 }));
    });

    it.each([[[]], [null], [undefined], ['items'], [[{ quantity: 1 }]], [[null]]])('refuses an empty or malformed cart: %p', (items) => {
        expect(() => assertValidOrderItems(items)).toThrow(expect.objectContaining({ statusCode: 400 }));
    });
});

describe('POST /api/payments/create-razorpay-order (online checkout)', () => {
    it.each(BAD_QUANTITIES)('refuses a %s quantity before shipping is calculated or anything is written', async (_label, quantity) => {
        const res = await request(app)
            .post('/api/payments/create-razorpay-order')
            .set('Authorization', `Bearer ${token('cust-1')}`)
            .send({ items: [{ productId: validId, quantity, price: 1 }], shippingAddress: address });

        expect(res.status).toBe(400);
        expect(res.body.success).toBe(false);
        expect(shippingSpy).not.toHaveBeenCalled();
        // Only the authentication lookup touched the database
        expect(mockCalls.filter(c => c !== 'user.findUnique')).toEqual([]);
    });

    it('a cheap item cannot be offset by a negative quantity of another', async () => {
        const res = await request(app)
            .post('/api/payments/create-razorpay-order')
            .set('Authorization', `Bearer ${token('cust-1')}`)
            .send({ items: [{ productId: validId, quantity: 1 }, { productId: validId, quantity: -1 }], shippingAddress: address });

        expect(res.status).toBe(400);
        expect(mockCalls).not.toContain('$transaction');
    });

    it('a missing shipping address is a 400, not a server error', async () => {
        const res = await request(app)
            .post('/api/payments/create-razorpay-order')
            .set('Authorization', `Bearer ${token('cust-1')}`)
            .send({ items: [{ productId: validId, quantity: 1 }] });

        expect(res.status).toBe(400);
        expect(res.body.message).toMatch(/pincode/i);
    });
});

describe('POST /api/orders (cash on delivery)', () => {
    it.each(BAD_QUANTITIES)('refuses a %s quantity', async (_label, quantity) => {
        const res = await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${token('cust-1')}`)
            .send({
                customerName: 'A', customerEmail: 'a@example.com', customerPhone: '9999999999',
                shippingAddress: '1 Road', shippingCity: 'Pune', shippingPincode: '411001',
                items: [{ productId: validId, quantity }], paymentMethod: 'COD'
            });

        expect(res.status).toBe(400);
        expect(mockCalls).not.toContain('$transaction');
    });
});

describe('OrderService.createOrder', () => {
    it('refuses a negative quantity before opening a transaction (defence in depth)', async () => {
        await expect(OrderService.createOrder({
            userId: 'cust-1', customerName: 'A', customerEmail: 'a@example.com', customerPhone: '9999999999',
            shippingAddress: '1 Road', shippingCity: 'Pune', shippingPincode: '411001',
            items: [{ productId: validId, quantity: -3 }], paymentMethod: 'COD'
        })).rejects.toMatchObject({ statusCode: 400 });
        expect(mockCalls).not.toContain('$transaction');
    });
});

describe('System audit entries', () => {
    it('logAction accepts a null performer (an automated action) and stores null, not a placeholder id', async () => {
        await AuditService.logAction({
            performedBy: null, performerRole: 'ADMIN' as any, performerEmail: 'system',
            action: 'RETURN_REFUND_PROCESSED', entity: 'ReturnRequest', entityId: 'ret-1'
        });

        expect(mockAuditRows).toEqual([expect.objectContaining({ performedBy: null, performerEmail: 'system', action: 'RETURN_REFUND_PROCESSED' })]);
    });

    it('the return-refund audit no longer uses a placeholder performer id', () => {
        const source = require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'feat', 'return', 'service.ts'), 'utf8');
        expect(source).not.toMatch(/performedBy:\s*'SYSTEM/);
    });
});
