/**
 * Tests for the FRONTEND checkout payment-outcome helpers
 * (pravokha-frontend/src/feat/checkout/utils/paymentOutcome.ts).
 *
 * The frontend has no test runner installed, so this pure, dependency-free module is
 * exercised with the backend's existing Jest setup. No network, database or React involved.
 */
import {
    checkoutDisplayTotal,
    classifyPaymentStatus,
    rememberUnconfirmedPayment,
    readUnconfirmedPayment,
    clearUnconfirmedPayment
} from '../../pravokha-frontend/src/feat/checkout/utils/paymentOutcome';

// Minimal in-memory localStorage for the Node test environment
class MemoryStorage {
    private store = new Map<string, string>();
    getItem(key: string) { return this.store.has(key) ? this.store.get(key)! : null; }
    setItem(key: string, value: string) { this.store.set(key, String(value)); }
    removeItem(key: string) { this.store.delete(key); }
    clear() { this.store.clear(); }
}

beforeEach(() => {
    (global as any).localStorage = new MemoryStorage();
});

afterAll(() => {
    delete (global as any).localStorage;
});

describe('classifyPaymentStatus (what the success page may claim)', () => {
    it('only an explicit backend PAID counts as a successful payment (the only state that clears the cart)', () => {
        expect(classifyPaymentStatus('PAID', 'online')).toBe('paid');
        expect(classifyPaymentStatus('paid', 'online')).toBe('paid');
    });

    it.each([
        ['UNPAID', 'online', 'pending'],
        ['PROCESSING', 'online', 'pending'],
        ['PENDING', 'online', 'pending'],
        ['FAILED', 'online', 'failed'],
        ['UNPAID', 'COD', 'cod'],
        ['REFUND_PENDING', 'online', 'refund'],
        ['REFUND_FAILED', 'online', 'refund'],
        ['REFUNDED', 'online', 'refund'],
        ['PARTIALLY_REFUNDED', 'online', 'refund'],
        ['SOMETHING_NEW', 'online', 'unknown'],
        [undefined, undefined, 'unknown'],
        [null, 'online', 'unknown']
    ])('%s (%s) -> %s, never "paid"', (paymentStatus, method, expected) => {
        const state = classifyPaymentStatus(paymentStatus, method);
        expect(state).toBe(expected);
        expect(state).not.toBe('paid');
    });

    it('a COD order is never shown as paid while unpaid', () => {
        expect(classifyPaymentStatus('UNPAID', 'cod')).toBe('cod');
    });
});

describe('checkoutDisplayTotal (success page total)', () => {
    it('single-seller: uses the backend checkout total', () => {
        expect(checkoutDisplayTotal({
            totalAmount: 500,
            checkout: { orderCount: 1, totalAmount: 500, orders: [{ orderNumber: 'ORD-1', totalAmount: 500 }] }
        })).toMatchObject({ total: 500, orderCount: 1 });
    });

    it('multi-seller: shows the whole checkout total, not the first order total', () => {
        const result = checkoutDisplayTotal({
            totalAmount: 500,
            paymentStatus: 'UNPAID',
            checkout: {
                orderCount: 2, totalAmount: 800,
                orders: [{ orderNumber: 'ORD-1', totalAmount: 500 }, { orderNumber: 'ORD-2', totalAmount: 300 }]
            }
        });
        expect(result.total).toBe(800);
        expect(result.orderCount).toBe(2);
        expect(result.orders.map(o => o.orderNumber)).toEqual(['ORD-1', 'ORD-2']);
    });

    it('falls back to the order total for an older backend response without checkout data', () => {
        expect(checkoutDisplayTotal({ totalAmount: 450 })).toEqual({ total: 450, orderCount: 1, orders: [] });
    });

    it('returns no total for missing or invalid amounts (never invents one)', () => {
        expect(checkoutDisplayTotal(null).total).toBeNull();
        expect(checkoutDisplayTotal({ totalAmount: 'abc', checkout: { totalAmount: NaN } }).total).toBeNull();
    });

    it('drops malformed order rows', () => {
        const result = checkoutDisplayTotal({ checkout: { totalAmount: 300, orders: [{ orderNumber: 'ORD-1', totalAmount: 300 }, { bad: true }] } });
        expect(result.orders).toHaveLength(1);
    });
});

describe('unconfirmed-payment reminder (prevents accidental second payment)', () => {
    it('remembers a pending/unknown payment and reads it back', () => {
        rememberUnconfirmedPayment('ORD-1');
        expect(readUnconfirmedPayment()).toMatchObject({ orderNumber: 'ORD-1' });
    });

    it('is cleared once the outcome is known for that order', () => {
        rememberUnconfirmedPayment('ORD-1');
        clearUnconfirmedPayment('ORD-1');
        expect(readUnconfirmedPayment()).toBeNull();
    });

    it('is not cleared by a status check for a different order', () => {
        rememberUnconfirmedPayment('ORD-1');
        clearUnconfirmedPayment('ORD-2');
        expect(readUnconfirmedPayment()).toMatchObject({ orderNumber: 'ORD-1' });
    });

    it('expires after 30 minutes', () => {
        const realNow = Date.now;
        try {
            rememberUnconfirmedPayment('ORD-1');
            Date.now = () => realNow() + 31 * 60 * 1000;
            expect(readUnconfirmedPayment()).toBeNull();
        } finally {
            Date.now = realNow;
        }
    });

    it('ignores corrupt stored data and missing order numbers', () => {
        (global as any).localStorage.setItem('pravokha_unconfirmed_payment', '{not json');
        expect(readUnconfirmedPayment()).toBeNull();
        rememberUnconfirmedPayment(undefined);
        expect(readUnconfirmedPayment()).toBeNull();
    });

    it('never throws when storage is unavailable', () => {
        delete (global as any).localStorage;
        expect(() => rememberUnconfirmedPayment('ORD-1')).not.toThrow();
        expect(readUnconfirmedPayment()).toBeNull();
        expect(() => clearUnconfirmedPayment()).not.toThrow();
    });
});
