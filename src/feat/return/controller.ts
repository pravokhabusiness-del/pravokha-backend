import { Request, Response } from 'express';
import { returnService } from './service';
import { AuthRequest } from '../../shared/middleware/auth';
import { RazorpayService, PaymentError } from '../payment/razorpay.service';
import { isAdmin, isSeller } from '../../shared/utils/role.utils';
import { prisma } from '../../infra/database/client';
import { ReturnError, RETURN_REASONS } from './policy';

/** Sends a ReturnError as its status; anything unexpected is a generic 500 (details only in the log) */
function sendReturnError(res: Response, error: any, context: string) {
    if (error instanceof ReturnError) {
        return res.status(error.statusCode).json({ success: false, code: error.code, message: error.message });
    }
    console.error(`[ReturnController] ${context} failed: ${error?.message}`);
    return res.status(500).json({ success: false, message: 'Something went wrong. Please try again later.' });
}

export class ReturnController {
    /**
     * Create return request
     */
    static async createRequest(req: AuthRequest, res: Response) {
        try {
            // Any client-supplied refundAmount is ignored: the server calculates it
            const { orderId, reasonCode, description, images } = req.body || {};
            const customerId = req.user!.id;

            const returnRequest = await returnService.createReturnRequest({
                orderId,
                customerId,
                reasonCode,
                description,
                images
            });

            res.status(201).json({
                success: true,
                message: 'Return request submitted',
                data: returnRequest
            });
        } catch (error: any) {
            sendReturnError(res, error, 'Create return request');
        }
    }

    /**
     * Get return requests
     */
    static async getRequests(req: AuthRequest, res: Response) {
        try {
            const { status, limit, offset, orderId } = req.query;
            const role = req.user!.role;
            const userId = req.user!.id;

            const filters: any = {
                limit: limit ? parseInt(limit as string) : 20,
                offset: offset ? parseInt(offset as string) : 0
            };

            // Platform admins see all returns; sellers see approved returns on their own
            // vendor's orders; every other role sees only its own requests
            if (isSeller(role)) {
                const vendor = await prisma.vendor.findUnique({ where: { ownerId: userId }, select: { id: true } });
                if (!vendor) {
                    return res.json({ success: true, data: [] });
                }
                filters.vendorId = vendor.id;
            } else if (!isAdmin(role)) {
                filters.customerId = userId;
            }

            if (status) {
                filters.status = status as any;
            }
            if (typeof orderId === 'string' && orderId) {
                filters.orderId = orderId;
            }

            const returnRequests = await returnService.getReturnRequests(filters);

            res.json({
                success: true,
                data: returnRequests
            });
        } catch (error: any) {
            sendReturnError(res, error, 'List return requests');
        }
    }

    /** The return reasons customers can choose (shared by the return form) */
    static getReasons(_req: AuthRequest, res: Response) {
        res.json({ success: true, data: Object.entries(RETURN_REASONS).map(([code, label]) => ({ code, label })) });
    }

    /**
     * Approve return request (Admin only)
     */
    static async approveRequest(req: AuthRequest, res: Response) {
        try {
            const { id } = req.params;
            const approvedBy = req.user!.id;

            const returnRequest = await returnService.approveReturn(id, approvedBy, { role: req.user!.role, email: req.user!.email });

            res.json({
                success: true,
                message: 'Return approved. No refund has been issued yet.',
                data: returnRequest
            });
        } catch (error: any) {
            sendReturnError(res, error, 'Approve return request');
        }
    }

    /**
     * Seller confirms the returned product was received (owning, approved seller only)
     */
    static async confirmReceipt(req: AuthRequest, res: Response) {
        try {
            const returnRequest = await returnService.confirmReceipt(req.params.id, req.user!.id, { email: req.user!.email });

            res.json({
                success: true,
                message: 'Receipt confirmed. The refund will be issued separately.',
                data: returnRequest
            });
        } catch (error: any) {
            sendReturnError(res, error, 'Confirm return receipt');
        }
    }

    /**
    * Reject return request (Admin only)
     */
    static async rejectRequest(req: AuthRequest, res: Response) {
        try {
            const { id } = req.params;
            const { reason } = req.body || {};

            const returnRequest = await returnService.rejectReturn(id, reason, req.user!.id, { role: req.user!.role, email: req.user!.email });

            res.json({
                success: true,
                message: 'Return rejected',
                data: returnRequest
            });
        } catch (error: any) {
            sendReturnError(res, error, 'Reject return request');
        }
    }

    /**
     * Process refund (Admin only)
     */
    static async processRefund(req: AuthRequest, res: Response) {
        try {
            const { id } = req.params;

            const result = await returnService.processRefund(id);

            // Never report an unconfirmed refund as processed
            const { httpStatus, body } = RazorpayService.refundHttpResponse(result.refund, { returnId: result.returnId });
            res.status(httpStatus).json(body);
        } catch (error: any) {
            res.status(error instanceof PaymentError ? error.statusCode : 400).json({
                success: false,
                message: error.message,
                ...(error instanceof PaymentError ? { code: error.code } : {})
            });
        }
    }
}
