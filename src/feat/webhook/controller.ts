import { Request, Response } from 'express';
import crypto from 'crypto';
import { prisma } from '../../infra/database/client';
import { PaymentStatus } from '../../shared/types/enums';
import { TransactionStatus } from '../../shared/domain/types';;
import { verifyWebhookSignature } from '../../infra/payment/razorpay';
import { RazorpayService, PaymentError } from '../payment/razorpay.service';
import { ReturnService } from '../return/service';

/**
 * Outcome of handling a webhook event that should NOT be retried by Razorpay
 * (malformed payload, payment not ours, or a case needing manual reconciliation).
 * The event is marked processed and the message is kept in WebhookEvent.errorMessage.
 */
class NonRetryableWebhookIssue extends Error {}

// Processing lease stored in existing WebhookEvent columns (no schema change):
// errorMessage = `IN_PROGRESS:<token>` while a handler owns the event (the token is unique per
// claim, so only the current owner can complete or release it); updatedAt = lease start.
const IN_PROGRESS = 'IN_PROGRESS';
const LEASE_MS = 5 * 60 * 1000;
const newLeaseToken = () => `${IN_PROGRESS}:${crypto.randomUUID()}`;

const isObject = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

export class WebhookController {
    static async handleRazorpayWebhook(req: Request, res: Response) {
        const signature = req.headers['x-razorpay-signature'] as string;
        const rawBody = Buffer.isBuffer(req.body) ? req.body.toString() : String(req.body ?? '');

        if (!signature) {
            return res.status(400).json({ success: false, message: 'Missing signature' });
        }

        // 1. Verify Signature
        const isValid = verifyWebhookSignature(rawBody, signature);
        if (!isValid) {
            console.error('[Webhook] Invalid Razorpay signature');
            return res.status(400).json({ success: false, message: 'Invalid signature' });
        }

        // 2. Parse and validate the envelope. A signed but malformed payload is recorded
        //    and acknowledged (retrying an identical malformed body can never succeed).
        let event: any = null;
        try {
            event = JSON.parse(rawBody);
        } catch {
            event = null;
        }
        const envelopeValid = isObject(event) && isNonEmptyString(event.event) && isObject(event.payload);
        const eventType = envelopeValid ? event.event : 'malformed';

        // 3. Unique event key: Razorpay's event id header (same across retries of one event).
        //    Fallback: event type + hash of the signed body (retries resend the identical body).
        const headerEventId = req.headers['x-razorpay-event-id'];
        const providerEventId = typeof headerEventId === 'string' && headerEventId.trim()
            ? headerEventId.trim()
            : `fallback:${eventType}:${crypto.createHash('sha256').update(rawBody).digest('hex')}`;

        if (!envelopeValid) {
            console.warn(`[Webhook] Malformed signed payload ${providerEventId}; acknowledged without processing`);
            try {
                await prisma.webhookEvent.create({
                    data: {
                        provider: 'RAZORPAY',
                        providerEventId,
                        eventType,
                        payload: rawBody,
                        processed: true,
                        processedAt: new Date(),
                        errorMessage: 'MALFORMED_PAYLOAD'
                    }
                });
            } catch (error: any) {
                if (error?.code !== 'P2002') console.error('[Webhook] Failed to record malformed event:', error);
            }
            return res.json({ success: true, ignored: 'malformed' });
        }

        console.log(`[Webhook] Razorpay event received: ${event.event}`);

        // 4. Claim the event (record it, or take over a failed/expired attempt)
        const claim = await WebhookController.claimEvent(providerEventId, event.event, rawBody);
        if (claim.kind === 'error') {
            return res.status(500).json({ success: false, message: 'Internal server error' });
        }
        if (claim.kind === 'duplicate') {
            console.log(`[Webhook] Duplicate event ${providerEventId} already processed; ignoring`);
            return res.json({ success: true, duplicate: true });
        }
        if (claim.kind === 'busy') {
            // Another delivery of this event is being processed right now; ask Razorpay to retry later
            console.log(`[Webhook] Event ${providerEventId} is already being processed; deferring duplicate`);
            res.set('Retry-After', '60');
            return res.status(409).json({ success: false, message: 'Event is being processed' });
        }

        // 5. Process, then record the real outcome
        try {
            let note: string | null = null;
            try {
                await WebhookController.dispatch(event);
            } catch (error) {
                if (error instanceof NonRetryableWebhookIssue) {
                    note = error.message.slice(0, 1000);
                    console.warn(`[Webhook] ${event.event}: ${note}`);
                } else {
                    throw error;
                }
            }

            // Record the result only while we still own the lease; if it expired and another
            // delivery took over, that owner records the outcome (handlers are idempotent)
            const completed = await prisma.webhookEvent.updateMany({
                where: { id: claim.id, processed: false, errorMessage: claim.token },
                data: { processed: true, processedAt: new Date(), errorMessage: note }
            });
            if (completed.count === 0) {
                console.warn(`[Webhook] Lease for ${providerEventId} was taken over; not overwriting the newer owner's result`);
            }
            return res.json({ success: true });
        } catch (error: any) {
            console.error('[Webhook] Error processing event:', error);
            // Recording the error releases OUR lease only (conditional on our token)
            await prisma.webhookEvent.updateMany({
                where: { id: claim.id, processed: false, errorMessage: claim.token },
                data: {
                    errorMessage: String(error?.message || error).slice(0, 1000),
                    retryCount: { increment: 1 }
                }
            }).catch((e: any) => console.error('[Webhook] Failed to record processing error:', e));
            // Non-2xx so Razorpay retries the delivery
            return res.status(500).json({ success: false, message: 'Internal server error' });
        }
    }

    /**
     * Records a new event (the creator owns processing) or, for an existing event,
     * decides whether it is already processed, actively being processed (lease held),
     * or can be taken over. Take-over uses an optimistic update on updatedAt, so only
     * one concurrent delivery can win.
     */
    private static async claimEvent(providerEventId: string, eventType: string, rawBody: string): Promise<
        { kind: 'owned'; id: string; token: string } | { kind: 'duplicate' } | { kind: 'busy' } | { kind: 'error' }
    > {
        const token = newLeaseToken();
        try {
            const created = await prisma.webhookEvent.create({
                data: {
                    provider: 'RAZORPAY',
                    providerEventId,
                    eventType,
                    payload: rawBody,
                    errorMessage: token
                },
                select: { id: true }
            });
            return { kind: 'owned', id: created.id, token };
        } catch (error: any) {
            if (error?.code !== 'P2002') {
                console.error('[Webhook] Failed to record event:', error);
                return { kind: 'error' };
            }
        }

        const existing = await prisma.webhookEvent.findUnique({
            where: { providerEventId },
            select: { id: true, processed: true, errorMessage: true, updatedAt: true }
        });
        if (!existing) return { kind: 'error' };
        if (existing.processed) return { kind: 'duplicate' };

        const leaseActive = typeof existing.errorMessage === 'string' &&
            existing.errorMessage.startsWith(IN_PROGRESS) &&
            Date.now() - new Date(existing.updatedAt).getTime() < LEASE_MS;
        if (leaseActive) return { kind: 'busy' };

        // Previous attempt failed, or its lease expired: take it over atomically, conditional on
        // the exact lease state we just read (token/error text and lease start)
        const takeover = await prisma.webhookEvent.updateMany({
            where: { id: existing.id, processed: false, updatedAt: existing.updatedAt, errorMessage: existing.errorMessage },
            data: { errorMessage: token }
        });
        return takeover.count === 1 ? { kind: 'owned', id: existing.id, token } : { kind: 'busy' };
    }

    private static async dispatch(event: any) {
        switch (event.event) {
            case 'payment.captured':
                await WebhookController.handlePaymentCaptured(WebhookController.entity(event, 'payment'));
                break;
            case 'payment.failed':
                await WebhookController.handlePaymentFailed(WebhookController.entity(event, 'payment'));
                break;
            case 'refund.processed':
                await WebhookController.handleRefundEvent(WebhookController.entity(event, 'refund'), 'processed');
                break;
            case 'refund.failed':
                await WebhookController.handleRefundEvent(WebhookController.entity(event, 'refund'), 'failed');
                break;
            default:
                console.log(`[Webhook] Unhandled event: ${event.event}`);
        }
    }

    private static entity(event: any, kind: 'payment' | 'refund'): Record<string, any> {
        const entity = event.payload?.[kind]?.entity;
        if (!isObject(entity)) {
            throw new NonRetryableWebhookIssue(`MALFORMED_PAYLOAD: ${event.event} is missing payload.${kind}.entity`);
        }
        return entity;
    }

    private static async handlePaymentCaptured(payment: Record<string, any>) {
        if (!isNonEmptyString(payment.id) || !isNonEmptyString(payment.order_id) || typeof payment.amount !== 'number') {
            throw new NonRetryableWebhookIssue('MALFORMED_PAYLOAD: payment.captured requires payment id, order_id and amount');
        }

        try {
            await RazorpayService.confirmPayment({
                razorpayOrderId: payment.order_id,
                razorpayPaymentId: payment.id,
                paymentMethod: isNonEmptyString(payment.method) ? payment.method : undefined,
                paymentMethodDetails: payment.acquirer_data ? JSON.stringify(payment.acquirer_data) : undefined,
                gatewayAmount: payment.amount,
                gatewayCurrency: isNonEmptyString(payment.currency) ? payment.currency : undefined
            });
        } catch (error) {
            if (error instanceof PaymentError) {
                switch (error.code) {
                    case 'TRANSACTION_NOT_FOUND':
                        throw new NonRetryableWebhookIssue(`No transaction for Razorpay order ${payment.order_id}`);
                    case 'ALREADY_PAID_DIFFERENT_PAYMENT':
                        throw new NonRetryableWebhookIssue(
                            `DUPLICATE_PAYMENT: payment ${payment.id} captured for already-paid Razorpay order ${payment.order_id}; manual refund review required`
                        );
                    case 'LINKED_ORDERS_MISSING':
                        throw new NonRetryableWebhookIssue(`Linked orders missing for Razorpay order ${payment.order_id}; manual review required`);
                    case 'AMOUNT_MISMATCH':
                    case 'CURRENCY_MISMATCH':
                        throw new NonRetryableWebhookIssue(`RECONCILIATION: ${error.message} for payment ${payment.id}; order not marked paid`);
                }
            }
            throw error;
        }
    }

    private static async handlePaymentFailed(payment: Record<string, any>) {
        if (!isNonEmptyString(payment.order_id)) {
            throw new NonRetryableWebhookIssue('MALFORMED_PAYLOAD: payment.failed requires order_id');
        }

        // Never downgrade a transaction that has already been paid
        await prisma.paymentTransaction.updateMany({
            where: {
                razorpayOrderId: payment.order_id,
                status: { in: [TransactionStatus.CREATED, TransactionStatus.PENDING, TransactionStatus.FAILED] }
            },
            data: {
                status: TransactionStatus.FAILED,
                errorCode: typeof payment.error_code === 'string' ? payment.error_code : undefined,
                errorDescription: typeof payment.error_description === 'string' ? payment.error_description : undefined
            }
        });
    }

    private static async handleRefundEvent(refund: Record<string, any>, outcome: 'processed' | 'failed') {
        if (!isNonEmptyString(refund.id) || !isNonEmptyString(refund.payment_id) || typeof refund.amount !== 'number' || refund.amount <= 0) {
            throw new NonRetryableWebhookIssue(`MALFORMED_PAYLOAD: refund.${outcome} requires refund id, payment_id and a positive amount`);
        }

        const razorpayPaymentId = refund.payment_id;
        const amount = refund.amount / 100;

        // Gateway status on the transaction record (no-op if the payment is unknown).
        // NOTE: for multi-seller payments these transaction-level fields reflect only the latest refund;
        // per-order refund state on Order is the source of truth.
        await prisma.paymentTransaction.updateMany({
            where: { razorpayPaymentId },
            data: {
                refundId: refund.id,
                refundStatus: outcome.toUpperCase(),
                ...(outcome === 'processed' ? { refundAmount: amount } : {})
            }
        });

        const awaitingStates = [PaymentStatus.REFUND_PENDING, PaymentStatus.REFUND_FAILED];
        const returnId = isNonEmptyString(refund.notes?.returnId) ? refund.notes.returnId : undefined;

        // Completes a return refund (idempotent) once the order refund is confirmed
        const settleReturn = async (orderId: string) => {
            if (!returnId) return;
            if (outcome === 'processed') {
                await ReturnService.finalizeReturnRefund(returnId, orderId);
            } else {
                await ReturnService.markReturnRefundFailed(returnId);
            }
        };

        // 1. Our own notes.orderId, accepted only if that order was paid by this exact payment
        let order: { id: string; paymentStatus: string; totalAmount: number; refundedAmount: number | null } | null = null;
        const notedOrderId = refund.notes?.orderId;
        if (isNonEmptyString(notedOrderId)) {
            const noted = await prisma.order.findUnique({ where: { id: notedOrderId } });
            if (noted && noted.paymentIntentId === razorpayPaymentId) {
                order = noted;
            }
        }

        // 2. No trusted note: never guess between orders that share this payment
        if (!order) {
            const linked = await prisma.order.findMany({ where: { paymentIntentId: razorpayPaymentId } });

            // Already recorded on one of them (duplicate notification of the same refund)?
            for (const candidate of linked) {
                if (await RazorpayService.hasRefundMarker(candidate.id, refund.id, outcome)) {
                    await settleReturn(candidate.id);
                    return;
                }
            }

            const awaiting = linked.filter(c => awaitingStates.includes(c.paymentStatus as PaymentStatus));
            const amountMatches = awaiting.filter(c => Math.abs(RazorpayService.remainingRefundable(c) - amount) <= 0.01);

            if (amountMatches.length === 1 && awaiting.length === 1) {
                order = amountMatches[0];
            } else {
                throw new NonRetryableWebhookIssue(
                    `RECONCILIATION: refund ${refund.id} ${outcome} (₹${amount}) for payment ${razorpayPaymentId} cannot be matched safely ` +
                    `(${linked.length} order(s) share this payment, ${awaiting.length} awaiting refund, ${amountMatches.length} with a matching balance)`
                );
            }
        }

        // 3. Same refund already recorded on this order: duplicate, never double-counted
        if (await RazorpayService.hasRefundMarker(order.id, refund.id, outcome)) {
            await settleReturn(order.id);
            return;
        }

        // 4. A refund for an order that was not awaiting one (e.g. created outside this system's
        //    refund flows, or a second refund): record it for reconciliation, never ignore it silently
        if (!awaitingStates.includes(order.paymentStatus as PaymentStatus)) {
            throw new NonRetryableWebhookIssue(
                `RECONCILIATION: refund ${refund.id} ${outcome} (₹${amount}) for order ${order.id} which is ${order.paymentStatus} ` +
                `and was not awaiting a refund; verify in the Razorpay Dashboard and adjust manually`
            );
        }

        const result = await RazorpayService.applyRefundOutcome(order.id, outcome, {
            refundId: refund.id,
            amount,
            reason: outcome === 'failed'
                ? (isNonEmptyString(refund.error_description) ? refund.error_description : 'gateway reported failure')
                : undefined
        });
        if (result.reconciliation) {
            throw new NonRetryableWebhookIssue(`RECONCILIATION: ${result.reconciliation}`);
        }
        if (result.applied || result.duplicate) {
            await settleReturn(order.id);
        }
    }
}
