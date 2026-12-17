import { prisma } from '../../infra/database/client';
import { PayoutStatus, PayoutDetailsStatus, Role } from '../../shared/domain/types';
import { isSuperAdmin } from '../../shared/utils/role.utils';
import { maskAccountNumber, accountNumberLast4, isMaskedAccountNumber, maskUpiId } from '../../shared/utils/sensitive-data';
import { PayoutActor, PayoutError, missingPayoutDetails } from './service';
import { QrStorage, detectQrImageType } from './qr-storage';

/**
 * Seller payout details: bank account and UPI (ID + QR image), and their verification.
 *
 * - Any change to the details sets the verification back to PENDING; only a Super Admin can set
 *   VERIFIED or REJECTED, and only VERIFIED details can receive a PAID payout (PayoutService).
 * - Full account numbers are never returned to the seller (masked, last 4 digits); the seller sees
 *   their own UPI ID and QR in full. Full details for other people are Super Admin only and every
 *   such read is audited.
 * - Changes are refused while a payout is PENDING or PROCESSING (the same lock as the seller
 *   settings form), except adding a bank account number or IFSC that is currently empty. A Super
 *   Admin can put the payout ON_HOLD to let the seller correct their details.
 */

export const PAYOUT_DETAILS_LOCKING_STATUSES = [PayoutStatus.PENDING, PayoutStatus.PROCESSING];

const BANK_FIELDS = ['beneficiaryName', 'bankName', 'bankAccountNumber', 'bankIfscCode'] as const;
type DetailField = typeof BANK_FIELDS[number] | 'upiId' | 'upiQrPath';
type Change = { before: string | null; after: string | null };

const isBlank = (v: unknown) => typeof v !== 'string' || v.trim() === '';

export const PAYOUT_DETAIL_PATTERNS = {
    beneficiaryName: /^[A-Za-z][A-Za-z .'-]{1,99}$/,
    bankName: /^[A-Za-z0-9][A-Za-z0-9 .,&'()-]{1,99}$/,
    bankAccountNumber: /^\d{9,18}$/,
    bankIfscCode: /^[A-Z]{4}0[A-Z0-9]{6}$/,
    upiId: /^[a-z0-9][a-z0-9._-]{1,63}@[a-z][a-z0-9]{1,31}$/
};

const QR_MAX_BYTES = 2 * 1024 * 1024;

/** Masked copy of the details, for audit entries and lists */
function maskedDetails(v: any) {
    return {
        beneficiaryName: v?.beneficiaryName ?? null,
        bankName: v?.bankName ?? null,
        bankAccountNumber: maskAccountNumber(v?.bankAccountNumber ?? null),
        bankIfscCode: v?.bankIfscCode ?? null,
        upiId: maskUpiId(v?.upiId ?? null),
        hasUpiQr: !isBlank(v?.upiQrPath)
    };
}

/** For the audit log: account numbers and UPI IDs are recorded masked only */
function maskedChanges(changes: Partial<Record<DetailField, Change>>) {
    const out: Record<string, Change | { changed: true }> = {};
    for (const [field, change] of Object.entries(changes) as [DetailField, Change][]) {
        if (field === 'bankAccountNumber') out[field] = { before: maskAccountNumber(change.before), after: maskAccountNumber(change.after) };
        else if (field === 'upiId') out[field] = { before: maskUpiId(change.before), after: maskUpiId(change.after) };
        else if (field === 'upiQrPath') out.upiQr = { changed: true };
        else out[field] = change;
    }
    return out;
}

function auditData(actor: PayoutActor, action: string, vendorId: string, changes: Record<string, unknown>, reason?: string | null) {
    return {
        performedBy: actor.id || null,
        performerRole: String(actor.role),
        performerEmail: actor.email ?? null,
        action,
        entity: 'Vendor',
        entityId: vendorId,
        changes: JSON.stringify(changes),
        reason: reason ?? null,
        ipAddress: actor.ipAddress ?? null,
        userAgent: actor.userAgent ?? null
    };
}

/**
 * The payout lock: true when the changes include anything other than adding a bank account number
 * or IFSC that is currently empty (the only exception, shared with the seller settings form).
 */
export function payoutDetailChangesNeedLock(changes: Partial<Record<string, Change>>): boolean {
    return Object.entries(changes).some(([field, change]) =>
        !((field === 'bankAccountNumber' || field === 'bankIfscCode') && isBlank(change?.before) && !isBlank(change?.after)));
}

/**
 * Verification fields to write after the payout details changed: PENDING when the seller still has
 * somewhere to be paid, otherwise NULL (nothing submitted). Any earlier verification is cleared.
 */
export function verificationResetFor(vendorAfter: { bankAccountNumber?: string | null; bankIfscCode?: string | null; upiId?: string | null }, now: Date = new Date()) {
    const hasDestination = missingPayoutDetails(vendorAfter).length === 0;
    return {
        payoutDetailsStatus: hasDestination ? PayoutDetailsStatus.PENDING : null,
        payoutDetailsRejectionReason: null,
        payoutDetailsSubmittedAt: hasDestination ? now : null,
        payoutDetailsVerifiedAt: null,
        payoutDetailsVerifiedBy: null
    };
}

export class PayoutDetailsService {
    /** The seller's own details: account masked; UPI ID in full; QR as a flag (fetched separately) */
    static async getMyDetails(userId: string) {
        const vendor = await prisma.vendor.findUnique({ where: { ownerId: userId } });
        if (!vendor) throw new PayoutError(404, 'VENDOR_NOT_FOUND', 'Vendor profile not found');
        const openPayout = await prisma.payout.findFirst({
            where: { vendorId: vendor.id, status: { in: PAYOUT_DETAILS_LOCKING_STATUSES } },
            select: { id: true, status: true }
        });
        return {
            accountHolderName: vendor.beneficiaryName ?? '',
            bankName: vendor.bankName ?? '',
            bankAccountNumber: maskAccountNumber(vendor.bankAccountNumber) ?? '',
            bankAccountLast4: accountNumberLast4(vendor.bankAccountNumber),
            ifscCode: vendor.bankIfscCode ?? '',
            upiId: vendor.upiId ?? '',
            hasUpiQr: !isBlank(vendor.upiQrPath),
            verificationStatus: vendor.payoutDetailsStatus ?? null,
            rejectionReason: vendor.payoutDetailsRejectionReason ?? null,
            submittedAt: vendor.payoutDetailsSubmittedAt ?? null,
            verifiedAt: vendor.payoutDetailsVerifiedAt ?? null,
            // While true, only adding a missing account number or IFSC is accepted
            lockedByPayout: openPayout ? { payoutId: openPayout.id, status: openPayout.status } : null
        };
    }

    /**
     * Validates the submitted form. Each field: undefined = unchanged, '' or null = remove, masked
     * account number = unchanged. Returns the requested new values (normalized).
     */
    static parseDetailsInput(body: any): Partial<Record<DetailField, string | null>> {
        if (!body || typeof body !== 'object') throw new PayoutError(400, 'INVALID_PAYOUT_DETAILS', 'Payout details are required');
        const out: Partial<Record<DetailField, string | null>> = {};
        const text = (key: string, value: unknown): string | null | undefined => {
            if (value === undefined) return undefined;
            if (value === null) return null;
            if (typeof value !== 'string') throw new PayoutError(400, 'INVALID_PAYOUT_DETAILS', `${key} must be text`);
            const trimmed = value.trim().replace(/\s+/g, ' ');
            return trimmed === '' ? null : trimmed;
        };

        const holder = text('accountHolderName', body.accountHolderName);
        if (holder !== undefined) {
            if (holder !== null && !PAYOUT_DETAIL_PATTERNS.beneficiaryName.test(holder)) {
                throw new PayoutError(400, 'INVALID_ACCOUNT_HOLDER_NAME', 'Account holder name must be 2-100 letters (spaces, . \' - allowed)');
            }
            out.beneficiaryName = holder;
        }

        const bankName = text('bankName', body.bankName);
        if (bankName !== undefined) {
            if (bankName !== null && !PAYOUT_DETAIL_PATTERNS.bankName.test(bankName)) {
                throw new PayoutError(400, 'INVALID_BANK_NAME', 'Bank name must be 2-100 characters');
            }
            out.bankName = bankName;
        }

        if (body.bankAccountNumber !== undefined && !isMaskedAccountNumber(body.bankAccountNumber)) {
            const account = text('bankAccountNumber', body.bankAccountNumber);
            if (account !== null && account !== undefined) {
                const digits = account.replace(/\s/g, '');
                if (!PAYOUT_DETAIL_PATTERNS.bankAccountNumber.test(digits)) {
                    throw new PayoutError(400, 'INVALID_ACCOUNT_NUMBER', 'Account number must be 9-18 digits');
                }
                const confirm = typeof body.confirmBankAccountNumber === 'string' ? body.confirmBankAccountNumber.replace(/\s/g, '') : '';
                if (confirm !== digits) {
                    throw new PayoutError(400, 'ACCOUNT_NUMBER_MISMATCH', 'The account numbers do not match');
                }
                out.bankAccountNumber = digits;
            } else if (account === null) {
                out.bankAccountNumber = null;
            }
        }

        const ifsc = text('ifscCode', body.ifscCode);
        if (ifsc !== undefined) {
            const upper = ifsc === null ? null : ifsc.toUpperCase();
            if (upper !== null && !PAYOUT_DETAIL_PATTERNS.bankIfscCode.test(upper)) {
                throw new PayoutError(400, 'INVALID_IFSC', 'Invalid IFSC code (for example HDFC0001234)');
            }
            out.bankIfscCode = upper;
        }

        const upi = text('upiId', body.upiId);
        if (upi !== undefined) {
            const lower = upi === null ? null : upi.toLowerCase();
            if (lower !== null && (lower.length > 100 || !PAYOUT_DETAIL_PATTERNS.upiId.test(lower))) {
                throw new PayoutError(400, 'INVALID_UPI_ID', 'Invalid UPI ID (for example name@okhdfc)');
            }
            out.upiId = lower;
        }
        return out;
    }

    /**
     * Applies changes to the seller's details under the vendor row lock, enforcing the payout lock,
     * resetting verification to PENDING and auditing (masked) in the same transaction.
     */
    private static async applyChanges(
        userId: string,
        actor: PayoutActor,
        compute: (current: any) => Partial<Record<DetailField, string | null>>,
        action: string
    ) {
        return await prisma.$transaction(async (tx) => {
            const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM vendors WHERE owner_id = ${userId} FOR UPDATE`;
            if (!locked || locked.length === 0) throw new PayoutError(404, 'VENDOR_NOT_FOUND', 'Vendor profile not found');
            const current: any = await tx.vendor.findUnique({ where: { ownerId: userId } });
            if (!current) throw new PayoutError(404, 'VENDOR_NOT_FOUND', 'Vendor profile not found');

            const requested = compute(current);
            const changes: Partial<Record<DetailField, Change>> = {};
            for (const [field, after] of Object.entries(requested) as [DetailField, string | null][]) {
                const before = (current[field] ?? null) as string | null;
                if (before !== after) changes[field] = { before, after };
            }
            if (Object.keys(changes).length === 0) return { vendor: current, changed: false };

            const after: any = { ...current };
            for (const [field, change] of Object.entries(changes) as [DetailField, Change][]) after[field] = change.after;

            // A bank account is all four fields or none, and the seller must keep somewhere to be paid
            const bankFilled = BANK_FIELDS.filter(f => !isBlank(after[f]));
            if (bankFilled.length > 0 && bankFilled.length < BANK_FIELDS.length) {
                const missing = BANK_FIELDS.filter(f => isBlank(after[f]));
                throw new PayoutError(400, 'INCOMPLETE_BANK_DETAILS',
                    `Bank details are incomplete (missing: ${missing.join(', ')}). Provide the account holder name, bank name, account number and IFSC, or remove them.`);
            }
            if (!isBlank(after.upiQrPath) && isBlank(after.upiId)) {
                throw new PayoutError(400, 'UPI_ID_REQUIRED', 'A UPI QR code needs a UPI ID. Add your UPI ID, or the QR code is removed with it.');
            }
            if (missingPayoutDetails(after).length > 0) {
                throw new PayoutError(400, 'PAYOUT_DETAILS_REQUIRED', 'Provide complete bank details or a UPI ID');
            }

            if (payoutDetailChangesNeedLock(changes)) {
                const openPayout = await tx.payout.findFirst({
                    where: { vendorId: current.id, status: { in: PAYOUT_DETAILS_LOCKING_STATUSES } },
                    select: { id: true }
                });
                if (openPayout) {
                    throw new PayoutError(409, 'PAYOUT_IN_PROGRESS',
                        'Payout details cannot be changed while a payout is pending or processing. ' +
                        'Wait until the payout is completed or rejected, or contact support so it can be put on hold.');
                }
            }

            const data: any = {};
            for (const [field, change] of Object.entries(changes) as [DetailField, Change][]) data[field] = change.after;
            Object.assign(data, verificationResetFor(after));

            const vendor = await tx.vendor.update({ where: { id: current.id }, data });
            await tx.auditLog.create({
                data: auditData(actor, action, current.id, {
                    ...maskedChanges(changes),
                    verification: { before: current.payoutDetailsStatus ?? null, after: data.payoutDetailsStatus }
                }, 'Seller updated payout details; verification reset')
            });
            return { vendor, changed: true };
        }, { isolationLevel: 'ReadCommitted' });
    }

    /** Seller: save bank and UPI details */
    static async updateMyDetails(userId: string, body: any, actor: PayoutActor) {
        const requested = PayoutDetailsService.parseDetailsInput(body);
        const { changed } = await PayoutDetailsService.applyChanges(userId, actor, (current) => {
            // Removing the UPI ID also removes its QR code
            const next = { ...requested };
            if (requested.upiId === null && !isBlank(current.upiQrPath)) next.upiQrPath = null;
            return next;
        }, 'UPDATE_PAYOUT_DETAILS');
        return { changed, details: await PayoutDetailsService.getMyDetails(userId) };
    }

    /** Seller: upload a UPI QR image (PNG/JPEG by file signature, at most 2 MB) */
    static async uploadMyQr(userId: string, file: { buffer: Buffer; size: number; mimetype?: string; originalname?: string } | undefined, actor: PayoutActor) {
        if (!file || !Buffer.isBuffer(file.buffer) || file.buffer.length === 0) {
            throw new PayoutError(400, 'QR_FILE_REQUIRED', 'Choose a PNG or JPG image of your UPI QR code');
        }
        if (file.buffer.length > QR_MAX_BYTES) throw new PayoutError(400, 'QR_FILE_TOO_LARGE', 'The QR image can be at most 2 MB');
        const ext = String(file.originalname || '').toLowerCase().match(/\.(png|jpe?g)$/)?.[1];
        const type = detectQrImageType(file.buffer);
        const declared = String(file.mimetype || '').toLowerCase();
        const declaredOk = declared === 'image/png' || declared === 'image/jpeg' || declared === 'image/jpg';
        if (!type || !ext || !declaredOk || (type === 'png') !== (ext === 'png')) {
            throw new PayoutError(400, 'INVALID_QR_FILE', 'The QR code must be a PNG, JPG or JPEG image');
        }

        const vendor = await prisma.vendor.findUnique({ where: { ownerId: userId }, select: { id: true } });
        if (!vendor) throw new PayoutError(404, 'VENDOR_NOT_FOUND', 'Vendor profile not found');

        const name = await QrStorage.save(vendor.id, type, file.buffer);
        try {
            await PayoutDetailsService.applyChanges(userId, actor, () => ({ upiQrPath: name }), 'UPDATE_PAYOUT_DETAILS');
        } catch (error) {
            await QrStorage.discard(name); // never recorded
            throw error;
        }
        return await PayoutDetailsService.getMyDetails(userId);
    }

    /** Seller: their own QR image */
    static async readMyQr(userId: string) {
        const vendor = await prisma.vendor.findUnique({ where: { ownerId: userId }, select: { upiQrPath: true } });
        if (!vendor || isBlank(vendor.upiQrPath)) throw new PayoutError(404, 'QR_NOT_FOUND', 'No UPI QR code on file');
        const file = await QrStorage.read(vendor.upiQrPath as string);
        if (!file) throw new PayoutError(404, 'QR_NOT_FOUND', 'No UPI QR code on file');
        return file;
    }

    /** Super Admin: a seller's QR image; audited before it is returned */
    static async readVendorQr(vendorId: string, actor: PayoutActor) {
        if (!isSuperAdmin(actor.role as Role)) throw new PayoutError(403, 'FORBIDDEN', 'Only a Super Admin can view seller payout details');
        const vendor = await prisma.vendor.findUnique({ where: { id: vendorId }, select: { id: true, upiQrPath: true } });
        if (!vendor || isBlank(vendor.upiQrPath)) throw new PayoutError(404, 'QR_NOT_FOUND', 'No UPI QR code on file');
        const file = await QrStorage.read(vendor.upiQrPath as string);
        if (!file) throw new PayoutError(404, 'QR_NOT_FOUND', 'No UPI QR code on file');
        await prisma.auditLog.create({ data: auditData(actor, 'VIEW_PAYOUT_UPI_QR', vendor.id, {}, 'Super Admin viewed the seller\'s UPI QR code') });
        return file;
    }

    /** Super Admin: sellers' payout details for verification (masked) */
    static async listForVerification(role: Role, status?: unknown) {
        if (!isSuperAdmin(role)) throw new PayoutError(403, 'FORBIDDEN', 'Only a Super Admin can review seller payout details');
        const filter = typeof status === 'string' ? status.trim().toUpperCase() : 'PENDING';
        const allowed = [...Object.values(PayoutDetailsStatus), 'ALL'] as string[];
        if (!allowed.includes(filter)) throw new PayoutError(400, 'INVALID_STATUS', `Invalid status. Allowed: ${allowed.join(', ')}`);

        const vendors = await prisma.vendor.findMany({
            where: filter === 'ALL' ? { payoutDetailsStatus: { not: null } } : { payoutDetailsStatus: filter },
            select: {
                id: true, storeName: true, beneficiaryName: true, bankName: true, bankAccountNumber: true, bankIfscCode: true,
                upiId: true, upiQrPath: true, payoutDetailsStatus: true, payoutDetailsRejectionReason: true,
                payoutDetailsSubmittedAt: true, payoutDetailsVerifiedAt: true,
                owner: { select: { name: true, email: true } }
            },
            orderBy: { payoutDetailsSubmittedAt: 'asc' }
        });
        return vendors.map((v: any) => ({
            vendorId: v.id,
            storeName: v.storeName,
            sellerName: v.owner?.name ?? null,
            sellerEmail: v.owner?.email ?? null,
            ...maskedDetails(v),
            verificationStatus: v.payoutDetailsStatus,
            rejectionReason: v.payoutDetailsRejectionReason ?? null,
            submittedAt: v.payoutDetailsSubmittedAt ?? null,
            verifiedAt: v.payoutDetailsVerifiedAt ?? null
        }));
    }

    /** Super Admin: one seller's full payout details, to verify them; audited before returning */
    static async getVendorDetailsForReview(vendorId: string, actor: PayoutActor) {
        if (!isSuperAdmin(actor.role as Role)) throw new PayoutError(403, 'FORBIDDEN', 'Only a Super Admin can view seller payout details');
        const v: any = await prisma.vendor.findUnique({ where: { id: vendorId }, include: { owner: { select: { name: true, email: true } } } });
        if (!v) throw new PayoutError(404, 'VENDOR_NOT_FOUND', 'Vendor not found');
        await prisma.auditLog.create({
            data: auditData(actor, 'VIEW_PAYOUT_DETAILS', v.id, { verificationStatus: v.payoutDetailsStatus ?? null },
                'Super Admin viewed full payout details to verify them')
        });
        return {
            vendorId: v.id,
            storeName: v.storeName,
            sellerName: v.owner?.name ?? null,
            sellerEmail: v.owner?.email ?? null,
            accountHolderName: v.beneficiaryName ?? null,
            bankName: v.bankName ?? null,
            bankAccountNumber: v.bankAccountNumber ?? null,
            ifscCode: v.bankIfscCode ?? null,
            upiId: v.upiId ?? null,
            hasUpiQr: !isBlank(v.upiQrPath),
            verificationStatus: v.payoutDetailsStatus ?? null,
            rejectionReason: v.payoutDetailsRejectionReason ?? null,
            submittedAt: v.payoutDetailsSubmittedAt ?? null,
            verifiedAt: v.payoutDetailsVerifiedAt ?? null
        };
    }

    /**
     * Super Admin: VERIFIED or REJECTED (with a reason). `submittedAt` must be the submission time
     * the Super Admin reviewed: if the seller changed their details since, the decision is refused,
     * so details nobody looked at are never verified.
     * Allowed: PENDING -> VERIFIED | REJECTED, VERIFIED -> REJECTED (revoke).
     */
    static async setVerification(vendorId: string, body: any, actor: PayoutActor) {
        if (!isSuperAdmin(actor.role as Role)) throw new PayoutError(403, 'FORBIDDEN', 'Only a Super Admin can verify seller payout details');
        const target = typeof body?.status === 'string' ? body.status.trim().toUpperCase() : '';
        if (target !== PayoutDetailsStatus.VERIFIED && target !== PayoutDetailsStatus.REJECTED) {
            throw new PayoutError(400, 'INVALID_STATUS', 'Status must be VERIFIED or REJECTED');
        }
        const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
        if (target === PayoutDetailsStatus.REJECTED && (reason.length < 3 || reason.length > 191)) {
            throw new PayoutError(400, 'REJECTION_REASON_REQUIRED', 'A reason (3-191 characters) is required to reject payout details');
        }
        const reviewed = typeof body?.submittedAt === 'string' ? new Date(body.submittedAt) : null;
        if (!reviewed || Number.isNaN(reviewed.getTime())) {
            throw new PayoutError(400, 'SUBMITTED_AT_REQUIRED', 'submittedAt (the submission you reviewed) is required');
        }

        return await prisma.$transaction(async (tx) => {
            const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM vendors WHERE id = ${vendorId} FOR UPDATE`;
            if (!locked || locked.length === 0) throw new PayoutError(404, 'VENDOR_NOT_FOUND', 'Vendor not found');
            const v: any = await tx.vendor.findUnique({ where: { id: vendorId } });
            if (!v) throw new PayoutError(404, 'VENDOR_NOT_FOUND', 'Vendor not found');

            const current = v.payoutDetailsStatus ?? null;
            const allowed = current === PayoutDetailsStatus.PENDING
                || (current === PayoutDetailsStatus.VERIFIED && target === PayoutDetailsStatus.REJECTED);
            if (!allowed) {
                throw new PayoutError(409, 'INVALID_VERIFICATION_TRANSITION',
                    `Payout details that are ${current ?? 'NOT_SUBMITTED'} cannot be marked ${target}`);
            }
            if (!v.payoutDetailsSubmittedAt || new Date(v.payoutDetailsSubmittedAt).getTime() !== reviewed.getTime()) {
                throw new PayoutError(409, 'PAYOUT_DETAILS_CHANGED', 'The seller changed their payout details after you loaded them; reload and review again');
            }
            if (missingPayoutDetails(v).length > 0) {
                throw new PayoutError(409, 'PAYOUT_DETAILS_MISSING', 'The seller has no complete payout details to verify');
            }

            const now = new Date();
            const data = target === PayoutDetailsStatus.VERIFIED
                ? { payoutDetailsStatus: target, payoutDetailsRejectionReason: null, payoutDetailsVerifiedAt: now, payoutDetailsVerifiedBy: actor.id }
                : { payoutDetailsStatus: target, payoutDetailsRejectionReason: reason, payoutDetailsVerifiedAt: null, payoutDetailsVerifiedBy: null };
            const updated = await tx.vendor.update({ where: { id: vendorId }, data });
            await tx.auditLog.create({
                data: auditData(actor, target === PayoutDetailsStatus.VERIFIED ? 'VERIFY_PAYOUT_DETAILS' : 'REJECT_PAYOUT_DETAILS', vendorId, {
                    from: current, to: target, submittedAt: reviewed.toISOString(), details: maskedDetails(v)
                }, target === PayoutDetailsStatus.REJECTED ? reason : null)
            });
            return {
                vendorId,
                verificationStatus: (updated as any).payoutDetailsStatus,
                rejectionReason: (updated as any).payoutDetailsRejectionReason ?? null,
                verifiedAt: (updated as any).payoutDetailsVerifiedAt ?? null
            };
        }, { isolationLevel: 'ReadCommitted' });
    }
}
