import { Request, Response, NextFunction } from 'express';
import multer from 'multer';
import { PayoutDetailsService } from './details.service';
import { PayoutError, PayoutActor } from './service';

const actorFrom = (req: Request): PayoutActor => {
    const user = (req as any).user;
    return { id: user.id, role: user.role, email: user.email, ipAddress: req.ip, userAgent: req.get('user-agent') };
};

/** QR images are kept in memory (2 MB limit), checked, then written to private storage by the service */
const qrUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024, files: 1 } }).single('file');

const sendImage = (res: Response, file: { data: Buffer; contentType: string }) => {
    res.set('Cache-Control', 'no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Content-Disposition', 'inline');
    res.type(file.contentType).send(file.data);
};

export class PayoutDetailsController {
    /** SELLER: own payout details (account masked; UPI ID in full) */
    static async getMine(req: Request, res: Response, next: NextFunction) {
        try {
            res.set('Cache-Control', 'no-store');
            res.status(200).json({ success: true, data: await PayoutDetailsService.getMyDetails((req as any).user.id) });
        } catch (error) { next(error); }
    }

    /** SELLER: save bank / UPI details; any change resets verification to PENDING */
    static async updateMine(req: Request, res: Response, next: NextFunction) {
        try {
            const { changed, details } = await PayoutDetailsService.updateMyDetails((req as any).user.id, req.body, actorFrom(req));
            res.set('Cache-Control', 'no-store');
            res.status(200).json({
                success: true,
                message: changed ? 'Payout details saved. They will be verified by Pravokha before your next payout is paid.' : 'No changes to save',
                data: details
            });
        } catch (error) { next(error); }
    }

    /** SELLER: upload a UPI QR image (multipart field "file") */
    static uploadMyQr(req: Request, res: Response, next: NextFunction) {
        qrUpload(req, res, async (err: any) => {
            try {
                if (err) {
                    const message = err?.code === 'LIMIT_FILE_SIZE' ? 'The QR image can be at most 2 MB' : 'Upload a single PNG or JPG image in the "file" field';
                    throw new PayoutError(400, err?.code === 'LIMIT_FILE_SIZE' ? 'QR_FILE_TOO_LARGE' : 'INVALID_QR_FILE', message);
                }
                const details = await PayoutDetailsService.uploadMyQr((req as any).user.id, (req as any).file, actorFrom(req));
                res.set('Cache-Control', 'no-store');
                res.status(200).json({ success: true, message: 'UPI QR code saved. It will be verified with your payout details.', data: details });
            } catch (error) { next(error); }
        });
    }

    /** SELLER: own QR image */
    static async getMyQr(req: Request, res: Response, next: NextFunction) {
        try {
            sendImage(res, await PayoutDetailsService.readMyQr((req as any).user.id));
        } catch (error) { next(error); }
    }

    /** SUPER_ADMIN: sellers' payout details by verification status (masked) */
    static async listForVerification(req: Request, res: Response, next: NextFunction) {
        try {
            res.set('Cache-Control', 'no-store');
            res.status(200).json({ success: true, data: await PayoutDetailsService.listForVerification((req as any).user.role, req.query.status) });
        } catch (error) { next(error); }
    }

    /** SUPER_ADMIN: one seller's full details for review (audited) */
    static async getForReview(req: Request, res: Response, next: NextFunction) {
        try {
            const data = await PayoutDetailsService.getVendorDetailsForReview(req.params.vendorId, actorFrom(req));
            res.set('Cache-Control', 'no-store');
            res.status(200).json({ success: true, data });
        } catch (error) { next(error); }
    }

    /** SUPER_ADMIN: a seller's QR image (audited) */
    static async getVendorQr(req: Request, res: Response, next: NextFunction) {
        try {
            sendImage(res, await PayoutDetailsService.readVendorQr(req.params.vendorId, actorFrom(req)));
        } catch (error) { next(error); }
    }

    /** SUPER_ADMIN: VERIFIED or REJECTED (with reason) */
    static async setVerification(req: Request, res: Response, next: NextFunction) {
        try {
            const data = await PayoutDetailsService.setVerification(req.params.vendorId, req.body, actorFrom(req));
            res.status(200).json({ success: true, message: `Payout details ${String(data.verificationStatus).toLowerCase()}`, data });
        } catch (error) { next(error); }
    }
}
