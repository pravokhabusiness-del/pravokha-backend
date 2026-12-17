import { PayoutStatus, Role, OrderStatus, PaymentStatus, ReturnStatus, PayoutPaymentMethod, PayoutDetailsStatus } from '../../shared/domain/types';
import { prisma } from '../../infra/database/client';
import { isRole, isSuperAdmin, isAdmin, isSeller } from '../../shared/utils/role.utils';
import MarketplaceConfig from '../../shared/config/marketplace';
import { redactVendor, maskAccountNumber, maskUpiId } from '../../shared/utils/sensitive-data';

/** Who performed a payout action, for the audit log */
export interface PayoutActor {
    id: string;
    role: Role | string;
    email?: string;
    ipAddress?: string;
    userAgent?: string;
}

/** Error with an HTTP status code (honoured by the global error handler) */
export class PayoutError extends Error {
    constructor(public statusCode: number, public code: string, message: string) {
        super(message);
        this.name = 'PayoutError';
    }
}

// Valid payout status transitions; PAID, COMPLETED, REJECTED and FAILED are final.
// ON_HOLD pauses a payout (the seller can then correct their details); it resumes to PROCESSING.
const PAYOUT_TRANSITIONS: Record<string, PayoutStatus[]> = {
    [PayoutStatus.PENDING]: [PayoutStatus.PROCESSING, PayoutStatus.ON_HOLD, PayoutStatus.PAID, PayoutStatus.COMPLETED, PayoutStatus.REJECTED],
    [PayoutStatus.PROCESSING]: [PayoutStatus.PAID, PayoutStatus.COMPLETED, PayoutStatus.FAILED, PayoutStatus.ON_HOLD, PayoutStatus.REJECTED],
    [PayoutStatus.ON_HOLD]: [PayoutStatus.PROCESSING, PayoutStatus.REJECTED],
    [PayoutStatus.PAID]: [],
    [PayoutStatus.COMPLETED]: [],
    [PayoutStatus.REJECTED]: [],
    [PayoutStatus.FAILED]: []
};

/**
 * Payouts whose amount is taken out of the seller's balance. REJECTED and FAILED payouts return
 * their amount to the balance; ON_HOLD keeps it reserved so it cannot be requested twice.
 */
export const PAYOUT_RESERVING_STATUSES = [
    PayoutStatus.PENDING, PayoutStatus.PROCESSING, PayoutStatus.ON_HOLD, PayoutStatus.PAID, PayoutStatus.COMPLETED
];

/** Statuses that must say why (stored in Payout.rejectionReason and the audit log) */
const STATUSES_NEEDING_REASON: PayoutStatus[] = [PayoutStatus.REJECTED, PayoutStatus.FAILED, PayoutStatus.ON_HOLD];

/** Seller-facing fields of a vendor that a payout can be paid to */
export interface PayoutDestinationFields {
    bankAccountNumber?: string | null;
    bankIfscCode?: string | null;
    upiId?: string | null;
}

const isBlankValue = (v: unknown) => typeof v !== 'string' || v.trim() === '';

/** Payout hold: seven full 24-hour periods after delivery. Fixed in code; no setting can shorten it. */
export const PAYOUT_HOLD_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Returns that are still open. An order with one of these is not payable until the return is
 * rejected or refunded. REJECTED does not block; a REFUNDED return also moves the order to REFUNDED.
 * PICKUP_SCHEDULED and PICKED_UP are not set by the current return flow but are open states too.
 */
export const PAYOUT_BLOCKING_RETURN_STATUSES = [
    ReturnStatus.REQUESTED,
    ReturnStatus.APPROVED,
    ReturnStatus.PICKUP_SCHEDULED,
    ReturnStatus.PICKED_UP,
    ReturnStatus.RECEIVED,
    ReturnStatus.REFUND_PENDING,
    ReturnStatus.REFUND_FAILED
];

/** Amounts are compared in whole paise to avoid floating-point noise */
const toPaise = (amount: number) => Math.round(amount * 100);

/**
 * Whether the seller has somewhere a payout can be sent: a bank account number plus IFSC, or a UPI
 * ID. Returns [] when either is on file; otherwise the missing bank fields plus 'upiId'.
 * Missing details never hide a seller's balance or block reserving a payout; they block marking
 * a payout PAID/COMPLETED.
 */
export function missingPayoutDetails(vendor: PayoutDestinationFields | null | undefined): string[] {
    const missingBank: string[] = [];
    if (isBlankValue(vendor?.bankAccountNumber)) missingBank.push('bankAccountNumber');
    if (isBlankValue(vendor?.bankIfscCode)) missingBank.push('bankIfscCode');
    if (missingBank.length === 0 || !isBlankValue(vendor?.upiId)) return [];
    return [...missingBank, 'upiId'];
}

/** The fields a payment by `method` needs that the seller has not provided ([] = can be paid that way) */
export function missingDetailsForMethod(method: PayoutPaymentMethod, vendor: PayoutDestinationFields | null | undefined): string[] {
    if (method === PayoutPaymentMethod.UPI) return isBlankValue(vendor?.upiId) ? ['upiId'] : [];
    const missing: string[] = [];
    if (isBlankValue(vendor?.bankAccountNumber)) missing.push('bankAccountNumber');
    if (isBlankValue(vendor?.bankIfscCode)) missing.push('bankIfscCode');
    return missing;
}

/** Masked description of where a payment by `method` went, for the audit log */
function maskedDestination(method: PayoutPaymentMethod, vendor: any) {
    return method === PayoutPaymentMethod.UPI
        ? { upiId: maskUpiId(vendor?.upiId) }
        : { bankAccountNumber: maskAccountNumber(vendor?.bankAccountNumber), bankIfscCode: vendor?.bankIfscCode ?? null };
}

export class PayoutService {
    /**
     * The only definition of a payable order. An order counts towards the seller's balance when it:
     * - is DELIVERED and PAID (a COD order becomes PAID only when an administrator confirms the
     *   cash was collected: POST /api/payments/cod/:orderId/collect);
     * - was delivered at least seven full 24-hour periods ago;
     * - has no open return (see PAYOUT_BLOCKING_RETURN_STATUSES).
     * Temporary limitation: PARTIALLY_REFUNDED orders are excluded entirely (their remaining
     * earnings are not paid out) until partial-refund settlement is implemented.
     */
    static eligibleOrderWhere(vendorId: string, now: Date = new Date()) {
        return {
            vendorId,
            status: OrderStatus.DELIVERED,
            paymentStatus: PaymentStatus.PAID,
            deliveredAt: { lte: new Date(now.getTime() - PAYOUT_HOLD_MS) },
            returnRequests: { none: { status: { in: PAYOUT_BLOCKING_RETURN_STATUSES } } }
        };
    }

    /**
     * Orders that meet every payout rule except the hold: delivered, paid and without an open
     * return, but delivered less than seven full 24-hour periods ago. Built from
     * eligibleOrderWhere so the two can never disagree on anything but the delivery time.
     */
    static heldOrderWhere(vendorId: string, now: Date = new Date()) {
        return {
            ...PayoutService.eligibleOrderWhere(vendorId, now),
            deliveredAt: { gt: new Date(now.getTime() - PAYOUT_HOLD_MS) }
        };
    }

    /** Sum of vendorEarnings over the vendor's payable orders */
    static async getEligibleEarnings(vendorId: string, db: any = prisma, now: Date = new Date()): Promise<number> {
        const orders = await db.order.findMany({
            where: PayoutService.eligibleOrderWhere(vendorId, now),
            select: { vendorEarnings: true }
        });
        return orders.reduce((sum: number, o: any) => sum + (o.vendorEarnings || 0), 0);
    }

    static async listPayouts(role: Role, userId: string, skip: number = 0, take: number = 10) {
        let where: any = {};

        if (isSeller(role)) {
            const vendor = await prisma.vendor.findUnique({ where: { ownerId: userId } });
            if (!vendor) throw { statusCode: 404, message: 'Vendor not found' };
            where.vendorId = vendor.id;
        } else if (!isSuperAdmin(role) && !isAdmin(role)) {
            throw new Error('Unauthorized');
        }

        const payouts = await prisma.payout.findMany({
            where,
            skip,
            take,
            orderBy: { createdAt: 'desc' },
            include: {
                vendor: {
                    select: {
                        storeName: true,
                        bankAccountNumber: true,
                        bankIfscCode: true,
                        beneficiaryName: true,
                        status: true,
                        payoutDetailsStatus: true,
                        owner: {
                            select: { email: true, name: true, verificationStatus: true, avatarUrl: true }
                        }
                    }
                }
            }
        });
        // Account numbers are masked for every role; the full number is only available to a
        // SUPER_ADMIN through getPayoutBankDetails / getPayoutDetail, which are audited.
        // Payment remarks are internal Super Admin notes and are not shown to the seller.
        return payouts.map((p: any) => {
            const row = p.vendor ? { ...p, vendor: redactVendor(p.vendor) } : { ...p };
            if (isSeller(role)) delete row.paymentRemarks;
            return row;
        });
    }

    /**
     * Full bank details for one payout, so a SUPER_ADMIN can make the external bank transfer.
     * Every access is written to the audit log first; if the audit write fails nothing is returned.
     */
    static async getPayoutBankDetails(id: string, actor: PayoutActor) {
        if (!isSuperAdmin(actor.role as Role)) {
            throw new PayoutError(403, 'FORBIDDEN', 'Only a Super Admin can view full bank details');
        }
        const payout = await prisma.payout.findUnique({
            where: { id },
            include: { vendor: { select: { id: true, storeName: true, bankAccountNumber: true, bankIfscCode: true, beneficiaryName: true, bankName: true } } }
        });
        if (!payout || !payout.vendor) {
            throw new PayoutError(404, 'PAYOUT_NOT_FOUND', 'Payout not found');
        }

        await prisma.auditLog.create({
            data: PayoutService.auditData(actor, 'VIEW_PAYOUT_BANK_DETAILS', id, {
                vendorId: payout.vendor.id,
                payoutStatus: payout.status,
                amount: payout.amount
            }, 'Super Admin viewed full bank details to make a payout transfer')
        });

        return {
            payoutId: payout.id,
            vendorId: payout.vendor.id,
            storeName: payout.vendor.storeName,
            accountNumber: payout.vendor.bankAccountNumber,
            ifsc: payout.vendor.bankIfscCode,
            beneficiaryName: payout.vendor.beneficiaryName,
            bankName: payout.vendor.bankName
        };
    }

    /**
     * One withdrawal with its seller, payout details and status history, for the ledger detail view.
     * SUPER_ADMIN: full account number, UPI ID and QR availability; every such read is audited
     * first (nothing is returned if the audit write fails). ADMIN: the same view with the account
     * number and UPI ID masked and no QR. Sellers and customers are refused.
     */
    static async getPayoutDetail(id: string, actor: PayoutActor) {
        const role = actor.role as Role;
        const full = isSuperAdmin(role);
        if (!full && !isAdmin(role)) {
            throw new PayoutError(403, 'FORBIDDEN', 'Only an Admin or Super Admin can view withdrawal details');
        }
        const payout: any = await prisma.payout.findUnique({
            where: { id },
            include: {
                vendor: {
                    select: {
                        id: true, storeName: true, status: true, beneficiaryName: true, bankName: true, bankAccountNumber: true,
                        bankIfscCode: true, upiId: true, upiQrPath: true, payoutDetailsStatus: true, payoutDetailsRejectionReason: true,
                        payoutDetailsSubmittedAt: true, payoutDetailsVerifiedAt: true,
                        owner: { select: { name: true, email: true } }
                    }
                }
            }
        });
        if (!payout || !payout.vendor) throw new PayoutError(404, 'PAYOUT_NOT_FOUND', 'Payout not found');
        const v = payout.vendor;

        if (full) {
            await prisma.auditLog.create({
                data: PayoutService.auditData(actor, 'VIEW_PAYOUT_DETAILS', id, {
                    vendorId: v.id, payoutStatus: payout.status, amount: payout.amount
                }, 'Super Admin viewed full payout details to make a payout transfer')
            });
        }

        const history = await prisma.auditLog.findMany({
            where: { entity: 'Payout', entityId: id, action: { in: ['PAYOUT_REQUESTED', 'PAYOUT_CREATED', 'PAYOUT_STATUS_CHANGE', 'PAYOUT_SETTLED'] } },
            orderBy: { createdAt: 'asc' },
            select: { action: true, performerRole: true, performerEmail: true, createdAt: true, changes: true, reason: true }
        });
        const parse = (text: string | null) => { try { return text ? JSON.parse(text) : null; } catch { return null; } };

        return {
            payoutId: payout.id,
            amount: payout.amount,
            status: payout.status,
            requestedAt: payout.createdAt,
            updatedAt: payout.updatedAt,
            paymentMethod: payout.paymentMethod ?? null,
            paidAt: payout.paidAt ?? null,
            transactionId: payout.transactionId ?? null,
            paymentRemarks: payout.paymentRemarks ?? null,
            statusReason: payout.rejectionReason ?? null,
            seller: {
                vendorId: v.id,
                storeName: v.storeName,
                name: v.owner?.name ?? null,
                email: v.owner?.email ?? null,
                vendorStatus: v.status
            },
            payoutDetails: {
                accountHolderName: v.beneficiaryName ?? null,
                bankName: v.bankName ?? null,
                bankAccountNumber: full ? (v.bankAccountNumber ?? null) : maskAccountNumber(v.bankAccountNumber),
                ifscCode: v.bankIfscCode ?? null,
                upiId: full ? (v.upiId ?? null) : maskUpiId(v.upiId),
                // The QR image itself: GET /api/payouts/payout-details/:vendorId/upi-qr (Super Admin, audited)
                hasUpiQr: full ? !isBlankValue(v.upiQrPath) : false,
                verificationStatus: v.payoutDetailsStatus ?? null,
                rejectionReason: v.payoutDetailsRejectionReason ?? null,
                submittedAt: v.payoutDetailsSubmittedAt ?? null,
                verifiedAt: v.payoutDetailsVerifiedAt ?? null,
                masked: !full
            },
            history: history.map((h: any) => ({
                action: h.action,
                performerRole: h.performerRole,
                performerEmail: h.performerEmail,
                at: h.createdAt,
                changes: parse(h.changes),
                reason: h.reason ?? null
            }))
        };
    }

    /** AuditLog row for a payout action (changes stored as a JSON string) */
    private static auditData(actor: PayoutActor | undefined, action: string, payoutId: string, changes: Record<string, unknown>, reason?: string | null) {
        return {
            performedBy: actor?.id ?? null,
            performerRole: String(actor?.role ?? Role.SUPER_ADMIN),
            performerEmail: actor?.email ?? null,
            action,
            entity: 'Payout',
            entityId: payoutId,
            changes: JSON.stringify(changes),
            reason: reason ?? null,
            ipAddress: actor?.ipAddress ?? null,
            userAgent: actor?.userAgent ?? null
        };
    }

    /**
     * Reserves part of a vendor's available balance as a PENDING payout.
     *
     * Concurrency: the balance check and the insert run in one transaction that first takes an
     * exclusive row lock on the vendor (SELECT ... FOR UPDATE). Concurrent requests for the same
     * vendor therefore run one at a time, and each re-reads the balance only after the previous
     * request has committed its payout. READ COMMITTED makes those reads see the latest committed
     * payouts (under REPEATABLE READ they would depend on when the snapshot was taken), and avoids
     * the shared locks SERIALIZABLE places on every order row it reads.
     */
    static async createPayoutRequest(vendorId: string, amount: number, actor?: PayoutActor) {
        // A negative or non-numeric amount would corrupt the reserved total
        if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
            throw new PayoutError(400, 'INVALID_AMOUNT', 'Payout amount must be a positive number');
        }

        if (amount < MarketplaceConfig.payout.minAmount) {
            throw new Error(`Minimum payout request is ₹${MarketplaceConfig.payout.minAmount}`);
        }

        // 1. Fast pre-check (not authoritative; the locked re-check below is)
        const balanceInfo = await this.getVendorBalance(vendorId);

        if (amount > balanceInfo.pendingBalance) {
            throw new Error('Insufficient balance');
        }

        // 2. Locked re-check and reservation
        return await prisma.$transaction(async (tx) => {
            // Serialise payout requests per vendor; the lock is held until this transaction ends
            const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM vendors WHERE id = ${vendorId} FOR UPDATE`;
            if (!locked || locked.length === 0) {
                throw new PayoutError(404, 'VENDOR_NOT_FOUND', 'Vendor not found');
            }

            // Re-calculate the balance through the transaction, after the lock is held
            const balanceInfo = await this.getVendorBalance(vendorId, tx);

            if (amount > balanceInfo.pendingBalance) {
                throw new Error(`Insufficient balance. Available: ₹${balanceInfo.pendingBalance}`);
            }

            const payout = await tx.payout.create({
                data: {
                    vendorId: vendorId,
                    amount,
                    status: PayoutStatus.PENDING
                }
            });

            // Recorded in the same transaction: the request is never saved without its audit entry
            await tx.auditLog.create({
                data: PayoutService.auditData(actor ?? { id: '', role: Role.SELLER }, 'PAYOUT_REQUESTED', payout.id, {
                    vendorId, amount, status: PayoutStatus.PENDING
                }, 'Requested by the seller')
            });

            return payout;
        }, { isolationLevel: 'ReadCommitted' });
    }

    /**
     * What each seller is owed, for the Admin/Super Admin Payables view. Read-only.
     *
     * - payableNow: exactly the balance a payout can reserve (getVendorBalance: eligible earnings
     *   minus PENDING/PROCESSING/PAID/COMPLETED payouts).
     * - onHold: earnings of orders that meet every rule except the seven-day hold (heldOrderWhere).
     * Sellers are listed even when their payout details are missing; bank details are never
     * returned here, only whether they are present.
     */
    static async getPayables(role: Role, now: Date = new Date()) {
        if (!isSuperAdmin(role) && !isAdmin(role)) {
            throw new PayoutError(403, 'FORBIDDEN', 'Only an Admin or Super Admin can view seller payables');
        }

        const vendors = await prisma.vendor.findMany({
            select: {
                id: true, storeName: true, status: true, bankAccountNumber: true, bankIfscCode: true,
                upiId: true, payoutDetailsStatus: true,
                owner: { select: { name: true, email: true } }
            },
            orderBy: { storeName: 'asc' }
        });

        const round = (n: number) => toPaise(n) / 100;
        const orderSelect = { id: true, orderNumber: true, vendorEarnings: true, deliveredAt: true };
        const payables: any[] = [];

        for (const vendor of vendors) {
            const eligibleOrders = await prisma.order.findMany({
                where: PayoutService.eligibleOrderWhere(vendor.id, now), select: orderSelect, orderBy: { deliveredAt: 'asc' }
            });
            const heldOrders = await prisma.order.findMany({
                where: PayoutService.heldOrderWhere(vendor.id, now), select: orderSelect, orderBy: { deliveredAt: 'asc' }
            });
            if (eligibleOrders.length === 0 && heldOrders.length === 0) continue;

            const balance = await PayoutService.getVendorBalance(vendor.id, prisma, now);
            const missing = missingPayoutDetails(vendor);
            const payableFrom = (deliveredAt: Date) => new Date(new Date(deliveredAt).getTime() + PAYOUT_HOLD_MS);

            payables.push({
                vendorId: vendor.id,
                storeName: vendor.storeName,
                sellerName: vendor.owner?.name ?? null,
                sellerEmail: vendor.owner?.email ?? null,
                vendorStatus: vendor.status,
                payableNow: round(balance.pendingBalance),
                onHold: round(heldOrders.reduce((sum: number, o: any) => sum + (o.vendorEarnings || 0), 0)),
                eligibleEarnings: round(balance.totalEarnings),
                reservedOrPaid: round(balance.totalPaidOut),
                eligibleOrderCount: eligibleOrders.length,
                heldOrderCount: heldOrders.length,
                nextReleaseAt: heldOrders.length > 0 ? payableFrom(heldOrders[0].deliveredAt as Date) : null,
                payoutDetailsStatus: missing.length === 0 ? 'COMPLETE' : 'MISSING',
                missingPayoutDetails: missing,
                // NULL (nothing submitted) | PENDING | VERIFIED | REJECTED; only VERIFIED can be paid
                payoutDetailsVerification: (vendor as any).payoutDetailsStatus ?? null,
                eligibleOrders: eligibleOrders.map((o: any) => ({
                    id: o.id, orderNumber: o.orderNumber, vendorEarnings: o.vendorEarnings, deliveredAt: o.deliveredAt
                })),
                heldOrders: heldOrders.map((o: any) => ({
                    id: o.id, orderNumber: o.orderNumber, vendorEarnings: o.vendorEarnings, deliveredAt: o.deliveredAt,
                    payableFrom: payableFrom(o.deliveredAt)
                }))
            });
        }

        const total = (key: 'payableNow' | 'onHold') => round(payables.reduce((sum, p) => sum + p[key], 0));
        return {
            generatedAt: now,
            holdDays: PAYOUT_HOLD_MS / (24 * 60 * 60 * 1000),
            totals: {
                payableNow: total('payableNow'),
                onHold: total('onHold'),
                sellers: payables.length,
                sellersMissingPayoutDetails: payables.filter(p => p.payoutDetailsStatus === 'MISSING').length
            },
            payables
        };
    }

    /**
     * SUPER_ADMIN: reserves the seller's whole currently payable balance as a PENDING payout.
     *
     * Same protection as createPayoutRequest: the vendor row is locked (SELECT ... FOR UPDATE) and
     * the balance is re-read through the transaction under READ COMMITTED, so a concurrent request,
     * reservation or settlement for this seller runs before or after this one, never alongside it.
     * Once reserved, the amount is no longer in payableNow, so it cannot be reserved twice.
     *
     * Missing payout details do not block this (the obligation must be recorded); they block
     * marking the payout PAID (updatePayoutStatus). The seller-request minimum does not apply.
     */
    static async createVendorPayout(vendorId: string, actor: PayoutActor) {
        if (!isSuperAdmin(actor?.role as Role)) {
            throw new PayoutError(403, 'FORBIDDEN', 'Only a Super Admin can create a payout for a seller');
        }
        if (typeof vendorId !== 'string' || vendorId.trim() === '') {
            throw new PayoutError(400, 'INVALID_VENDOR', 'A vendor id is required');
        }

        return await prisma.$transaction(async (tx) => {
            const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM vendors WHERE id = ${vendorId} FOR UPDATE`;
            if (!locked || locked.length === 0) {
                throw new PayoutError(404, 'VENDOR_NOT_FOUND', 'Vendor not found');
            }

            const balance = await this.getVendorBalance(vendorId, tx);
            const amount = toPaise(balance.pendingBalance) / 100;
            if (amount <= 0) {
                throw new PayoutError(409, 'NOTHING_PAYABLE',
                    'This seller has no payable balance: earnings are on hold, blocked by a return, or already reserved or paid');
            }

            const vendor = await tx.vendor.findUnique({
                where: { id: vendorId },
                select: { bankAccountNumber: true, bankIfscCode: true, upiId: true }
            });
            const missing = missingPayoutDetails(vendor);

            const payout = await tx.payout.create({
                data: { vendorId, amount, status: PayoutStatus.PENDING }
            });

            // Recorded in the same transaction: the reservation is never saved without its audit entry
            await tx.auditLog.create({
                data: PayoutService.auditData(actor, 'PAYOUT_CREATED', payout.id, {
                    vendorId, amount, status: PayoutStatus.PENDING, payoutDetailsMissing: missing
                }, 'Created by a Super Admin from the seller\'s payable balance')
            });

            return { payout, missingPayoutDetails: missing };
        }, { isolationLevel: 'ReadCommitted' });
    }

    /** @param db Prisma client or transaction client to read through (defaults to the shared client) */
    static async getVendorBalance(vendorId: string, db: any = prisma, now: Date = new Date()) {
        // Payable orders only: delivered, paid, past the 7 x 24h hold, no open return
        const totalNetEarnings = await PayoutService.getEligibleEarnings(vendorId, db, now);

        // Subtract payouts that are requested, in progress, on hold or paid (not REJECTED/FAILED)
        const payouts = await db.payout.findMany({
            where: {
                vendorId,
                status: { in: PAYOUT_RESERVING_STATUSES }
            },
            select: {
                amount: true
            }
        });

        const totalPaidOut = payouts.reduce((sum: number, p: any) => sum + p.amount, 0);
        const pendingBalance = Math.max(0, totalNetEarnings - totalPaidOut);

        const vendor = await db.vendor.findUnique({ where: { id: vendorId } });

        return {
            totalEarnings: totalNetEarnings, // Already net in Order model
            commissionRate: vendor?.commissionRate || 10,
            minPayoutAmount: MarketplaceConfig.payout.minAmount,
            totalPaidOut,
            pendingBalance
        };
    }

    static async getTransactions(vendorId: string) {
        // Fetch delivered orders as "earnings" transactions
        const orders = await prisma.order.findMany({
            where: {
                vendorId,
                status: OrderStatus.DELIVERED,
                paymentStatus: PaymentStatus.PAID,
                // We show all delivered orders in transactions, but balance is filtered by cooling off
            },
            orderBy: {
                createdAt: 'desc'
            }
        });

        return orders.map(order => ({
            id: order.id,
            order_id: order.orderNumber,
            amount: order.totalAmount,
            commission: order.platformFee,
            net_amount: order.vendorEarnings,
            tax: order.taxAmount,
            date: order.createdAt,
            status: 'completed'
        }));
    }

    /**
     * Changes a payout's status (SUPER_ADMIN only).
     *
     * IMPORTANT: Pravokha has no seller transfer/payout API. Marking a payout PAID or COMPLETED
     * only RECORDS a bank transfer that was made outside the system; it requires that transfer's
     * reference (UTR), stored in Payout.transactionId.
     *
     * Allowed transitions: PENDING -> PROCESSING | ON_HOLD | PAID | COMPLETED | REJECTED,
     * PROCESSING -> PAID | COMPLETED | FAILED | ON_HOLD | REJECTED, ON_HOLD -> PROCESSING | REJECTED.
     * PAID, COMPLETED, REJECTED and FAILED are final. REJECTED, FAILED and ON_HOLD need a reason.
     *
     * Marking PAID/COMPLETED also needs the payment method (BANK_TRANSFER | UPI), the payment date
     * and optional remarks, and the seller's payout details must be VERIFIED with the chosen
     * method's details on file. paidAt stores the payment date entered by the Super Admin.
     */
    static async updatePayoutStatus(
        id: string,
        status: unknown,
        rejectionReason: string | null,
        role: Role,
        options: { transactionId?: unknown; paymentMethod?: unknown; paymentDate?: unknown; remarks?: unknown; actor?: PayoutActor } = {}
    ) {
        if (!isSuperAdmin(role)) {
            throw new PayoutError(403, 'FORBIDDEN', 'Only a Super Admin can change payout status');
        }

        const target = PayoutService.normalizePayoutStatus(status);
        if (!target) {
            throw new PayoutError(400, 'INVALID_STATUS', `Invalid payout status. Allowed: ${Object.values(PayoutStatus).join(', ')}`);
        }

        const payout = await prisma.payout.findUnique({ where: { id } });
        if (!payout) {
            throw new PayoutError(404, 'PAYOUT_NOT_FOUND', 'Payout not found');
        }

        const current = String(payout.status).toUpperCase();
        if (current === target) {
            throw new PayoutError(409, 'ALREADY_IN_STATUS', `Payout is already ${current}`);
        }
        if (!(PAYOUT_TRANSITIONS[current] || []).includes(target)) {
            throw new PayoutError(409, 'INVALID_TRANSITION', `Payout cannot move from ${current} to ${target}`);
        }

        // A rejection or failure returns the amount to the seller's balance, and a hold pauses the
        // payout, so each must say why; this is recorded on the payout and in the audit log
        const reason = typeof rejectionReason === 'string' ? rejectionReason.trim() : '';
        const needsReason = STATUSES_NEEDING_REASON.includes(target);
        if (needsReason && (reason.length < 3 || reason.length > 191)) {
            const what = target === PayoutStatus.ON_HOLD ? 'put a payout on hold' : target === PayoutStatus.FAILED ? 'mark a payout failed' : 'reject a payout';
            throw new PayoutError(400, 'REJECTION_REASON_REQUIRED', `A reason (3-191 characters) is required to ${what}`);
        }

        const settles = target === PayoutStatus.PAID || target === PayoutStatus.COMPLETED;
        if (!settles) {
            return await prisma.$transaction(async (tx) => {
                // Conditional on the status we validated, so concurrent requests cannot both apply.
                // Resuming from ON_HOLD clears the hold reason (it stays in the audit log).
                const updated = await tx.payout.updateMany({
                    where: { id, status: payout.status },
                    data: {
                        status: target,
                        ...(needsReason ? { rejectionReason: reason } : {}),
                        ...(current === PayoutStatus.ON_HOLD && target === PayoutStatus.PROCESSING ? { rejectionReason: null } : {})
                    }
                });
                if (updated.count !== 1) {
                    throw new PayoutError(409, 'CONCURRENT_UPDATE', 'Payout was updated concurrently; reload and try again');
                }
                // Recorded in the same transaction: the change is never saved without its audit entry
                await tx.auditLog.create({
                    data: PayoutService.auditData(options.actor, 'PAYOUT_STATUS_CHANGE', id,
                        { from: current, to: target, amount: payout.amount, vendorId: payout.vendorId },
                        needsReason ? reason : null)
                });
                return await tx.payout.findUnique({ where: { id } });
            });
        }

        const transferReference = PayoutService.normalizeTransferReference(options.transactionId);
        if (!transferReference) {
            throw new PayoutError(400, 'TRANSFER_REFERENCE_REQUIRED',
                'A valid bank transfer reference (UTR, 6-40 letters/digits) is required to mark a payout as paid');
        }
        const paymentMethod = PayoutService.normalizePaymentMethod(options.paymentMethod);
        if (!paymentMethod) {
            throw new PayoutError(400, 'PAYMENT_METHOD_REQUIRED',
                `The payment method is required to mark a payout as paid. Allowed: ${Object.values(PayoutPaymentMethod).join(', ')}`);
        }
        const paymentDate = PayoutService.validatePaymentDate(options.paymentDate, payout.createdAt);
        const remarks = typeof options.remarks === 'string' ? options.remarks.trim() : '';
        if (options.remarks !== undefined && options.remarks !== null && typeof options.remarks !== 'string') {
            throw new PayoutError(400, 'INVALID_REMARKS', 'Remarks must be text');
        }
        if (remarks.length > 500) {
            throw new PayoutError(400, 'INVALID_REMARKS', 'Remarks can be at most 500 characters');
        }

        // Settlement locks only this seller's vendor row: the same lock payout requests and
        // bank-detail changes take, so the eligible balance re-checked below cannot change
        // underneath it. Other sellers' settlements, checkout and product writes are not blocked.
        // A UTR used for two sellers at the same moment is stopped by the unique index on
        // payouts.transaction_id (migration 20261103120000): the second write fails and is
        // reported as TRANSFER_REFERENCE_IN_USE; the findFirst check below just gives the usual
        // case a clear error first. The balance can shrink after a request was made (for example
        // a return or refund), so a PENDING payout is not proof it is still covered.
        return await prisma.$transaction(async (tx) => {
            const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM vendors WHERE id = ${payout.vendorId} FOR UPDATE`;
            if (!locked || locked.length === 0) {
                throw new PayoutError(409, 'VENDOR_NOT_FOUND', 'The vendor for this payout no longer exists; it cannot be settled');
            }

            const current = await tx.payout.findUnique({ where: { id } });
            if (!current || current.status !== payout.status) {
                throw new PayoutError(409, 'CONCURRENT_UPDATE', 'Payout was updated concurrently; reload and try again');
            }

            // Money can only have been sent to verified details the seller has on file for the
            // chosen method. Read under the vendor lock, so the details (and their verification)
            // cannot change while this settlement runs.
            const vendorDetails = await tx.vendor.findUnique({
                where: { id: current.vendorId },
                select: { bankAccountNumber: true, bankIfscCode: true, upiId: true, payoutDetailsStatus: true }
            });
            const missing = missingDetailsForMethod(paymentMethod, vendorDetails);
            if (missing.length > 0) {
                throw new PayoutError(409, 'PAYOUT_DETAILS_MISSING',
                    `Cannot mark this payout as paid by ${paymentMethod}: the seller has no payout details on file for it (missing: ${missing.join(', ')}). ` +
                    (paymentMethod === PayoutPaymentMethod.UPI
                        ? 'Ask the seller to add their UPI ID first.'
                        : 'Ask the seller to add their bank account number and IFSC first.'));
            }
            if (vendorDetails?.payoutDetailsStatus !== PayoutDetailsStatus.VERIFIED) {
                throw new PayoutError(409, 'PAYOUT_DETAILS_NOT_VERIFIED',
                    `Cannot mark this payout as paid: the seller's payout details are not verified (status: ${vendorDetails?.payoutDetailsStatus ?? 'NOT_SUBMITTED'}). ` +
                    'Verify the seller\'s payout details first.');
            }

            const reused = await tx.payout.findFirst({
                where: { transactionId: transferReference, id: { not: id } },
                select: { id: true }
            });
            if (reused) {
                throw new PayoutError(409, 'TRANSFER_REFERENCE_IN_USE', 'This transfer reference is already recorded on another payout');
            }

            const eligibleEarnings = await PayoutService.getEligibleEarnings(current.vendorId, tx);
            const settledPayouts = await tx.payout.findMany({
                where: { vendorId: current.vendorId, status: { in: [PayoutStatus.PAID, PayoutStatus.COMPLETED] } },
                select: { amount: true }
            });
            const alreadySettled = settledPayouts.reduce((sum: number, p: any) => sum + p.amount, 0);
            const available = eligibleEarnings - alreadySettled;
            if (toPaise(current.amount) > toPaise(available)) {
                throw new PayoutError(409, 'INSUFFICIENT_ELIGIBLE_BALANCE',
                    `Cannot settle this payout: the seller's currently eligible balance is ₹${Math.max(0, available).toFixed(2)}, ` +
                    `less than the payout amount of ₹${current.amount.toFixed(2)}. Review the seller's orders, returns and refunds before paying.`);
            }

            let updated: { count: number };
            try {
                updated = await tx.payout.updateMany({
                    where: { id, status: payout.status },
                    data: {
                        status: target, transactionId: transferReference, paidAt: paymentDate,
                        paymentMethod, paymentRemarks: remarks || null
                    }
                });
            } catch (error: any) {
                // Another payout committed this UTR first; the transaction rolls back. Any other
                // unique-constraint error is re-thrown unchanged
                if (PayoutService.isTransferReferenceConflict(error)) {
                    throw new PayoutError(409, 'TRANSFER_REFERENCE_IN_USE', 'This transfer reference is already recorded on another payout');
                }
                throw error;
            }
            if (updated.count !== 1) {
                throw new PayoutError(409, 'CONCURRENT_UPDATE', 'Payout was updated concurrently; reload and try again');
            }

            // Recorded in the same transaction: a settlement is never saved without its audit entry
            await tx.auditLog.create({
                data: PayoutService.auditData(options.actor, 'PAYOUT_SETTLED', id, {
                    from: current.status, to: target, amount: current.amount, vendorId: current.vendorId,
                    transactionId: transferReference, eligibleBalanceBefore: Math.round(available * 100) / 100,
                    paymentMethod, paymentDate: paymentDate.toISOString(), remarks: remarks || null,
                    paidTo: maskedDestination(paymentMethod, vendorDetails)
                }, remarks || null)
            });

            return await tx.payout.findUnique({ where: { id } });
        }, { isolationLevel: 'ReadCommitted' });
    }

    /**
     * True only for a Prisma unique-constraint error (P2002) on payouts.transaction_id. On MySQL
     * Prisma reports the index name in meta.target; other connectors report the field names.
     */
    static isTransferReferenceConflict(error: any): boolean {
        if (error?.code !== 'P2002') return false;
        const target = error.meta?.target;
        const names = Array.isArray(target) ? target : [target];
        return names.some(name => typeof name === 'string' &&
            ['payouts_transaction_id_key', 'transaction_id', 'transactionId'].includes(name));
    }

    /**
     * Accepts known statuses case-insensitively. FAILED is its own status (a manual transfer that
     * did not go through, only from PROCESSING); it is no longer an alias for REJECTED.
     */
    static normalizePayoutStatus(status: unknown): PayoutStatus | null {
        if (typeof status !== 'string') return null;
        const value = status.trim().toUpperCase();
        return (Object.values(PayoutStatus) as string[]).includes(value) ? (value as PayoutStatus) : null;
    }

    /** BANK_TRANSFER or UPI (case-insensitive), else null */
    static normalizePaymentMethod(method: unknown): PayoutPaymentMethod | null {
        if (typeof method !== 'string') return null;
        const value = method.trim().toUpperCase();
        return (Object.values(PayoutPaymentMethod) as string[]).includes(value) ? (value as PayoutPaymentMethod) : null;
    }

    /**
     * The date the manual payment was made: a valid date that is not in the future and not before
     * the payout was created. Dates are usually entered without a time (YYYY-MM-DD, read as UTC
     * midnight), so both bounds allow one day for the difference between IST and UTC.
     */
    static validatePaymentDate(value: unknown, payoutCreatedAt?: Date | null, now: Date = new Date()): Date {
        const DAY = 24 * 60 * 60 * 1000;
        const date = typeof value === 'string' && value.trim() !== '' ? new Date(value.trim())
            : value instanceof Date ? value : null;
        if (!date || Number.isNaN(date.getTime())) {
            throw new PayoutError(400, 'PAYMENT_DATE_REQUIRED', 'A valid payment date is required to mark a payout as paid');
        }
        if (date.getTime() > now.getTime() + DAY) {
            throw new PayoutError(400, 'INVALID_PAYMENT_DATE', 'The payment date cannot be in the future');
        }
        if (payoutCreatedAt && date.getTime() < new Date(payoutCreatedAt).getTime() - DAY) {
            throw new PayoutError(400, 'INVALID_PAYMENT_DATE', 'The payment date cannot be before the payout was created');
        }
        return date;
    }

    /** A bank transfer reference such as an NEFT/IMPS/RTGS UTR: 6-40 letters or digits (optional - or /) */
    static normalizeTransferReference(reference: unknown): string | null {
        if (typeof reference !== 'string') return null;
        const value = reference.trim().toUpperCase();
        return /^[A-Z0-9][A-Z0-9\-\/]{4,38}[A-Z0-9]$/.test(value) ? value : null;
    }

    static async getPayoutStats(role: Role, userId?: string) {
        if (isSeller(role) && userId) {
            const vendor = await prisma.vendor.findUnique({ where: { ownerId: userId } });
            if (!vendor) throw new Error('Vendor not found');
            return await this.getVendorBalance(vendor.id);
        }

        if (!isSuperAdmin(role) && !isAdmin(role)) {
            throw new Error('Unauthorized');
        }

        const payouts = await prisma.payout.findMany();

        const pendingRequests = payouts.filter(r => r.status === PayoutStatus.PENDING);
        const pendingPayoutCount = pendingRequests.length;
        const pendingPayoutAmount = pendingRequests.reduce((sum, r) => sum + r.amount, 0);

        return {
            pendingPayoutCount,
            pendingPayoutAmount,
            totalPayouts: payouts.length,
            completedPayouts: payouts.filter(r => r.status === PayoutStatus.PAID || r.status === PayoutStatus.COMPLETED).length
        };
    }
}
