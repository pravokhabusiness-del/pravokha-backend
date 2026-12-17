import { Request, Response, NextFunction } from 'express';
import { PayoutService, missingPayoutDetails } from './service';
import { prisma } from '../../infra/database/client';


export class PayoutController {
    static async listPayouts(req: Request, res: Response, next: NextFunction) {
        try {
            const user = (req as any).user;
            const { skip, take } = req.query;
            const payouts = await PayoutService.listPayouts(
                user.role,
                user.id,
                skip ? parseInt(skip as string) : 0,
                take ? parseInt(take as string) : 10
            );

            res.status(200).json({
                success: true,
                data: payouts,
            });
        } catch (error) {
            next(error);
        }
    }

    static async requestPayout(req: Request, res: Response, next: NextFunction) {
        try {
            const user = (req as any).user;
            const { amount } = req.body;

            const vendor = await prisma.vendor.findUnique({ where: { ownerId: user.id } });
            if (!vendor) return res.status(404).json({ success: false, message: 'Vendor record not found' });

            // Only an approved (ACTIVE) seller with payout details on file (bank account + IFSC, or
            // a UPI ID) can request a payout. Verification is not needed to request; it is needed
            // before the payout can be marked paid.
            if (String(vendor.status).toUpperCase() !== 'ACTIVE') {
                return res.status(403).json({ success: false, code: 'SELLER_NOT_ACTIVE', message: 'Your seller account must be approved before you can request a payout' });
            }
            if (missingPayoutDetails(vendor).length > 0) {
                return res.status(400).json({ success: false, code: 'BANK_DETAILS_MISSING', message: 'Add your bank account number and IFSC, or a UPI ID, in Payout settings before requesting a payout' });
            }

            const payout = await PayoutService.createPayoutRequest(vendor.id, amount, {
                id: user.id, role: user.role, email: user.email, ipAddress: req.ip, userAgent: req.get('user-agent')
            });

            res.status(201).json({
                success: true,
                message: 'Payout request submitted successfully',
                data: payout,
            });
        } catch (error) {
            next(error);
        }
    }

    static async getTransactions(req: Request, res: Response, next: NextFunction) {
        try {
            const user = (req as any).user;

            const vendor = await prisma.vendor.findUnique({ where: { ownerId: user.id } });
            if (!vendor) return res.status(404).json({ success: false, message: 'Vendor record not found' });

            const transactions = await PayoutService.getTransactions(vendor.id);

            res.status(200).json({
                success: true,
                data: transactions,
            });
        } catch (error) {
            next(error);
        }
    }

    static async updatePayoutStatus(req: Request, res: Response, next: NextFunction) {
        try {
            const { id } = req.params;
            const { status, rejectionReason } = req.body;
            // Bank transfer reference (UTR) for a transfer made OUTSIDE Pravokha; required for PAID/COMPLETED
            const transactionId = req.body.transactionId ?? req.body.utr ?? req.body.transferReference;
            const user = (req as any).user;

            // Manual payment record, required for PAID/COMPLETED: method, date, optional remarks
            const { paymentMethod, paymentDate, remarks } = req.body;

            const payout = await PayoutService.updatePayoutStatus(id, status, rejectionReason, user.role, {
                transactionId,
                paymentMethod,
                paymentDate,
                remarks,
                actor: { id: user.id, role: user.role, email: user.email, ipAddress: req.ip, userAgent: req.get('user-agent') }
            });

            const settled = payout?.status === 'PAID' || payout?.status === 'COMPLETED';
            res.status(200).json({
                success: true,
                message: settled
                    ? `Payout recorded as ${payout!.status} with transfer reference ${payout!.transactionId}. ` +
                      'Pravokha did not transfer any money; this records a bank transfer made outside the system.'
                    : 'Payout status updated successfully',
                data: payout,
            });
        } catch (error) {
            next(error);
        }
    }

    /** SUPER_ADMIN only: full bank details for one payout, to make the transfer; every call is audited */
    static async getBankDetails(req: Request, res: Response, next: NextFunction) {
        try {
            const user = (req as any).user;
            const details = await PayoutService.getPayoutBankDetails(req.params.id, {
                id: user.id, role: user.role, email: user.email, ipAddress: req.ip, userAgent: req.get('user-agent')
            });
            // Sensitive: never cache
            res.set('Cache-Control', 'no-store');
            res.status(200).json({ success: true, data: details });
        } catch (error) {
            next(error);
        }
    }

    /** ADMIN (masked) / SUPER_ADMIN (full, audited): one withdrawal with payout details and history */
    static async getPayoutDetail(req: Request, res: Response, next: NextFunction) {
        try {
            const user = (req as any).user;
            const detail = await PayoutService.getPayoutDetail(req.params.id, {
                id: user.id, role: user.role, email: user.email, ipAddress: req.ip, userAgent: req.get('user-agent')
            });
            res.set('Cache-Control', 'no-store');
            res.status(200).json({ success: true, data: detail });
        } catch (error) {
            next(error);
        }
    }

    /** ADMIN / SUPER_ADMIN: what each seller is owed now and on hold (read-only, no bank details) */
    static async getPayables(req: Request, res: Response, next: NextFunction) {
        try {
            const user = (req as any).user;
            const payables = await PayoutService.getPayables(user.role);
            res.set('Cache-Control', 'no-store');
            res.status(200).json({ success: true, data: payables });
        } catch (error) {
            next(error);
        }
    }

    /** SUPER_ADMIN: reserve the seller's whole payable balance as a PENDING payout */
    static async createVendorPayout(req: Request, res: Response, next: NextFunction) {
        try {
            const user = (req as any).user;
            const { payout, missingPayoutDetails } = await PayoutService.createVendorPayout(req.params.vendorId, {
                id: user.id, role: user.role, email: user.email, ipAddress: req.ip, userAgent: req.get('user-agent')
            });

            res.status(201).json({
                success: true,
                message: missingPayoutDetails.length > 0
                    ? 'Payout created as PENDING. The seller has no payout details on file, so it cannot be marked paid until they add them and they are verified.'
                    : 'Payout created as PENDING. Make the transfer outside Pravokha, then mark it paid with the UTR.',
                data: payout,
                missingPayoutDetails,
            });
        } catch (error) {
            next(error);
        }
    }

    static async getStats(req: Request, res: Response, next: NextFunction) {
        try {
            const user = (req as any).user;
            const stats = await PayoutService.getPayoutStats(user.role, user.id);

            res.status(200).json({
                success: true,
                data: stats,
            });
        } catch (error) {
            next(error);
        }
    }
}
