import { prisma } from '../../infra/database/client';
import { razorpayInstance } from '../../infra/payment/razorpay';
import { TransactionStatus } from '../../shared/types/enums';
import { PaymentStatus, OrderStatus } from '../../shared/domain/types';;
import { Orders } from 'razorpay/dist/types/orders';

/**
 * Error carrying an HTTP status code and a machine-readable code,
 * so controllers and the webhook can respond appropriately.
 */
export class PaymentError extends Error {
    constructor(public statusCode: number, public code: string, message: string) {
        super(message);
        this.name = 'PaymentError';
    }
}

/**
 * Thrown only when the gateway itself rejects or fails a refund request
 * (as opposed to a local persistence error after the gateway accepted it).
 */
export class RefundGatewayError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'RefundGatewayError';
    }
}

export type RefundOutcome = 'processed' | 'pending' | 'failed';

export interface RefundApplyResult {
    status: PaymentStatus | null;
    applied: boolean;
    // The same refund outcome was already recorded for this order
    duplicate?: boolean;
    // Set when the outcome could not be applied safely and needs manual reconciliation
    reconciliation?: string;
}

export interface ClaimedRefundResult {
    outcome: RefundOutcome;
    refundId?: string;
    amount?: number;
    // false when the gateway accepted the refund but the local record could not be written
    recorded: boolean;
    reconciliation?: string;
    error?: string;
}

// Order payment states from which a confirmed gateway payment may move the order to PAID
const PAYABLE_PAYMENT_STATES = [PaymentStatus.UNPAID, PaymentStatus.PROCESSING, PaymentStatus.FAILED];
// Transaction states that have not yet been settled as paid
const UNSETTLED_TRANSACTION_STATES = [TransactionStatus.CREATED, TransactionStatus.PENDING, TransactionStatus.FAILED];

export class RazorpayService {
    /**
     * Creates a Razorpay order for an existing system order
     */
    static async createRazorpayOrder(orderId: string, amount: number, currency: string = 'INR') {

        console.log("createRazorpayOrder called")
        const options = {
    amount: Math.round(amount * 100),
    currency,
    receipt: `rcpt_${orderId.slice(0, 20)}`,
    partial_payment: false,
};

        try {
            const razorpayOrder = await razorpayInstance.orders.create(options);

            // Create a PaymentTransaction record in CREATED state
            await prisma.paymentTransaction.create({
                data: {
                    orderId: orderId,
                    razorpayOrderId: razorpayOrder.id,
                    amount: amount,
                    currency: currency,
                    status: TransactionStatus.CREATED,
                }
            });

            return razorpayOrder;
        } catch (error) {
            console.error('[RazorpayService] Failed to create order:', error);
            throw new Error('Failed to initialize payment with provider');
        }
    }

    /**
     * Returns the primary order plus any multi-seller orders linked in the
     * transaction metadata. These IDs come from our own database record,
     * never from the client.
     */
    static getLinkedOrderIds(transaction: { orderId: string; metadata: string | null }): string[] {
        const orderIds = [transaction.orderId];
        if (transaction.metadata) {
            try {
                const metadata = JSON.parse(transaction.metadata);
                if (Array.isArray(metadata.otherOrderIds)) {
                    for (const id of metadata.otherOrderIds) {
                        if (typeof id === 'string' && id && !orderIds.includes(id)) {
                            orderIds.push(id);
                        }
                    }
                }
            } catch (e) {
                console.error('[RazorpayService] Failed to parse payment metadata:', e);
            }
        }
        return orderIds;
    }

    /**
     * Confirms a gateway payment for a Razorpay order and marks the linked orders PAID.
     * Used by both the client verification callback and the payment.captured webhook.
     *
     * - The orders to update are derived from the stored PaymentTransaction (trusted).
     * - When expectedCustomerId is given, every linked order must belong to that customer.
     * - When requestedOrderId is given, it must be one of the linked orders.
     * - Idempotent: repeating the same payment has no further effect; a different
     *   payment for an already-paid transaction is rejected.
     */
    static async confirmPayment(params: {
        razorpayOrderId: string;
        razorpayPaymentId: string;
        razorpaySignature?: string;
        paymentMethod?: string;
        paymentMethodDetails?: string;
        expectedCustomerId?: string;
        requestedOrderId?: string;
        // Amount (paise) and currency reported by the gateway, when available (webhook payload)
        gatewayAmount?: number;
        gatewayCurrency?: string;
        // Fetch the payment from Razorpay and require it to be captured for this order/amount/currency
        // (used for browser verification, where a valid signature only proves authorisation)
        verifyCapture?: boolean;
    }): Promise<{ success: true; alreadyProcessed: boolean; orderIds: string[] }> {
        const { razorpayOrderId, razorpayPaymentId } = params;

        const transaction = await prisma.paymentTransaction.findUnique({
            where: { razorpayOrderId }
        });
        if (!transaction) {
            throw new PaymentError(404, 'TRANSACTION_NOT_FOUND', 'Payment transaction not found');
        }

        const orderIds = this.getLinkedOrderIds(transaction);

        const orders = await prisma.order.findMany({
            where: { id: { in: orderIds } },
            select: { id: true, customerId: true, paymentStatus: true, status: true }
        });
        if (orders.length !== orderIds.length) {
            throw new PaymentError(409, 'LINKED_ORDERS_MISSING', 'Orders linked to this payment could not be found');
        }

        if (params.expectedCustomerId && orders.some(o => o.customerId !== params.expectedCustomerId)) {
            throw new PaymentError(403, 'NOT_ORDER_OWNER', 'This payment does not belong to your orders');
        }

        if (params.requestedOrderId && !orderIds.includes(params.requestedOrderId)) {
            throw new PaymentError(400, 'ORDER_MISMATCH', 'Order does not match this payment');
        }

        // Already settled: same payment is a harmless repeat, a different payment is a conflict
        if (!UNSETTLED_TRANSACTION_STATES.includes(transaction.status as TransactionStatus)) {
            if (transaction.razorpayPaymentId === razorpayPaymentId) {
                return { success: true, alreadyProcessed: true, orderIds };
            }
            throw new PaymentError(409, 'ALREADY_PAID_DIFFERENT_PAYMENT', 'This order has already been paid with a different payment');
        }

        // When the gateway reports the captured amount, it must match what we charged
        if (params.gatewayAmount !== undefined) {
            const expectedPaise = Math.round(transaction.amount * 100);
            if (params.gatewayAmount !== expectedPaise) {
                throw new PaymentError(409, 'AMOUNT_MISMATCH', `Captured amount ${params.gatewayAmount} does not match expected ${expectedPaise} (paise)`);
            }
        }
        if (params.gatewayCurrency !== undefined && transaction.currency && params.gatewayCurrency !== transaction.currency) {
            throw new PaymentError(409, 'CURRENCY_MISMATCH', `Captured currency ${params.gatewayCurrency} does not match ${transaction.currency}`);
        }

        if (params.verifyCapture) {
            await this.assertPaymentCaptured(razorpayPaymentId, razorpayOrderId, transaction);
        }

        const result = await prisma.$transaction(async (tx) => {
            // Atomic claim: only one caller can move the transaction out of an unsettled state
            const claim = await tx.paymentTransaction.updateMany({
                where: { id: transaction.id, status: { in: UNSETTLED_TRANSACTION_STATES } },
                data: {
                    razorpayPaymentId,
                    ...(params.razorpaySignature ? { razorpaySignature: params.razorpaySignature } : {}),
                    ...(params.paymentMethod ? { paymentMethod: params.paymentMethod } : {}),
                    ...(params.paymentMethodDetails ? { paymentMethodDetails: params.paymentMethodDetails } : {}),
                    status: TransactionStatus.PAID,
                    failureReason: null
                }
            });

            if (claim.count === 0) {
                // Another request (e.g. the webhook) settled it concurrently
                const current = await tx.paymentTransaction.findUnique({ where: { id: transaction.id } });
                if (current?.razorpayPaymentId === razorpayPaymentId) {
                    return { alreadyProcessed: true, confirmedOrderIds: [] as string[] };
                }
                throw new PaymentError(409, 'ALREADY_PAID_DIFFERENT_PAYMENT', 'This order has already been paid with a different payment');
            }

            const now = new Date();
            const confirmedOrderIds: string[] = [];

            const paymentRef = { paidAt: now, paymentIntentId: razorpayPaymentId };

            // Each branch is a conditional update evaluated against the current row,
            // so a concurrent cancellation cannot slip between the read and the write.
            for (const order of orders) {
                // a) Normal case: order awaiting payment -> PAID + CONFIRMED
                const confirmed = await tx.order.updateMany({
                    where: { id: order.id, paymentStatus: { in: PAYABLE_PAYMENT_STATES }, status: OrderStatus.PENDING },
                    data: { ...paymentRef, paymentStatus: PaymentStatus.PAID, status: OrderStatus.CONFIRMED }
                });
                if (confirmed.count > 0) {
                    confirmedOrderIds.push(order.id);
                    await tx.orderStatusHistory.create({
                        data: { orderId: order.id, status: OrderStatus.CONFIRMED, notes: 'Payment verified via Razorpay' }
                    });
                    continue;
                }

                // b) Order was cancelled/refunded before the payment was captured: money was taken
                //    for an order we will not fulfil. Flag for refund reconciliation (no automatic refund).
                const flagged = await tx.order.updateMany({
                    where: {
                        id: order.id,
                        paymentStatus: { in: PAYABLE_PAYMENT_STATES },
                        status: { in: [OrderStatus.CANCELLED, OrderStatus.REFUNDED] }
                    },
                    data: { ...paymentRef, paymentStatus: PaymentStatus.REFUND_FAILED }
                });
                if (flagged.count > 0) {
                    console.warn(`[RazorpayService] Payment ${razorpayPaymentId} captured for cancelled order ${order.id}; flagged for refund reconciliation.`);
                    await tx.orderStatusHistory.create({
                        data: {
                            orderId: order.id,
                            status: OrderStatus.CANCELLED,
                            notes: `Payment ${razorpayPaymentId} captured after cancellation. Refund required — manual reconciliation (no automatic refund issued).`
                        }
                    });
                    continue;
                }

                // c) Any other unpaid state: record the payment but do not advance fulfilment
                const paidOnly = await tx.order.updateMany({
                    where: { id: order.id, paymentStatus: { in: PAYABLE_PAYMENT_STATES } },
                    data: { ...paymentRef, paymentStatus: PaymentStatus.PAID }
                });
                if (paidOnly.count > 0) {
                    console.warn(`[RazorpayService] Payment captured for order ${order.id} in status ${order.status}; review required.`);
                    await tx.orderStatusHistory.create({
                        data: {
                            orderId: order.id,
                            status: order.status,
                            notes: `Payment ${razorpayPaymentId} captured while order was ${order.status}; review required`
                        }
                    });
                }
            }

            return { alreadyProcessed: false, confirmedOrderIds };
        });

        if (!result.alreadyProcessed && result.confirmedOrderIds.length > 0) {
            this.sendPaymentEmails(result.confirmedOrderIds);
        }

        return { success: true, alreadyProcessed: result.alreadyProcessed, orderIds };
    }

    /**
     * Fetches the payment from Razorpay (server-side, never trusting the client) and requires it to
     * belong to the expected Razorpay order, match the stored amount and currency, and be captured.
     * An authorised-but-uncaptured payment is not accepted here; the payment.captured webhook will
     * confirm the order once Razorpay captures it.
     */
    static async assertPaymentCaptured(
        razorpayPaymentId: string,
        razorpayOrderId: string,
        transaction: { amount: number; currency: string | null }
    ) {
        let payment: any;
        try {
            payment = await razorpayInstance.payments.fetch(razorpayPaymentId);
        } catch (error: any) {
            console.error(`[RazorpayService] Could not fetch payment ${razorpayPaymentId}:`, error?.message);
            throw new PaymentError(502, 'GATEWAY_UNAVAILABLE',
                'Could not confirm the payment with Razorpay right now. If you were charged, the order will be confirmed automatically.');
        }

        if (!payment || payment.id !== razorpayPaymentId) {
            throw new PaymentError(502, 'GATEWAY_INVALID_RESPONSE', 'Razorpay returned an unexpected payment record');
        }
        if (payment.order_id !== razorpayOrderId) {
            throw new PaymentError(409, 'GATEWAY_ORDER_MISMATCH', 'Payment does not belong to this order');
        }
        const expectedPaise = Math.round(transaction.amount * 100);
        if (Number(payment.amount) !== expectedPaise) {
            throw new PaymentError(409, 'AMOUNT_MISMATCH', `Payment amount ${payment.amount} does not match expected ${expectedPaise} (paise)`);
        }
        if (transaction.currency && payment.currency !== transaction.currency) {
            throw new PaymentError(409, 'CURRENCY_MISMATCH', `Payment currency ${payment.currency} does not match ${transaction.currency}`);
        }
        if (payment.status === 'authorized') {
            throw new PaymentError(202, 'PAYMENT_NOT_CAPTURED',
                'Payment is authorised but not yet captured. The order will be confirmed automatically once Razorpay captures it.');
        }
        if (payment.status !== 'captured') {
            throw new PaymentError(409, 'PAYMENT_NOT_SUCCESSFUL', `Payment is in status '${payment.status}' and cannot confirm the order`);
        }
    }

    /**
     * Sends order confirmation and payment success emails asynchronously (never blocks payment flow)
     */
    private static sendPaymentEmails(orderIds: string[]) {
        setImmediate(async () => {
            try {
                const orders = await prisma.order.findMany({
                    where: { id: { in: orderIds } },
                    include: {
                        customer: true,
                        items: {
                            include: {
                                product: true
                            }
                        }
                    }
                });

                const { emailService } = await import('../email/service');

                for (const order of orders) {
                    if (!order.customer) continue;
                    try {
                        // Send order confirmation
                        await emailService.sendOrderConfirmation({
                            customerEmail: order.customer.email,
                            customerName: order.customer.name || 'Customer',
                            orderNumber: order.orderNumber,
                            orderAmount: order.totalAmount,
                            orderDate: order.createdAt.toLocaleDateString(),
                            orderItems: order.items.map((item: any) => ({
                                title: item.product.title,
                                quantity: item.quantity,
                                price: item.price
                            }))
                        });

                        // Send payment success email
                        await emailService.sendPaymentSuccess({
                            customerEmail: order.customer.email,
                            customerName: order.customer.name || 'Customer',
                            orderNumber: order.orderNumber,
                            paymentAmount: order.totalAmount,
                            paymentMethod: 'Razorpay',
                            paymentDate: new Date().toLocaleDateString()
                        });
                    } catch (emailError) {
                        console.error(`Failed to send email for order ${order.orderNumber}:`, emailError);
                    }
                }
            } catch (error) {
                console.error('[RazorpayService] Failed to send payment emails:', error);
            }
        });
    }

    /**
     * Handles COD order by creating a PENDING PaymentTransaction
     */
    static async handleCODPayment(orderId: string, amount: number, tx?: any) {
        const client = tx || prisma;
        return await client.paymentTransaction.create({
            data: {
                orderId: orderId,
                amount: amount,
                status: TransactionStatus.PENDING,
                paymentMethod: 'COD',
            }
        });
    }

    /**
     * Records that the cash for a delivered Cash-on-Delivery order has been collected. Delivery and
     * collection are separate events: delivering a COD order never marks it paid; an authorised
     * user confirms collection here (authorisation is checked by the caller).
     *
     * In one transaction: the order moves UNPAID -> PAID (paidAt set), its COD PaymentTransaction
     * moves PENDING -> PAID (created only if the order has none), and a status-history note and an
     * audit entry record who confirmed it. The amount is always the stored order total; nothing
     * from the request is used. Idempotent: an order already PAID is returned unchanged with
     * alreadyCollected: true, and the conditional updates mean two concurrent confirmations
     * cannot both apply.
     */
    static async confirmCodCollection(
        orderId: string,
        actor: { id: string; role: string; email?: string; ipAddress?: string; userAgent?: string }
    ): Promise<{ alreadyCollected: boolean; order: any }> {
        return await prisma.$transaction(async (tx) => {
            const order = await tx.order.findUnique({ where: { id: orderId } });
            if (!order) {
                throw new PaymentError(404, 'ORDER_NOT_FOUND', 'Order not found');
            }
            if (String(order.paymentMethod || '').toUpperCase() !== 'COD') {
                throw new PaymentError(400, 'NOT_COD_ORDER', 'This order was not placed as Cash on Delivery');
            }
            if (order.paymentStatus === PaymentStatus.PAID) {
                return { alreadyCollected: true, order };
            }
            if (order.paymentStatus !== PaymentStatus.UNPAID) {
                throw new PaymentError(409, 'PAYMENT_STATE_INVALID',
                    `Cash cannot be recorded as collected for an order whose payment is ${order.paymentStatus}`);
            }
            if (String(order.status || '').toUpperCase() !== OrderStatus.DELIVERED) {
                throw new PaymentError(409, 'ORDER_NOT_DELIVERED', 'Cash on Delivery can only be recorded as collected after the order is delivered');
            }
            const amount = order.totalAmount;
            if (!(typeof amount === 'number' && amount > 0)) {
                throw new PaymentError(409, 'INVALID_AMOUNT', 'This order has no valid total to collect');
            }

            // The order's COD transaction (created with the order). Anything unexpected is left
            // for manual reconciliation rather than guessed at.
            const codTransactions = await tx.paymentTransaction.findMany({
                where: { orderId, paymentMethod: 'COD' },
                orderBy: { createdAt: 'asc' }
            });
            if (codTransactions.some((t: any) => t.status === TransactionStatus.PAID)) {
                throw new PaymentError(409, 'RECONCILIATION_REQUIRED', 'A COD payment is already recorded for this unpaid order; reconcile it manually');
            }
            const pending = codTransactions.filter((t: any) => t.status === TransactionStatus.PENDING);
            if (pending.length > 1) {
                throw new PaymentError(409, 'RECONCILIATION_REQUIRED', 'This order has more than one pending COD transaction; reconcile it manually');
            }
            if (pending.length === 1 && Math.round(pending[0].amount * 100) !== Math.round(amount * 100)) {
                throw new PaymentError(409, 'AMOUNT_MISMATCH',
                    `The COD transaction amount ₹${pending[0].amount} does not match the order total ₹${amount}; reconcile it manually`);
            }

            // Conditional on the state validated above, so concurrent confirmations cannot both apply
            const paidAt = new Date();
            const claimed = await tx.order.updateMany({
                where: { id: orderId, paymentStatus: PaymentStatus.UNPAID, status: order.status },
                data: { paymentStatus: PaymentStatus.PAID, paidAt }
            });
            if (claimed.count !== 1) {
                const latest = await tx.order.findUnique({ where: { id: orderId } });
                if (latest?.paymentStatus === PaymentStatus.PAID) {
                    return { alreadyCollected: true, order: latest };
                }
                throw new PaymentError(409, 'CONCURRENT_UPDATE', 'Order was updated concurrently; reload and try again');
            }

            if (pending.length === 1) {
                const settled = await tx.paymentTransaction.updateMany({
                    where: { id: pending[0].id, status: TransactionStatus.PENDING },
                    data: { status: TransactionStatus.PAID }
                });
                if (settled.count !== 1) {
                    throw new PaymentError(409, 'CONCURRENT_UPDATE', 'The COD transaction was updated concurrently; reload and try again');
                }
            } else {
                // An order created without its COD transaction: record one now, for the order total
                await tx.paymentTransaction.create({
                    data: { orderId, amount, status: TransactionStatus.PAID, paymentMethod: 'COD' }
                });
            }

            await tx.orderStatusHistory.create({
                data: {
                    orderId,
                    status: order.status,
                    notes: `Cash on Delivery payment of ₹${amount.toFixed(2)} collected (confirmed by ${actor.role})`
                }
            });
            // Recorded in the same transaction: a collection is never saved without its audit entry
            await tx.auditLog.create({
                data: {
                    performedBy: actor.id,
                    performerRole: actor.role,
                    performerEmail: actor.email,
                    action: 'COD_PAYMENT_COLLECTED',
                    entity: 'Order',
                    entityId: orderId,
                    changes: JSON.stringify({ from: PaymentStatus.UNPAID, to: PaymentStatus.PAID, amount }),
                    reason: `COD cash collected for order ${order.orderNumber}`.slice(0, 191),
                    ipAddress: actor.ipAddress,
                    userAgent: actor.userAgent?.slice(0, 191)
                }
            });

            return { alreadyCollected: false, order: await tx.order.findUnique({ where: { id: orderId } }) };
        }, { isolationLevel: 'ReadCommitted' });
    }

    /**
     * Normalises a Razorpay refund status into our outcome
     */
    static toRefundOutcome(status: unknown): RefundOutcome {
        if (status === 'processed') return 'processed';
        if (status === 'failed') return 'failed';
        return 'pending';
    }

    /**
     * Initiates a refund via Razorpay. Records the gateway-reported refund status
     * (pending/processed/failed) — it does not assume the refund has been processed.
     * When meta.orderId is supplied it is stored in the refund notes so webhooks
     * can be mapped back to the seller order.
     */
    static async initiateRefund(paymentId: string, amount?: number, notes?: string, meta?: { orderId?: string; returnId?: string }) {
        // Razorpay expects amount in paise (integers)
        const refundOptions: any = {
            notes: {
                reason: notes || 'Admin initiated refund',
                ...(meta?.orderId ? { orderId: meta.orderId } : {}),
                ...(meta?.returnId ? { returnId: meta.returnId } : {})
            }
        };

        if (amount) {
            refundOptions.amount = Math.round(amount * 100);
        }

        // 1. Gateway call — only a failure HERE means the refund request failed
        let refund: any;
        try {
            refund = await razorpayInstance.payments.refund(paymentId, refundOptions);
        } catch (error: any) {
            console.error('[RazorpayService] Refund failed:', error.message);
            throw new RefundGatewayError(`Razorpay refund failed: ${error.message || 'Unknown error'}`);
        }

        // 2. Persistence — the gateway has accepted the refund, so a database error must
        //    not be reported as a refund failure (that could prompt a duplicate refund).
        //    The refund.processed/refund.failed webhook will reconcile the record.
        try {
            await prisma.paymentTransaction.updateMany({
                where: { razorpayPaymentId: paymentId },
                data: {
                    refundId: refund.id,
                    refundStatus: this.toRefundOutcome(refund.status).toUpperCase(),
                    refundAmount: amount || undefined
                }
            });
        } catch (dbError: any) {
            console.error(`[RazorpayService] Refund ${refund?.id} accepted by gateway but could not be recorded:`, dbError?.message);
        }

        return refund;
    }

    /**
     * Applies a refund outcome to an order that is awaiting refund confirmation.
     * Only orders in REFUND_PENDING / REFUND_FAILED are changed, so repeated
     * notifications cannot double-count a refund. A processed amount that is not
     * positive or exceeds the remaining refundable balance is NOT applied; it is
     * flagged for manual reconciliation instead.
     */
    static async applyRefundOutcome(orderId: string, outcome: RefundOutcome, details: {
        refundId?: string;
        amount?: number;
        reason?: string;
    } = {}): Promise<RefundApplyResult> {
        const order = await prisma.order.findUnique({ where: { id: orderId } });
        if (!order) return { status: null, applied: false };

        const current = order.paymentStatus as PaymentStatus;

        // A refund already recorded for this order (by refund id) is a duplicate notification
        if (details.refundId && outcome !== 'pending' && await this.hasRefundMarker(orderId, details.refundId, outcome)) {
            return { status: current, applied: false, duplicate: true };
        }

        const awaitingStates = [PaymentStatus.REFUND_PENDING, PaymentStatus.REFUND_FAILED];
        if (!awaitingStates.includes(current)) {
            return { status: current, applied: false };
        }

        const ref = details.refundId ? ` (${details.refundId})` : '';

        if (outcome === 'processed') {
            const previouslyRefunded = order.refundedAmount || 0;
            const outstanding = this.remainingRefundable(order);
            const amount = details.amount ?? outstanding;

            if (!(amount > 0) || amount > outstanding + 0.01) {
                const reconciliation = `Refund${ref} amount ₹${amount} does not fit the remaining refundable balance ₹${outstanding}; manual reconciliation required`;
                await prisma.orderStatusHistory.create({
                    data: { orderId, status: order.status, notes: reconciliation }
                });
                return { status: current, applied: false, reconciliation };
            }

            const newStatus = amount >= outstanding - 0.01 ? PaymentStatus.REFUNDED : PaymentStatus.PARTIALLY_REFUNDED;

            // Status change and its refund marker are written together, so a concurrent
            // notification that loses the conditional update can tell a duplicate from a conflict
            const applied = await prisma.$transaction(async (tx) => {
                const updated = await tx.order.updateMany({
                    where: { id: orderId, paymentStatus: current, refundedAmount: order.refundedAmount },
                    data: {
                        paymentStatus: newStatus,
                        refundedAmount: Math.round((previouslyRefunded + amount) * 100) / 100,
                        refundedAt: new Date(),
                        ...(details.reason ? { refundReason: details.reason } : {})
                    }
                });
                if (updated.count === 0) return false;
                await tx.orderStatusHistory.create({
                    data: { orderId, status: order.status, notes: `Refund processed${ref}: ₹${amount}` }
                });
                return true;
            });

            if (applied) return { status: newStatus, applied: true };

            // Lost a race: same refund already applied (duplicate) or a different concurrent change (conflict)
            if (details.refundId && await this.hasRefundMarker(orderId, details.refundId, 'processed')) {
                return { status: current, applied: false, duplicate: true };
            }
            const latest = await prisma.order.findUnique({ where: { id: orderId } });
            return {
                status: (latest?.paymentStatus as PaymentStatus) ?? current,
                applied: false,
                reconciliation: `Refund${ref} of ₹${amount} could not be applied: the order's refund state changed concurrently (now ${latest?.paymentStatus}); manual reconciliation required`
            };
        }

        if (outcome === 'failed') {
            const updated = await prisma.order.updateMany({
                where: { id: orderId, paymentStatus: PaymentStatus.REFUND_PENDING },
                data: { paymentStatus: PaymentStatus.REFUND_FAILED }
            });
            if (updated.count > 0) {
                await prisma.orderStatusHistory.create({
                    data: {
                        orderId,
                        status: order.status,
                        notes: `Refund failed${ref}: ${details.reason || 'gateway reported failure'}. Manual follow-up required.`
                    }
                });
                return { status: PaymentStatus.REFUND_FAILED, applied: true };
            }
            return { status: current, applied: false };
        }

        // pending: gateway accepted the refund but has not processed it yet
        await prisma.orderStatusHistory.create({
            data: { orderId, status: order.status, notes: `Refund initiated${ref}; awaiting gateway confirmation` }
        });
        return { status: current, applied: false };
    }

    /**
     * Whether a refund outcome for this refund id has already been recorded on the order.
     * The order history entries written by applyRefundOutcome ("Refund processed (<id>)",
     * "Refund failed (<id>)") act as the per-refund idempotency record (no refund ledger exists).
     */
    static async hasRefundMarker(orderId: string, refundId: string, outcome: 'processed' | 'failed'): Promise<boolean> {
        const marker = await prisma.orderStatusHistory.findFirst({
            where: { orderId, notes: { contains: `Refund ${outcome} (${refundId})` } },
            select: { id: true }
        });
        return !!marker;
    }

    /**
     * Runs the gateway part of a refund whose order has ALREADY been claimed into
     * REFUND_PENDING by the caller (inside its own DB transaction). Never called inside
     * a DB transaction. The order only becomes REFUNDED/PARTIALLY_REFUNDED when the
     * gateway reports the refund as processed; a pending refund stays REFUND_PENDING;
     * a failed or uncertain gateway result becomes REFUND_FAILED for manual reconciliation.
     * A local write failure after the gateway accepted the refund leaves the order
     * REFUND_PENDING for the refund webhook to reconcile.
     */
    static async executeClaimedRefund(params: {
        orderId: string;
        paymentIntentId: string;
        amount: number;
        reason: string;
        returnId?: string;
    }): Promise<ClaimedRefundResult> {
        const record = async (outcome: RefundOutcome, details: { refundId?: string; amount?: number; reason?: string }) => {
            try {
                return await this.applyRefundOutcome(params.orderId, outcome, details);
            } catch (persistError: any) {
                console.error(`[RazorpayService] Could not record refund outcome '${outcome}' for order ${params.orderId}:`, persistError?.message);
                return null;
            }
        };

        let refund: any;
        try {
            refund = await this.initiateRefund(params.paymentIntentId, params.amount, params.reason, {
                orderId: params.orderId,
                returnId: params.returnId
            });
        } catch (error: any) {
            const message = error?.message || 'Refund request failed';
            // A timeout or network error may still have created the refund at the gateway
            await record('failed', {
                reason: `${message}. Gateway result uncertain — check the Razorpay Dashboard for this payment before any retry`
            });
            return { outcome: 'failed', recorded: true, error: message };
        }

        const outcome = this.toRefundOutcome(refund?.status);
        const amount = typeof refund?.amount === 'number' ? refund.amount / 100 : params.amount;
        const applied = await record(outcome, { refundId: refund?.id, amount, reason: params.reason });

        return {
            outcome,
            refundId: refund?.id,
            amount,
            recorded: applied !== null,
            reconciliation: applied?.reconciliation
        };
    }

    /**
     * Maps a refund result to an HTTP response that never reports an unconfirmed refund as done:
     * processed -> 200, pending (or accepted but not recorded) -> 202, failed/uncertain -> 502.
     */
    static refundHttpResponse(refund: ClaimedRefundResult, data: unknown): { httpStatus: number; body: Record<string, unknown> } {
        if (refund.outcome === 'processed' && !refund.reconciliation) {
            return {
                httpStatus: refund.recorded ? 200 : 202,
                body: {
                    success: true,
                    refundStatus: refund.recorded ? 'PROCESSED' : 'PROCESSED_NOT_RECORDED',
                    confirmed: refund.recorded,
                    refundId: refund.refundId,
                    message: refund.recorded
                        ? 'Refund processed by Razorpay.'
                        : 'Razorpay processed the refund but it could not be recorded yet; it will be reconciled from the refund webhook.',
                    data
                }
            };
        }
        if (refund.outcome === 'pending' || (refund.outcome === 'processed' && refund.reconciliation)) {
            return {
                httpStatus: 202,
                body: {
                    success: true,
                    refundStatus: 'PENDING',
                    confirmed: false,
                    refundId: refund.refundId,
                    message: refund.reconciliation
                        ? `Refund needs manual reconciliation: ${refund.reconciliation}`
                        : 'Refund initiated with Razorpay and awaiting confirmation. It is NOT yet refunded.',
                    data
                }
            };
        }
        return {
            httpStatus: 502,
            body: {
                success: false,
                refundStatus: 'FAILED',
                confirmed: false,
                refundId: refund.refundId,
                message: `Refund failed or its result is uncertain (${refund.error || 'gateway reported failure'}). ` +
                    'Check the Razorpay Dashboard before any retry.',
                data
            }
        };
    }

    /**
     * Amount still refundable on an order (order total minus amounts already refunded)
     */
    static remainingRefundable(order: { totalAmount: number; refundedAmount: number | null }): number {
        return Math.max(0, Math.round((order.totalAmount - (order.refundedAmount || 0)) * 100) / 100);
    }
}
