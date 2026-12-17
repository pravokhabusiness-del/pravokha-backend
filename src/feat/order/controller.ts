import { NextFunction, Request, Response } from 'express';
import { redactDeliveryOtp, redactSellerNotes } from './delivery-otp';
import { OrderService } from './service';
import { createOrderSchema } from './schema';
import { Role, OrderStatus, PaymentStatus } from '../../shared/domain/types';
import { isSeller } from '../../shared/utils/role.utils';
import { prisma } from '../../infra/database/client';
import { ShippingService } from '../../services/ShippingService';
import { RazorpayService } from '../payment/razorpay.service';

export class OrderController {
    static async createOrder(req: Request, res: Response, next: NextFunction) {
        try {
            // Validation
            const validatedData = createOrderSchema.parse(req.body);

            // SECURITY: order and payment state are never taken from the client. This endpoint only
            // creates Cash-on-Delivery orders (status PENDING, payment UNPAID); online payments are
            // created via /payments/create-razorpay-order and marked paid only after server-side verification.
            const {
                status: _clientStatus,
                paymentStatus: _clientPaymentStatus,
                paymentMethod: requestedMethod,
                stripeIntentId: _clientIntentId,
                ...orderInput
            } = validatedData;

            if (requestedMethod && requestedMethod.toUpperCase() !== 'COD') {
                return res.status(400).json({
                    success: false,
                    message: 'Online payments must be started from checkout; this endpoint only creates Cash on Delivery orders.'
                });
            }

            // User ID from Auth Middleware
            const userId = (req as any).user?.id;

            const result = await OrderService.createOrder({
                ...orderInput,
                paymentMethod: 'COD',
                status: OrderStatus.PENDING,
                paymentStatus: PaymentStatus.UNPAID,
                userId,
                // Ensure customer details are passed if not in body (optional fallback)
                customerName: validatedData.customerName || (req as any).user?.name || 'Guest',
                customerEmail: validatedData.customerEmail || (req as any).user?.email,
                customerPhone: validatedData.customerPhone || (req as any).user?.phone || '0000000000',
            });

            res.status(201).json({
                success: true,
                message: 'Orders created successfully.',
                data: result, // { orders: [], clientSecret, grandTotal }
            });
        } catch (error) {
            next(error);
        }
    }

    static async getOrder(req: Request, res: Response, next: NextFunction) {
        try {
            const { id } = req.params;
            const user = (req as any).user;

            const rawOrder = await OrderService.getOrderById(id, user.id, user.role);
            const order = redactSellerNotes(redactDeliveryOtp(rawOrder, { userId: user.id, role: user.role }), user.role);

            if (!order) {
                return res.status(404).json({
                    success: false,
                    message: 'Order not found',
                });
            }

            res.status(200).json({
                success: true,
                data: order,
            });
        } catch (error) {
            next(error);
        }
    }

    static async listOrders(req: Request, res: Response, next: NextFunction) {
        try {
            const user = (req as any).user;
            if (!user) {
                return res.status(401).json({ success: false, message: 'Authentication required' });
            }
            const { type, status, search, after, skip, take } = req.query;
            const limit = take ? parseInt(take as string) : (parseInt(req.query.limit as string) || 10);
            const page = skip ? (Math.floor(parseInt(skip as string) / limit) + 1) : (parseInt(req.query.page as string) || 1);

            let vendorId: string | undefined;
            if (isSeller(user.role)) {
                const vendor = await prisma.vendor.findUnique({ where: { ownerId: user.id } });
                vendorId = vendor?.id;
            }

            const { orders: rawOrders, total } = await OrderService.listOrders(user.id, user.role, {
                page,
                limit,
                type: type as string,
                status: status as string,
                search: search as string,
                after: after as string,
                vendorId: vendorId // Added vendorId filtering
            });

            const orders = rawOrders.map((o: any) => redactSellerNotes(redactDeliveryOtp(o), user.role));

            res.status(200).json({
                success: true,
                data: orders,
                meta: {
                    total,
                    page,
                    limit,
                    totalPages: Math.ceil(total / limit)
                }
            });
        } catch (error) {
            next(error);
        }
    }

    static async getStats(req: Request, res: Response, next: NextFunction) {
        try {
            const user = (req as any).user;
            const stats = await OrderService.getOrderStats(user.id, user.role);

            res.status(200).json({
                success: true,
                data: stats,
            });
        } catch (error) {
            next(error);
        }
    }

    static async cancelOrder(req: Request, res: Response, next: NextFunction) {
        try {
            const { id } = req.params;
            const user = (req as any).user;

            const { reason, comments } = req.body;
            const order = await OrderService.cancelOrder(id, user.id, user.role, reason, comments);

            res.status(200).json({
                success: true,
                message: 'Order cancelled successfully',
                data: redactSellerNotes(redactDeliveryOtp(order, { userId: user.id, role: user.role }), user.role),
            });
        } catch (error) {
            next(error);
        }
    }

    static async updateStatus(req: Request, res: Response, next: NextFunction) {
        try {
            const { id } = req.params;
            const { status, trackingNumber, trackingCarrier, shippingMethod, deliveryReference, version, packingNotes, otp } = req.body;
            const user = (req as any).user;

            const order = await OrderService.updateOrderStatus(id, status, {
                userId: user.id,
                role: user.role,
                trackingNumber,
                trackingCarrier,
                shippingMethod,
                deliveryReference,
                packingNotes,
                version: version !== undefined ? parseInt(version.toString()) : undefined,
                otp
            });

            res.status(200).json({
                success: true,
                message: status === undefined || status === null || status === '' ? 'Order notes saved' : 'Order status updated successfully',
                data: redactDeliveryOtp(order, { userId: user.id, role: user.role }),
            });
        } catch (error: any) {
            if (OrderController.sendStatusUpdateError(res, error)) return;
            next(error);
        }
    }

    /** Maps known status-update failures to 4xx responses; returns false for anything else */
    private static sendStatusUpdateError(res: Response, error: any): boolean {
        const message = String(error?.message || '');
        if (message.includes('Concurrency conflict')) {
            res.status(409).json({ success: false, message });
        } else if (message.includes('Unauthorized') || message.includes('Forbidden')) {
            res.status(403).json({ success: false, message });
        } else if (message.includes('Invalid status transition') || message.includes('Required field missing') ||
            message.includes('Invalid shipment details') || message.includes('Invalid notes')) {
            res.status(400).json({ success: false, message });
        } else if (message.includes('OTP')) {
            res.status(400).json({ success: false, code: 'DELIVERY_OTP_INVALID', message });
        } else {
            return false;
        }
        return true;
    }

    static async calculateShipping(req: Request, res: Response, next: NextFunction) {
        try {
            const { items, pincode, state, isCod, isExpress } = req.body;
            if (!items || !pincode) {
                return res.status(400).json({ success: false, message: 'Items and pincode are required' });
            }

            const result = await ShippingService.calculateShipping(items, pincode, state, isCod, isExpress);

            res.status(200).json({
                success: true,
                data: result
            });
        } catch (error: any) {
            res.status(400).json({ success: false, message: error.message });
        }
    }

    static async ship(req: Request, res: Response, next: NextFunction) {
        try {
            const { id } = req.params;
            const { trackingNumber, trackingCarrier, shippingMethod, deliveryReference, version } = req.body;
            const user = (req as any).user;

            // Acts as the requesting user, so sellers are limited to their own orders and admins
            // need the order-management permission (same checks as the status route)
            const order = await OrderService.updateOrderStatus(id, OrderStatus.SHIPPED, {
                userId: user.id,
                role: user.role,
                trackingNumber,
                trackingCarrier,
                shippingMethod,
                deliveryReference,
                version: version !== undefined ? parseInt(version.toString()) : undefined
            });

            res.status(200).json({
                success: true,
                message: 'Order marked as shipped successfully',
                data: redactDeliveryOtp(order, { userId: user.id, role: user.role }),
            });
        } catch (error: any) {
            if (OrderController.sendStatusUpdateError(res, error)) return;
            next(error);
        }
    }

    static async deleteOrder(req: Request, res: Response, next: NextFunction) {
        try {
            const { id } = req.params;
            const user = (req as any).user;

            await OrderService.deleteOrder(id, user.role);

            res.status(200).json({
                success: true,
                message: 'Order deleted successfully',
            });
        } catch (error) {
            next(error);
        }
    }

    static async restoreOrder(req: Request, res: Response, next: NextFunction) {
        try {
            const { id } = req.params;
            const user = (req as any).user;

            await OrderService.restoreOrder(id, user.role);

            res.status(200).json({
                success: true,
                message: 'Order restored successfully',
            });
        } catch (error) {
            next(error);
        }
    }

    static async refundOrder(req: Request, res: Response, next: NextFunction) {
        try {
            const { id } = req.params;
            const { amount, reason, restoreInventory } = req.body;
            const user = (req as any).user;

            const parsedAmount = amount !== undefined && amount !== null && amount !== '' ? Number(amount) : undefined;
            if (parsedAmount !== undefined && !Number.isFinite(parsedAmount)) {
                return res.status(400).json({ success: false, message: 'Invalid refund amount' });
            }

            const { order, refund } = await OrderService.refundOrder(id, user.id, user.role, {
                amount: parsedAmount,
                reason,
                restoreInventory: restoreInventory === true || restoreInventory === 'true'
            });

            // Never report an unconfirmed refund as processed
            const { httpStatus, body } = RazorpayService.refundHttpResponse(refund, redactDeliveryOtp(order));
            res.status(httpStatus).json(body);
        } catch (error) {
            next(error);
        }
    }

    static async getHistory(req: Request, res: Response, next: NextFunction) {
        try {
            const { id } = req.params;
            const user = (req as any).user;

            const history = await OrderService.getOrderHistory(id, user.id, user.role);

            res.status(200).json({
                success: true,
                data: history,
            });
        } catch (error) {
            next(error);
        }
    }
    static async updateItemStatus(req: Request, res: Response, next: NextFunction) {
        try {
            const { id: orderId, itemId } = req.params;
            const user = (req as any).user;
            const { status, trackingNumber, trackingCarrier, shippingMethod, deliveryReference, otp } = req.body;

            const updatedItem = await OrderService.updateItemStatus(orderId, itemId, user.id, user.role, {
                status,
                trackingNumber,
                trackingCarrier,
                shippingMethod,
                deliveryReference,
                otp
            });

            res.status(200).json({
                success: true,
                message: 'Item status updated successfully',
                data: redactDeliveryOtp(updatedItem)
            });
        } catch (error) {
            if (OrderController.sendStatusUpdateError(res, error)) return;
            next(error);
        }
    }
}
