import { prisma } from '../../infra/database/client';
import { ReturnStatus, Role, PaymentStatus, OrderStatus } from '../../shared/domain/types';
import { emailService } from '../email/service';
import { RazorpayService, PaymentError, ClaimedRefundResult } from '../payment/razorpay.service';
import {
    ReturnError, validateReturnInput, assertWithinReturnWindow, encodeReason, decodeReason, parseEvidence
} from './policy';

/** Order fields an admin needs to review a return; never the full order row (it holds the delivery OTP) */
const RETURN_ORDER_SELECT = {
    id: true, orderNumber: true, status: true, paymentStatus: true, paymentMethod: true,
    totalAmount: true, refundedAmount: true, deliveredAt: true, createdAt: true, vendorId: true,
    items: { select: { id: true, quantity: true, priceAtPurchase: true, size: true, color: true, product: { select: { title: true } } } }
} as const;

/** Customer fields shown with a return; never the password hash or reset token */
const RETURN_CUSTOMER_SELECT = { id: true, name: true, email: true, phoneNumber: true } as const;

const RETURN_INCLUDE = {
    order: { select: RETURN_ORDER_SELECT },
    customer: { select: RETURN_CUSTOMER_SELECT }
};

/** Sellers see the customer's name only (no email/phone) */
const SELLER_RETURN_INCLUDE = {
    order: { select: RETURN_ORDER_SELECT },
    customer: { select: { name: true } }
};

/** Return statuses a seller works with: from admin approval onwards (never REQUESTED/REJECTED) */
export const SELLER_VISIBLE_RETURN_STATUSES = [
    ReturnStatus.APPROVED, ReturnStatus.RECEIVED, ReturnStatus.REFUND_PENDING,
    ReturnStatus.REFUND_FAILED, ReturnStatus.REFUNDED
];

/** Audit action recording who confirmed receipt and when (no dedicated columns exist) */
export const RETURN_RECEIVED_ACTION = 'RETURN_RECEIVED_BY_SELLER';
const RECEIPT_STAGE_STATUSES: string[] = [
    ReturnStatus.RECEIVED, ReturnStatus.REFUND_PENDING, ReturnStatus.REFUND_FAILED, ReturnStatus.REFUNDED
];

/** Adds the decoded reason, description and evidence list for display */
function toReturnView<T extends { reason: string; images: string | null }>(r: T) {
    return { ...r, ...decodeReason(r.reason), images: parseEvidence(r.images) };
}

export class ReturnService {
    /**
     * Create a return request for the customer's own DELIVERED order, within 24 hours of delivery.
     * The refund amount is calculated here from the order's payment records; it is never taken
     * from the client. Creating a request does not refund anything.
     */
    async createReturnRequest(data: {
        orderId: unknown;
        customerId: string;
        reasonCode: unknown;
        description: unknown;
        images?: unknown;
    }) {
        if (typeof data.orderId !== 'string' || !data.orderId) {
            throw new ReturnError(400, 'ORDER_REQUIRED', 'Order is required');
        }
        const orderId = data.orderId;
        const input = validateReturnInput(data);

        const created = await prisma.$transaction(async (tx) => {
            // Lock the order row so two simultaneous requests cannot both pass the duplicate check
            await tx.$queryRaw`SELECT id FROM orders WHERE id = ${orderId} FOR UPDATE`;

            // Only the customer's own order; another customer's order looks like "not found"
            const order = await tx.order.findFirst({ where: { id: orderId, customerId: data.customerId } });
            if (!order) {
                throw new ReturnError(404, 'ORDER_NOT_FOUND', 'Order not found');
            }
            if (String(order.status).toUpperCase() !== OrderStatus.DELIVERED) {
                throw new ReturnError(422, 'ORDER_NOT_DELIVERED', 'Only delivered orders can be returned');
            }
            assertWithinReturnWindow(order.deliveredAt);

            const active = await tx.returnRequest.findFirst({
                where: { orderId, status: { not: ReturnStatus.REJECTED } },
                select: { id: true, status: true }
            });
            if (active) {
                throw new ReturnError(409, 'RETURN_ALREADY_REQUESTED', `A return request for this order already exists (${active.status})`);
            }

            // Whole-order return: whatever was paid online and not yet refunded. Unpaid orders
            // (for example COD before collection) have nothing to refund through the gateway.
            const paidOnline = order.paymentStatus === PaymentStatus.PAID || order.paymentStatus === PaymentStatus.PARTIALLY_REFUNDED;
            const refundAmount = paidOnline ? RazorpayService.remainingRefundable(order) : 0;

            return await tx.returnRequest.create({
                data: {
                    orderId,
                    customerId: data.customerId,
                    reason: encodeReason(input.reasonCode, input.description),
                    images: input.images.length ? JSON.stringify(input.images) : null,
                    refundAmount,
                    status: ReturnStatus.REQUESTED
                },
                include: RETURN_INCLUDE
            });
        }, { isolationLevel: 'ReadCommitted' });

        // Notification after the request is saved; it never affects the result
        try {
            const customer = await prisma.user.findUnique({ where: { id: data.customerId }, select: { email: true, name: true } });
            if (customer?.email) {
                await emailService.sendEmail({
                    to: customer.email,
                    subject: 'Return Request Received',
                    template: 'returnReceived',
                    variables: {
                        customerName: customer.name || 'Customer',
                        orderNumber: created.order.orderNumber,
                        requestId: created.id
                    }
                });
            }
        } catch (error: any) {
            console.error(`[ReturnService] Return ${created.id} saved; notification failed: ${error?.message}`);
        }

        return toReturnView(created);
    }

    /** Explains why a REQUESTED-only transition did not apply */
    private async assertTransitionApplied(count: number, returnId: string, action: string) {
        if (count === 1) return;
        const existing = await prisma.returnRequest.findUnique({ where: { id: returnId }, select: { status: true } });
        if (!existing) throw new ReturnError(404, 'RETURN_NOT_FOUND', 'Return request not found');
        throw new ReturnError(409, 'INVALID_RETURN_TRANSITION', `Cannot ${action} a return request that is ${existing.status}`);
    }

    /**
     * Approve a REQUESTED return. Approval does not issue a refund; a Super Admin issues the
     * refund separately (processRefund).
     */
    async approveReturn(returnId: string, approvedBy: string, actor?: { role: Role; email?: string }) {
        const updated = await prisma.returnRequest.updateMany({
            where: { id: returnId, status: ReturnStatus.REQUESTED },
            data: { status: ReturnStatus.APPROVED, approvedBy, approvedAt: new Date() }
        });
        await this.assertTransitionApplied(updated.count, returnId, 'approve');

        const returnRequest = await prisma.returnRequest.findUnique({ where: { id: returnId }, include: RETURN_INCLUDE });
        await this.recordDecision(returnId, approvedBy, actor, 'RETURN_APPROVED');

        if (returnRequest?.customer?.email) {
            await emailService.sendEmail({
                to: returnRequest.customer.email,
                subject: 'Return Request Approved',
                template: 'returnApproved',
                variables: {
                    customerName: returnRequest.customer.name || 'Customer',
                    orderNumber: returnRequest.order.orderNumber,
                    refundAmount: returnRequest.refundAmount
                }
            });
        }

        return returnRequest && toReturnView(returnRequest);
    }

    /** Reject a REQUESTED return with a reason shown to the customer */
    async rejectReturn(returnId: string, rejectedReason: unknown, decidedBy?: string, actor?: { role: Role; email?: string }) {
        const reason = typeof rejectedReason === 'string' ? rejectedReason.replace(/\s+/g, ' ').trim() : '';
        if (reason.length < 5 || reason.length > 191) {
            throw new ReturnError(400, 'REJECTION_REASON_REQUIRED', 'A rejection reason of 5 to 191 characters is required');
        }

        const updated = await prisma.returnRequest.updateMany({
            where: { id: returnId, status: ReturnStatus.REQUESTED },
            data: { status: ReturnStatus.REJECTED, rejectedReason: reason }
        });
        await this.assertTransitionApplied(updated.count, returnId, 'reject');

        const returnRequest = await prisma.returnRequest.findUnique({ where: { id: returnId }, include: RETURN_INCLUDE });
        if (decidedBy) await this.recordDecision(returnId, decidedBy, actor, 'RETURN_REJECTED', reason);

        if (returnRequest?.customer?.email) {
            await emailService.sendEmail({
                to: returnRequest.customer.email,
                subject: 'Return Request Update',
                template: 'returnRejected',
                variables: {
                    customerName: returnRequest.customer.name || 'Customer',
                    orderNumber: returnRequest.order.orderNumber,
                    reason
                }
            });
        }

        return returnRequest && toReturnView(returnRequest);
    }

    /** Audit trail for return decisions (who decided, when); failures are logged, not thrown */
    private async recordDecision(returnId: string, userId: string, actor: { role: Role; email?: string } | undefined, action: string, reason?: string) {
        try {
            const { AuditService } = await import('../../shared/service/audit.service');
            await AuditService.logAction({
                performedBy: userId,
                performerRole: actor?.role || Role.ADMIN,
                performerEmail: actor?.email,
                action,
                entity: 'ReturnRequest',
                entityId: returnId,
                reason
            });
        } catch (error: any) {
            console.error(`[ReturnService] Could not record ${action} for return ${returnId}: ${error?.message}`);
        }
    }

    /**
     * The owning seller confirms the returned product arrived (APPROVED -> RECEIVED).
     * The seller must have an approved (ACTIVE) vendor and an active account. The status change
     * and its audit record (who, when) are written in one transaction: if the audit record
     * cannot be written, the status does not change.
     */
    async confirmReceipt(returnId: string, sellerUserId: string, actor?: { email?: string }) {
        const seller = await prisma.user.findUnique({
            where: { id: sellerUserId },
            select: { status: true, vendor: { select: { id: true, status: true } } }
        });
        if (!seller?.vendor) {
            throw new ReturnError(403, 'SELLER_NOT_APPROVED', 'Only an approved seller can confirm a returned product');
        }
        if (String(seller.status).toLowerCase() !== 'active' || String(seller.vendor.status).toUpperCase() !== 'ACTIVE') {
            throw new ReturnError(403, 'SELLER_NOT_APPROVED', 'Your seller account must be approved and active to confirm returns');
        }
        const vendorId = seller.vendor.id;

        await prisma.$transaction(async (tx) => {
            // Only returns on this seller's own orders; anything else looks like "not found"
            const existing = await tx.returnRequest.findFirst({
                where: { id: returnId, order: { vendorId } },
                select: { id: true, status: true }
            });
            if (!existing) {
                throw new ReturnError(404, 'RETURN_NOT_FOUND', 'Return request not found');
            }
            if (existing.status !== ReturnStatus.APPROVED) {
                throw RECEIPT_STAGE_STATUSES.includes(existing.status)
                    ? new ReturnError(409, 'RETURN_ALREADY_RECEIVED', 'Receipt of this return has already been confirmed')
                    : new ReturnError(409, 'INVALID_RETURN_TRANSITION', `Cannot confirm receipt of a return that is ${existing.status}`);
            }

            // Conditional transition: only one confirmation can apply
            const updated = await tx.returnRequest.updateMany({
                where: { id: returnId, status: ReturnStatus.APPROVED },
                data: { status: ReturnStatus.RECEIVED }
            });
            if (updated.count !== 1) {
                throw new ReturnError(409, 'RETURN_ALREADY_RECEIVED', 'Receipt of this return has already been confirmed');
            }

            await tx.auditLog.create({
                data: {
                    performedBy: sellerUserId,
                    performerRole: Role.SELLER,
                    performerEmail: actor?.email,
                    action: RETURN_RECEIVED_ACTION,
                    entity: 'ReturnRequest',
                    entityId: returnId,
                    changes: JSON.stringify({ from: ReturnStatus.APPROVED, to: ReturnStatus.RECEIVED, vendorId })
                }
            });
        });

        const returnRequest = await prisma.returnRequest.findUnique({ where: { id: returnId }, include: SELLER_RETURN_INCLUDE });
        const [view] = await this.withReceipts(returnRequest ? [toReturnView(returnRequest)] : []);
        return view;
    }

    /** Adds receivedBy/receivedAt (from the receipt audit record) to returns past the receipt step */
    private async withReceipts<T extends { id: string; status: string }>(views: T[]): Promise<Array<T & { receivedBy: string | null; receivedAt: Date | null }>> {
        const ids = views.filter(v => RECEIPT_STAGE_STATUSES.includes(v.status)).map(v => v.id);
        const receipts = ids.length === 0 ? [] : await prisma.auditLog.findMany({
            where: { entity: 'ReturnRequest', action: RETURN_RECEIVED_ACTION, entityId: { in: ids } },
            select: { entityId: true, performedBy: true, createdAt: true }
        });
        return views.map(v => {
            const receipt = receipts.find(r => r.entityId === v.id);
            return { ...v, receivedBy: receipt?.performedBy ?? null, receivedAt: receipt?.createdAt ?? null };
        });
    }

    /**
     * Process refund via Razorpay.
     *
     * 1. In a DB transaction: validate the return (APPROVED) and the order (paid, has a gateway
     *    payment reference, amount within the remaining refundable balance) and atomically claim
     *    both: return -> REFUND_PENDING, order paymentStatus -> REFUND_PENDING.
     * 2. Outside the transaction: request the refund. The return/order become REFUNDED only when
     *    the gateway reports the refund processed (here, or later via the refund webhook).
     */
    async processRefund(returnId: string): Promise<{ returnId: string; refund: ClaimedRefundResult }> {
        const claim = await prisma.$transaction(async (tx) => {
            const returnRequest = await tx.returnRequest.findUnique({
                where: { id: returnId },
                include: { order: true }
            });

            if (returnRequest?.status === ReturnStatus.APPROVED) {
                throw new PaymentError(409, 'RETURN_NOT_RECEIVED', 'The seller has not yet confirmed receipt of the returned product');
            }
            if (!returnRequest || returnRequest.status !== ReturnStatus.RECEIVED) {
                throw new PaymentError(400, 'RETURN_NOT_APPROVED', 'Return request not found or not ready for a refund');
            }

            const order = returnRequest.order;
            if (order.paymentStatus === PaymentStatus.REFUND_PENDING) {
                throw new PaymentError(409, 'REFUND_IN_PROGRESS', 'A refund for this order is already in progress');
            }
            if (order.paymentStatus === PaymentStatus.REFUND_FAILED) {
                throw new PaymentError(409, 'REFUND_NEEDS_RECONCILIATION',
                    'A previous refund for this order failed or is uncertain; reconcile it before refunding again');
            }
            if (order.paymentStatus !== PaymentStatus.PAID && order.paymentStatus !== PaymentStatus.PARTIALLY_REFUNDED) {
                throw new PaymentError(400, 'NOT_REFUNDABLE', 'Order has no refundable online payment');
            }
            // order.paymentIntentId is set on every seller order of a (multi-seller) payment
            if (!order.paymentIntentId) {
                throw new PaymentError(409, 'NO_PAYMENT_REFERENCE', 'Payment reference not found for this order; refund manually and reconcile');
            }

            const amount = Math.round(returnRequest.refundAmount * 100) / 100;
            const remaining = RazorpayService.remainingRefundable(order);
            if (!(amount > 0) || amount > remaining + 0.01) {
                throw new PaymentError(400, 'AMOUNT_EXCEEDS_BALANCE', `Return refund ₹${amount} is not within the remaining refundable balance ₹${remaining}`);
            }

            const returnClaim = await tx.returnRequest.updateMany({
                where: { id: returnId, status: ReturnStatus.RECEIVED },
                data: { status: ReturnStatus.REFUND_PENDING }
            });
            const orderClaim = await tx.order.updateMany({
                where: { id: order.id, paymentStatus: order.paymentStatus, refundedAmount: order.refundedAmount },
                data: { paymentStatus: PaymentStatus.REFUND_PENDING }
            });
            if (returnClaim.count !== 1 || orderClaim.count !== 1) {
                throw new PaymentError(409, 'CONCURRENT_UPDATE', 'Return or order was updated concurrently; please retry');
            }

            await tx.orderStatusHistory.create({
                data: {
                    orderId: order.id,
                    status: order.status,
                    notes: `Return refund of ₹${amount.toFixed(2)} requested (return ${returnId})`
                }
            });

            return { orderId: order.id, paymentIntentId: order.paymentIntentId, amount, orderNumber: order.orderNumber };
        });

        const refund = await RazorpayService.executeClaimedRefund({
            orderId: claim.orderId,
            paymentIntentId: claim.paymentIntentId,
            amount: claim.amount,
            reason: `Refund for Returned Items (Order: ${claim.orderNumber})`,
            returnId
        });

        if (refund.outcome === 'processed' && refund.recorded && !refund.reconciliation) {
            await ReturnService.finalizeReturnRefund(returnId, claim.orderId);
        } else if (refund.outcome === 'failed') {
            await ReturnService.markReturnRefundFailed(returnId);
        }
        // pending (or processed but not yet recorded): the refund webhook finalises the return

        return { returnId, refund };
    }

    /**
     * Completes a return once its refund is confirmed processed. Idempotent: only a return in
     * REFUND_PENDING / REFUND_FAILED for this order whose order refund is confirmed is changed,
     * so audit log and email are sent once.
     */
    static async finalizeReturnRefund(returnId: string, orderId: string): Promise<boolean> {
        const order = await prisma.order.findUnique({ where: { id: orderId } });
        if (!order || (order.paymentStatus !== PaymentStatus.REFUNDED && order.paymentStatus !== PaymentStatus.PARTIALLY_REFUNDED)) {
            return false;
        }

        const finalized = await prisma.$transaction(async (tx) => {
            const updated = await tx.returnRequest.updateMany({
                where: { id: returnId, orderId, status: { in: [ReturnStatus.REFUND_PENDING, ReturnStatus.REFUND_FAILED] } },
                data: { status: ReturnStatus.REFUNDED }
            });
            if (updated.count === 0) return false;
            if (order.paymentStatus === PaymentStatus.REFUNDED) {
                // The whole order has been refunded: mark the order REFUNDED
                await tx.order.updateMany({
                    where: { id: orderId },
                    data: { status: OrderStatus.REFUNDED }
                });
            } else {
                // Partial return refund: the order is not fully refunded, so its status is kept.
                // (Return requests record no item list, so inventory is not restored automatically.)
                await tx.orderStatusHistory.create({
                    data: {
                        orderId,
                        status: order.status,
                        notes: `Partial return refund completed (return ${returnId}); order status unchanged. Restock returned items manually.`
                    }
                });
            }
            return true;
        });
        if (!finalized) return false;

        const returnRequest = await prisma.returnRequest.findUnique({
            where: { id: returnId },
            include: { order: { include: { customer: true } } }
        });

        try {
            const { AuditService } = await import('../../shared/service/audit.service');
            await AuditService.logAction({
                // Confirmed by the payment gateway, not by a user: performed_by must be a real
                // user id or null (a placeholder such as 'SYSTEM/ADMIN' fails the foreign key)
                performedBy: null,
                performerRole: Role.ADMIN,
                performerEmail: 'system',
                action: 'RETURN_REFUND_PROCESSED',
                entity: 'ReturnRequest',
                entityId: returnId,
                reason: `Razorpay confirmed refund for Order ${order.orderNumber}`,
                changes: { amount: returnRequest?.refundAmount }
            });

            if (returnRequest) {
                // The refund is already recorded: send the email in the background so a slow or
                // unreachable mail server cannot delay the refund response. Failures are only logged.
                const { EmailService } = await import('../../shared/service/email.service');
                Promise.resolve()
                    .then(() => EmailService.sendRefundConfirmation(
                        (returnRequest.order.customer?.email || returnRequest.order.customerEmail) as string,
                        returnRequest.order.orderNumber,
                        returnRequest.refundAmount,
                        (returnRequest.order.customer?.name || returnRequest.order.customerName) as string
                    ))
                    .catch((emailError: any) => {
                        console.error(`[ReturnService] Refund email failed for return ${returnId}:`, emailError?.message);
                    });
            }
        } catch (error: any) {
            console.error(`[ReturnService] Post-refund notification failed for return ${returnId}:`, error?.message);
        }
        return true;
    }

    /**
     * Marks a return whose refund failed (or is uncertain) for manual reconciliation
     */
    static async markReturnRefundFailed(returnId: string): Promise<boolean> {
        try {
            const updated = await prisma.returnRequest.updateMany({
                where: { id: returnId, status: ReturnStatus.REFUND_PENDING },
                data: { status: ReturnStatus.REFUND_FAILED }
            });
            return updated.count > 0;
        } catch (error: any) {
            console.error(`[ReturnService] Could not mark return ${returnId} refund failed:`, error?.message);
            return false;
        }
    }

    /**
     * Get return requests by filters
     */
    async getReturnRequests(filters: {
        customerId?: string;
        /** Seller view: only returns on this vendor's orders, from approval onwards */
        vendorId?: string;
        orderId?: string;
        status?: ReturnStatus;
        limit?: number;
        offset?: number;
    }) {
        const sellerView = !!filters.vendorId;
        if (sellerView && filters.status && !SELLER_VISIBLE_RETURN_STATUSES.includes(filters.status)) {
            return [];
        }
        const rows = await prisma.returnRequest.findMany({
            where: {
                ...(filters.customerId && { customerId: filters.customerId }),
                ...(sellerView && { order: { vendorId: filters.vendorId } }),
                ...(filters.orderId && { orderId: filters.orderId }),
                ...(filters.status
                    ? { status: filters.status }
                    : sellerView ? { status: { in: SELLER_VISIBLE_RETURN_STATUSES } } : {})
            },
            include: sellerView ? SELLER_RETURN_INCLUDE : RETURN_INCLUDE,
            orderBy: { createdAt: 'desc' },
            take: filters.limit || 20,
            skip: filters.offset || 0
        });
        return this.withReceipts((rows as any[]).map(toReturnView));
    }
}

export const returnService = new ReturnService();
