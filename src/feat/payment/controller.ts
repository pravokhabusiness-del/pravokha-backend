import { Request, Response } from 'express';
import { prisma } from '../../infra/database/client';
import { asyncHandler } from '../../utils/asyncHandler';
import { isAdmin, isSeller } from '../../shared/utils/role.utils';
import { Role } from '../../shared/domain/types';
import { PaymentStatus, OrderStatus, TransactionStatus } from '../../shared/domain/types';;
import { RazorpayService, PaymentError } from './razorpay.service';
import { OrderService, assertValidOrderItems } from '../order/service';
import { verifyRazorpaySignature } from '../../infra/payment/razorpay';
import { ShippingService } from '../../services/ShippingService';
import { redactDeliveryOtp } from '../order/delivery-otp';
import { PermissionService } from '../auth/permission.service';

export class PaymentController {
    static listPaymentMethods = asyncHandler(async (req: Request, res: Response) => {
        const user = (req as any).user;
        const methods = await prisma.paymentMethod.findMany({
            where: { userId: user.id },
            orderBy: [
                { isDefault: 'desc' },
                { createdAt: 'desc' }
            ]
        });

        res.json({ success: true, paymentMethods: methods });
    });

    static addPaymentMethod = asyncHandler(async (req: Request, res: Response) => {
        const user = (req as any).user;
        const { cardLast4, cardBrand, cardExpMonth, cardExpYear, cardHolderName, isDefault, type, label, details } = req.body;

        const method = await prisma.$transaction(async (tx) => {
            if (isDefault) {
                await tx.paymentMethod.updateMany({ where: { userId: user.id }, data: { isDefault: false } });
            }
            return tx.paymentMethod.create({
                data: {
                    userId: user.id,
                    cardLast4,
                    cardBrand,
                    cardExpMonth,
                    cardExpYear,
                    cardHolderName,
                    isDefault: isDefault || false,
                    type: type || 'card',
                    label: label || 'Personal',
                    details: details || {}
                }
            });
        });
        res.status(201).json({ success: true, paymentMethod: method });
    });

    static deletePaymentMethod = asyncHandler(async (req: Request, res: Response) => {
        const { id } = req.params;
        const user = (req as any).user;
        await prisma.paymentMethod.delete({ where: { id, userId: user.id } });
        res.json({ success: true, message: 'Payment method removed' });
    });

    static createPaymentIntent = asyncHandler(async (req: Request, res: Response) => {
        const user = (req as any).user;
        const { items, shippingAddress, couponCode } = req.body;

        if (!items || items.length === 0) {
            return res.status(400).json({ success: false, message: 'Cart is empty' });
        }
        // Before shipping is calculated or anything is written
        try {
            assertValidOrderItems(items);
        } catch (error: any) {
            return res.status(400).json({ success: false, message: error.message });
        }

        // Security: Check if user is suspended
        if (typeof user?.status === 'string' && user.status.toLowerCase() === 'suspended') {
            return res.status(403).json({
                success: false,
                message: 'Your account is under compliance review and cannot perform new transactions.'
            });
        }

        // Fetch dynamic settings from database
        const settings = await prisma.siteSetting.findUnique({ where: { id: 'primary' } });
        const taxRate = settings?.taxRate || 18;

        const pincode = shippingAddress?.pincode;
        if (!pincode) {
            return res.status(400).json({ success: false, message: 'Shipping pincode is required' });
        }

        // 1. Calculate Shipping Fee upfront (multi-vendor aware)
        const shippingResult = await ShippingService.calculateShipping(
            items.map((i: any) => ({
                productId: i.productId,
                quantity: i.quantity,
                sellerId: i.sellerId
            })),
            pincode,
            shippingAddress.state,
            false, // Online payment intent
            false
        );

        const baseShippingFee = (settings as any)?.freeShippingThreshold && items.reduce((s: number, i: any) => s + (i.price * i.quantity), 0) >= (settings as any).freeShippingThreshold
            ? 0
            : shippingResult.totalShippingFee;

        const applicableShipping = baseShippingFee;

        const { orders, grandTotal } = await OrderService.createOrder({
            userId: user?.id,
            customerName: shippingAddress.name,
            customerEmail: shippingAddress.email,
            customerPhone: shippingAddress.phone,
            shippingAddress: shippingAddress.address,
            shippingCity: shippingAddress.city,
            shippingPincode: shippingAddress.pincode,
            shippingState: shippingAddress.state,
            items: items.map((i: any) => ({
                productId: i.productId,
                quantity: i.quantity,
                variantId: i.variantId,
                color: i.color,
                size: i.size
            })),
            paymentMethod: 'online',
            paymentStatus: PaymentStatus.UNPAID,
            status: OrderStatus.PENDING,
            couponCode: couponCode || undefined
        });

        const razorpayOrder = await RazorpayService.createRazorpayOrder(orders[0].id, grandTotal);

        // Link other orders in metadata for reconciliation
        if (orders.length > 1) {
            await prisma.paymentTransaction.update({
                where: { razorpayOrderId: razorpayOrder.id },
                data: {
                    metadata: JSON.stringify({
                        otherOrderIds: orders.slice(1).map((o: any) => o.id),
                        itemsCount: items.length
                    })
                }
            });
        }

        res.json({
            success: true,
            data: {
                razorpayOrderId: razorpayOrder.id,
                amount: razorpayOrder.amount,
                currency: razorpayOrder.currency,
                orderId: orders[0]?.id,
                orderNumber: orders[0]?.orderNumber,
                orders: orders.map((o: any) => ({ id: o.id, orderNumber: o.orderNumber })),
                totalAmount: grandTotal,
                shipping: applicableShipping,
                tax: orders.reduce((sum: number, o: any) => sum + (o.taxAmount || 0), 0)
            }
        });
    });

    static verifyPayment = asyncHandler(async (req: Request, res: Response) => {
        const user = (req as any).user;
        const { orderId, razorpayOrderId, razorpayPaymentId, razorpaySignature } = req.body;

        const isNonEmptyString = (v: unknown) => typeof v === 'string' && v.length > 0;
        if (!isNonEmptyString(razorpayOrderId) || !isNonEmptyString(razorpayPaymentId) || !isNonEmptyString(razorpaySignature)) {
            return res.status(400).json({ success: false, message: 'Missing required payment verification details' });
        }
        if (orderId !== undefined && !isNonEmptyString(orderId)) {
            return res.status(400).json({ success: false, message: 'Invalid order reference' });
        }

        const isValid = verifyRazorpaySignature(razorpayOrderId, razorpayPaymentId, razorpaySignature);

        if (!isValid) {
            // Record the failure only on this customer's own, still-unsettled transaction
            try {
                await prisma.paymentTransaction.updateMany({
                    where: {
                        razorpayOrderId,
                        status: { in: [TransactionStatus.CREATED, TransactionStatus.PENDING] },
                        order: { customerId: user.id }
                    },
                    data: {
                        status: TransactionStatus.FAILED,
                        failureReason: 'Signature verification failed'
                    }
                });
            } catch (e) {
                console.warn('[PaymentController] Could not record failed transaction status:', e);
            }
            return res.status(400).json({ success: false, message: 'Invalid payment signature verification' });
        }

        try {
            // Orders are derived from the stored transaction; the client orderId is only cross-checked
            const result = await RazorpayService.confirmPayment({
                razorpayOrderId,
                razorpayPaymentId,
                razorpaySignature,
                expectedCustomerId: user.id,
                requestedOrderId: orderId,
                verifyCapture: true
            });

            return res.json({ success: true, data: result });
        } catch (error: any) {
            if (error instanceof PaymentError && error.code === 'PAYMENT_NOT_CAPTURED') {
                // Not an error and not a confirmation: the webhook confirms the order after capture
                return res.status(202).json({ success: false, pending: true, message: error.message, code: error.code });
            }
            if (error instanceof PaymentError) {
                console.warn(`[PaymentController] Payment verification rejected (${error.code}) for ${razorpayOrderId}`);
                return res.status(error.statusCode).json({ success: false, message: error.message, code: error.code });
            }
            console.error('[PaymentController] Error completing payment verification:', error.message);
            return res.status(500).json({
                success: false,
                message: 'Payment verification failed'
            });
        }
    });

    static refundOrder = asyncHandler(async (req: Request, res: Response) => {
        const { orderId } = req.params;
        const { amount, reason } = req.body;
        const user = (req as any).user;

        if (user.role !== Role.SUPER_ADMIN) {
            return res.status(403).json({ success: false, message: 'Unauthorized' });
        }

        const parsedAmount = amount !== undefined && amount !== null && amount !== '' ? Number(amount) : undefined;
        if (parsedAmount !== undefined && !Number.isFinite(parsedAmount)) {
            return res.status(400).json({ success: false, message: 'Invalid refund amount' });
        }

        // Delegates to the gateway-backed refund flow: validates the remaining balance, claims the
        // order atomically, calls Razorpay outside any DB transaction, and only records the refund
        // as done when the gateway reports it processed. (Previously this only updated the database.)
        try {
            const { order, refund } = await OrderService.refundOrder(orderId, user.id, user.role, {
                amount: parsedAmount,
                reason: reason || 'Admin initiated refund'
            });
            const safeOrder = redactDeliveryOtp(order);
            const { httpStatus, body } = RazorpayService.refundHttpResponse(refund, safeOrder);
            return res.status(httpStatus).json({ ...body, order: safeOrder });
        } catch (error: any) {
            if (error instanceof PaymentError) {
                return res.status(error.statusCode).json({ success: false, message: error.message, code: error.code });
            }
            throw error;
        }
    });

    /**
     * Confirms that the cash for a delivered Cash-on-Delivery order was collected (ADMIN with the
     * financial-management permission, or SUPER_ADMIN). The order and its COD transaction become
     * PAID for the stored order total; any amount in the request is ignored. Repeating it is safe.
     */
    static collectCodPayment = asyncHandler(async (req: Request, res: Response) => {
        const user = (req as any).user;
        const canCollect = await PermissionService.canPerform(user.id, user.role, 'CONFIRM_COD_COLLECTION', 'ORDER');
        if (!canCollect) {
            return res.status(403).json({ success: false, code: 'FORBIDDEN', message: 'You do not have permission to record Cash on Delivery collections' });
        }

        try {
            const { alreadyCollected, order } = await RazorpayService.confirmCodCollection(req.params.orderId, {
                id: user.id, role: user.role, email: user.email, ipAddress: req.ip, userAgent: req.get('user-agent')
            });
            return res.json({
                success: true,
                alreadyCollected,
                message: alreadyCollected ? 'Cash on Delivery payment was already recorded as collected' : 'Cash on Delivery payment recorded as collected',
                data: redactDeliveryOtp(order)
            });
        } catch (error: any) {
            if (error instanceof PaymentError) {
                return res.status(error.statusCode).json({ success: false, message: error.message, code: error.code });
            }
            throw error;
        }
    });

    static getPaymentStatus = asyncHandler(async (req: Request, res: Response) => {
        const { orderId } = req.params;
        const user = (req as any).user;

        const order = await prisma.order.findFirst({
            where: {
                OR: [
                    { id: orderId },
                    { orderNumber: orderId }
                ]
            },
            include: { items: { include: { product: true } } }
        });

        // Visible to the ordering customer, platform admins, and the seller who owns the order
        let allowed = !!order && (order.customerId === user.id || isAdmin(user.role));
        if (order && !allowed && isSeller(user.role)) {
            const vendor = await prisma.vendor.findUnique({ where: { ownerId: user.id } });
            allowed = !!vendor && vendor.id === order.vendorId;
        }
        if (!order || !allowed) {
            return res.status(404).json({ success: false, message: 'Order not found' });
        }

        // Sellers only ever see their own order; the customer and admins see the whole checkout
        const canSeeWholeCheckout = order.customerId === user.id || isAdmin(user.role);
        const checkout = await PaymentController.resolveCheckoutGroup(order, canSeeWholeCheckout);

        res.json({
            success: true,
            orderNumber: order.orderNumber,
            paymentStatus: order.paymentStatus,
            paymentMethod: order.paymentMethod,
            totalAmount: order.totalAmount,
            paidAt: order.paidAt,
            refundedAt: order.refundedAt,
            refundedAmount: order.refundedAmount,
            checkout
        });
    });

    /**
     * The seller orders created together by one checkout and paid by one Razorpay payment.
     * The group comes only from the stored PaymentTransaction (primary order + metadata.otherOrderIds,
     * the same linkage used by payment verification) and is limited to the same customer.
     * Orders without such a transaction (e.g. COD) form a group of one.
     */
    private static async resolveCheckoutGroup(
        order: { id: string; orderNumber: string; customerId: string | null; totalAmount: number; paymentStatus: string },
        includeSiblings: boolean
    ) {
        const single = {
            orderCount: 1,
            totalAmount: order.totalAmount,
            paymentAmount: null as number | null,
            orders: [{ orderNumber: order.orderNumber, totalAmount: order.totalAmount, paymentStatus: order.paymentStatus }]
        };
        if (!includeSiblings) return single;

        // Primary order holds the transaction; a secondary order is listed in its metadata
        const transaction =
            await prisma.paymentTransaction.findFirst({
                where: { orderId: order.id, razorpayOrderId: { not: null } },
                orderBy: { createdAt: 'desc' }
            }) ||
            await prisma.paymentTransaction.findFirst({
                where: { razorpayOrderId: { not: null }, metadata: { contains: order.id } },
                orderBy: { createdAt: 'desc' }
            });
        if (!transaction) return single;

        const linkedIds = RazorpayService.getLinkedOrderIds(transaction);
        if (!linkedIds.includes(order.id)) return single; // substring match without a real link

        const linkedOrders = await prisma.order.findMany({
            where: { id: { in: linkedIds }, customerId: order.customerId },
            select: { id: true, orderNumber: true, totalAmount: true, paymentStatus: true }
        });
        // Keep checkout order (primary first)
        const ordered = linkedIds
            .map(id => linkedOrders.find(o => o.id === id))
            .filter((o): o is NonNullable<typeof o> => !!o);
        if (ordered.length === 0) return { ...single, paymentAmount: transaction.amount };

        const totalAmount = Math.round(ordered.reduce((sum, o) => sum + (o.totalAmount || 0), 0) * 100) / 100;
        return {
            orderCount: ordered.length,
            totalAmount,
            // What was charged through Razorpay for this checkout (equals totalAmount for consistent data)
            paymentAmount: transaction.amount,
            orders: ordered.map(o => ({ orderNumber: o.orderNumber, totalAmount: o.totalAmount, paymentStatus: o.paymentStatus }))
        };
    }

    static getPublicSettings = asyncHandler(async (req: Request, res: Response) => {
        const settings = await prisma.siteSetting.findUnique({ where: { id: 'primary' } });
        res.json({
            success: true,
            settings: {
                taxRate: settings?.taxRate || 18,
                shippingFee: settings?.defaultShippingFee || 99,
                freeShippingThreshold: (settings as any)?.freeShippingThreshold || 1000,
                storeName: settings?.storeName || 'Pravokha'
            }
        });
    });
}
