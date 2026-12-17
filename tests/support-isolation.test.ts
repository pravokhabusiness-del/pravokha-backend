/**
 * Support tickets and chat: internal staff notes and staff-only flags.
 *
 * A seller can own a ticket or conversation, exactly like a customer. Only ADMIN / SUPER_ADMIN are
 * staff: the owner (customer or seller) must never see internal notes, write them, or have their
 * own messages recorded as staff replies.
 *
 * Fully mocked: Prisma is an in-memory stub; no database is touched.
 */
import request from 'supertest';
import jwt from 'jsonwebtoken';
import app from '../src/core/app';

const mockDb: any = { users: [], tickets: [], ticketMessages: [], conversations: [], supportMessages: [] };

jest.mock('../src/infra/database/client', () => {
    const matches = (row: any, where: any = {}) =>
        Object.entries(where).every(([k, v]) => row[k] === v);
    return {
        prisma: {
            user: { findUnique: async ({ where }: any) => mockDb.users.find((u: any) => u.id === where.id) || null },
            vendor: { findUnique: async () => null },
            supportTicket: {
                findUnique: async ({ where }: any) => mockDb.tickets.find((t: any) => t.id === where.id) || null,
                update: async ({ where, data }: any) => {
                    const t = mockDb.tickets.find((x: any) => x.id === where.id);
                    Object.assign(t, data);
                    return { ...t };
                }
            },
            ticketMessage: {
                findMany: async ({ where }: any) => mockDb.ticketMessages.filter((m: any) => matches(m, where)),
                create: async ({ data }: any) => {
                    const rec = { id: `tm-${mockDb.ticketMessages.length + 1}`, ...data };
                    mockDb.ticketMessages.push(rec);
                    return rec;
                }
            },
            supportConversation: {
                findUnique: async ({ where }: any) => mockDb.conversations.find((c: any) => c.id === where.id) || null,
                update: async ({ where, data }: any) => ({ id: where.id, ...data })
            },
            supportMessage: {
                findMany: async ({ where }: any) => mockDb.supportMessages.filter((m: any) => matches(m, where)),
                create: async ({ data }: any) => {
                    const rec = { id: `sm-${mockDb.supportMessages.length + 1}`, ...data };
                    mockDb.supportMessages.push(rec);
                    return rec;
                }
            },
            auditLog: { create: async () => ({}) },
            $connect: async () => { throw new Error('Real database connections are not allowed in these tests'); }
        }
    };
});

const token = (id: string) => jwt.sign({ id }, process.env.JWT_SECRET as string);
const user = (id: string, role: string) => ({ id, email: `${id}@example.com`, name: id, role, status: 'active', vendor: null });
const as = (id: string) => ({ Authorization: `Bearer ${token(id)}` });

beforeEach(() => {
    mockDb.users = [user('super-1', 'SUPER_ADMIN'), user('admin-1', 'ADMIN'), user('seller-1', 'SELLER'), user('cust-1', 'CUSTOMER')];
    mockDb.tickets = [
        { id: 't-seller', userId: 'seller-1', status: 'OPEN' },
        { id: 't-cust', userId: 'cust-1', status: 'OPEN' }
    ];
    mockDb.ticketMessages = [
        { id: 'm1', ticketId: 't-seller', senderId: 'seller-1', message: 'Payout question', isInternal: false },
        { id: 'm2', ticketId: 't-seller', senderId: 'admin-1', message: 'INTERNAL: check fraud flags', isInternal: true },
        { id: 'm3', ticketId: 't-seller', senderId: 'admin-1', message: 'We are looking into it', isInternal: false },
        { id: 'm4', ticketId: 't-cust', senderId: 'admin-1', message: 'INTERNAL: refund risk', isInternal: true },
        { id: 'm5', ticketId: 't-cust', senderId: 'admin-1', message: 'Refund approved', isInternal: false }
    ];
    mockDb.conversations = [{ id: 'c-seller', userId: 'seller-1' }, { id: 'c-cust', userId: 'cust-1' }];
    mockDb.supportMessages = [];
});

describe('GET /api/support/tickets/:id/messages — internal staff notes', () => {
    it.each([
        ['seller-1', 't-seller', ['m1', 'm3']],
        ['cust-1', 't-cust', ['m5']]
    ])('the ticket owner %s does not see internal notes', async (owner, ticket, visible) => {
        const res = await request(app).get(`/api/support/tickets/${ticket}/messages`).set(as(owner));

        expect(res.status).toBe(200);
        expect(res.body.messages.map((m: any) => m.id)).toEqual(visible);
        expect(JSON.stringify(res.body)).not.toMatch(/INTERNAL/);
    });

    it.each(['admin-1', 'super-1'])('staff (%s) see internal notes', async (staff) => {
        const res = await request(app).get('/api/support/tickets/t-seller/messages').set(as(staff));

        expect(res.status).toBe(200);
        expect(res.body.messages.map((m: any) => m.id)).toEqual(['m1', 'm2', 'm3']);
    });

    it("another user's ticket stays hidden (404)", async () => {
        const res = await request(app).get('/api/support/tickets/t-cust/messages').set(as('seller-1'));
        expect(res.status).toBe(404);
    });
});

describe('POST /api/support/tickets/:id/reply', () => {
    it.each([
        ['seller-1', 't-seller'],
        ['cust-1', 't-cust']
    ])('the owner %s cannot write an internal note, and their reply puts the ticket under review', async (owner, ticket) => {
        const res = await request(app).post(`/api/support/tickets/${ticket}/reply`).set(as(owner))
            .send({ message: 'Any update?', isInternal: true });

        expect(res.status).toBe(200);
        expect(res.body.message.isInternal).toBe(false);
        expect(mockDb.tickets.find((t: any) => t.id === ticket).status).toBe('UNDER_REVIEW');
    });

    it.each(['admin-1', 'super-1'])('staff (%s) can write an internal note; a staff reply awaits the user', async (staff) => {
        const note = await request(app).post('/api/support/tickets/t-seller/reply').set(as(staff))
            .send({ message: 'Escalated', isInternal: true });
        expect(note.body.message.isInternal).toBe(true);

        const reply = await request(app).post('/api/support/tickets/t-seller/reply').set(as(staff))
            .send({ message: 'Resolved' });
        expect(reply.body.message.isInternal).toBe(false);
        expect(mockDb.tickets.find((t: any) => t.id === 't-seller').status).toBe('AWAITING_USER');
    });
});

describe('POST /api/support/conversations/:id/messages — staff flag', () => {
    it.each([
        ['seller-1', 'c-seller'],
        ['cust-1', 'c-cust']
    ])("the owner %s's own message is not recorded as a staff message", async (owner, conversation) => {
        const res = await request(app).post(`/api/support/conversations/${conversation}/messages`).set(as(owner))
            .send({ message: 'Hello' });

        expect(res.status).toBe(200);
        expect(res.body.message.isAdmin).toBe(false);
    });

    it.each(['admin-1', 'super-1'])('a %s reply is recorded as a staff message', async (staff) => {
        const res = await request(app).post('/api/support/conversations/c-seller/messages').set(as(staff))
            .send({ message: 'How can we help?' });

        expect(res.body.message.isAdmin).toBe(true);
    });
});
