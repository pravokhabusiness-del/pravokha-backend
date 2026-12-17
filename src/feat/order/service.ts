import { OrderStatus, PaymentStatus, Role } from '../../shared/domain/types';;
import { prisma } from '../../infra/database/client';
import { ProductService } from '../product/service';
import { RazorpayService, PaymentError } from '../payment/razorpay.service';
import { marketplaceEmitter, MARKETPLACE_EVENTS } from '../../shared/util/events';
import { ShippingService } from '../../services/ShippingService';
import { gstService } from '../tax/gst.service';
import { normalizeRole } from '../../shared/utils/role.utils';
import { generateDeliveryOtp, isDeliveryOtpMatch, isDeliveryOtpExpired, DELIVERY_OTP_TTL_HOURS } from './delivery-otp';
import { normalizeOrderStatus, isAllowedFulfilmentTransition } from './stateMachine';
import { parseShipmentDetails, hasShipmentInput, ShipmentDetails } from './shipment-details';

/** Order.notes is a VARCHAR(191) column */
const SELLER_NOTES_MAX_LENGTH = 191;

/**
 * Checkout items must each name a product and a whole-number quantity of at least 1. The online
 * checkout passes the request body's items straight through, so without this a zero, fractional
 * or negative quantity would lower the total charged and add stock instead of removing it.
 */
export function assertValidOrderItems(items: unknown): void {
    if (!Array.isArray(items) || items.length === 0) {
        throw Object.assign(new Error('Cart is empty'), { statusCode: 400 });
    }
    for (const item of items) {
        if (!item || typeof item.productId !== 'string' || item.productId.length === 0 ||
            !Number.isInteger(item.quantity) || item.quantity < 1) {
            throw Object.assign(new Error('Each item needs a product and a whole-number quantity of at least 1'), { statusCode: 400 });
        }
    }
}

export class OrderService {
    static async createOrder(data: {
        userId?: string;
        customerName: string;
        customerEmail: string;
        customerPhone: string;
        shippingAddress: string;
        shippingCity: string;
        shippingPincode: string;
        shippingState?: string;
        items: {
            productId: string;
            quantity: number;
            variantId?: string;
            color?: string;
            size?: string;
        }[];
        paymentMethod?: string;
        status?: string;
        paymentStatus?: string;
        paymentIntentId?: string;
        couponCode?: string;
    }) {
        const orderNumberBase = `ORD-${Date.now()}-${Math.random().toString(36).substring(2, 5).toUpperCase()}`;
        const { userId, items } = data;

        assertValidOrderItems(items);


        const shippingAddressJson = {
            address: data.shippingAddress,
            city: data.shippingCity,
            state: data.shippingState || "",
            pincode: data.shippingPincode
        };

        return await prisma.$transaction(async (tx) => {
            const productIds = items.map((i) => i.productId);
            const products = await tx.product.findMany({
                where: { id: { in: productIds } },
                include: { vendor: true, category: true }
            });

            // 1. Group items by Vendor and validate stock
            const vendorGroups = new Map<string, any[]>();
            const sanitizedItemsForDiscount: any[] = [];

            for (const item of items) {
    const product = products.find(p => p.id === item.productId);
    if (!product) {
        throw new Error(`Product ${item.productId} not found`);
    }

    // Validate product
    if (product.status !== "PUBLISHED" && product.status !== "ACTIVE") {
        throw new Error(
            `Product ${product.title} is currently not available for purchase (Status: ${product.status})`
        );
    }

    if (product.isBlocked) {
        throw new Error(`Product ${product.title} is currently blocked`);
    }

    // Global product stock check
    if (product.stock < item.quantity) {
        throw new Error(`Insufficient stock for ${product.title}`);
    }

    // ---------------- Variant & Size ----------------

    if (item.variantId || item.color) {

        const variant = await tx.productVariant.findFirst({
            where: item.variantId
                ? { id: item.variantId }
                : {
                      productId: item.productId,
                      colorName: item.color,
                  },
        });

        if (!variant) {
            throw new Error(`Variant not found for ${product.title}`);
        }

        if (item.size) {

            const sizeStock = await tx.productSize.findFirst({
                where: {
                    variantId: variant.id,
                    size: item.size,
                },
            });

            if (!sizeStock) {
                throw new Error(
                    `Size ${item.size} not found for ${product.title}`
                );
            }

            const sizeResult = await tx.productSize.updateMany({
                where: {
                    id: sizeStock.id,
                    stock: {
                        gte: item.quantity,
                    },
                },
                data: {
                    stock: {
                        decrement: item.quantity,
                    },
                },
            });

            if (sizeResult.count === 0) {
                throw new Error(
                    `Insufficient stock for size ${item.size} of ${product.title}`
                );
            }

            const updatedSize = await tx.productSize.findUnique({
                where: {
                    id: sizeStock.id,
                },
            });

            if (updatedSize?.stock === 0) {

                const { NotificationService } = await import("../notification/service");

                const vendorOwnerId =
                    product.vendor?.ownerId || product.vendorId;

                if (vendorOwnerId) {
                    await NotificationService.createNotification(
                        {
                            userId: vendorOwnerId,
                            title: "Size Out Of Stock ⚠️",
                            message: `Variant "${variant.colorName || "Standard"}" - Size "${item.size}" of your product "${product.title}" is now out of stock.`,
                            type: "alert",
                            link: "/seller/products",
                        },
                        tx
                    ).catch(console.error);
                }

                const admins = await tx.user.findMany({
                    where: {
                        role: {
                            in: ["ADMIN", "SUPER_ADMIN"],
                        },
                    },
                    select: {
                        id: true,
                    },
                });

                for (const admin of admins) {
                    await NotificationService.createNotification(
                        {
                            userId: admin.id,
                            title: "Product Size Out Of Stock ⚠️",
                            message: `Product "${product.title}" (Color: "${variant.colorName || "Standard"}", Size: "${item.size}") is now out of stock.`,
                            type: "alert",
                            link: "/admin/products/manage",
                        },
                        tx
                    ).catch(console.error);
                }
            }
        }
    }

    // ---------------- Discount ----------------

    sanitizedItemsForDiscount.push({
        productId: item.productId,
        quantity: item.quantity,
        price: product.price,
    });

    // ---------------- Vendor ----------------

    const vId = product.vendorId;

    if (!vId) {
        throw new Error(`Product ${product.title} has no vendor assigned`);
    }

    if (!vendorGroups.has(vId)) {
        vendorGroups.set(vId, []);
    }

    vendorGroups.get(vId)!.push({
        item,
        product,
    });

    // ---------------- Product Stock ----------------

    const productResult = await tx.product.updateMany({
        where: {
            id: item.productId,
            stock: {
                gte: item.quantity,
            },
        },
        data: {
            stock: {
                decrement: item.quantity,
            },
        },
    });

    if (productResult.count === 0) {
        throw new Error(
            `Concurrency mismatch: Insufficient global stock for ${product.title}`
        );
    }
}

            // 2. Calculate Combo Discounts
            const { ComboOfferService } = require('../combo-offer/service');
            const { totalDiscount } = await ComboOfferService.calculateComboDiscount(sanitizedItemsForDiscount);

            let couponDiscountAmount = 0;
            let couponIdToIncrement = null;

            if (data.couponCode) {
                try {
                    const { CouponService } = require('../coupon/service');
                    const initialSubTotal = products.reduce((sum, p) => {
                        const item = items.find(i => i.productId === p.id);
                        return sum + p.price * (item?.quantity || 1);
                    }, 0);
                    const subtotalAfterCombo = initialSubTotal - totalDiscount;

                    const validatedCoupon = await CouponService.validateCoupon(data.couponCode, subtotalAfterCombo);
                    couponIdToIncrement = validatedCoupon.id;

                    if (validatedCoupon.type === 'percent') {
                        couponDiscountAmount = Math.round(subtotalAfterCombo * validatedCoupon.value / 100);
                    } else {
                        couponDiscountAmount = validatedCoupon.value;
                    }
                    couponDiscountAmount = Math.min(couponDiscountAmount, subtotalAfterCombo);
                } catch (couponErr: any) {
                    throw new Error(`Coupon error: ${couponErr.message}`);
                }
            }

            // Distribute discount proportionally to the first vendor's order for simplicity
            // In a more complex system, we'd split it per product involved in the combo
            let remainingDiscount = totalDiscount + couponDiscountAmount;

            // 3. Create Orders (Split by Vendor)
            const createdOrders: any[] = [];
            let grandTotal = 0;
            let counter = 1;

            for (const [vId, group] of vendorGroups) {
                const settings = await tx.siteSetting.findUnique({ where: { id: 'primary' } });

                // Calculate subtotal and weighted commission
                let vendorSubtotal = 0;
                let totalPlatformFee = 0;

                for (const g of group) {
                    const itemPrice = g.product.price;
                    const itemQty = g.item.quantity;
                    const itemSubtotal = itemPrice * itemQty;
                    vendorSubtotal += itemSubtotal;

                    // Commission Priority: Product -> Category -> Vendor -> Site Setting -> Default 10
                    const itemCommissionRate = g.product.commissionRate ??
                        g.product.category?.commissionRate ??
                        g.product.vendor?.commissionRate ??
                        settings?.commissionRate ?? 10;

                    totalPlatformFee += (itemSubtotal * itemCommissionRate) / 100;
                }

                // Subtract discount from the first order it can cover
                const orderDiscount = Math.min(vendorSubtotal, remainingDiscount);
                remainingDiscount -= orderDiscount;

                // Adjust platform fee if discount is applied (proportional reduction)
                if (vendorSubtotal > 0 && orderDiscount > 0) {
                    const discountRatio = (vendorSubtotal - orderDiscount) / vendorSubtotal;
                    totalPlatformFee *= discountRatio;
                }

                const adjustedSubtotal = vendorSubtotal - orderDiscount;

                // 4. ENTERPRISE SHIPPING CALCULATION
                // We calculate shipping for THIS vendor's items in the multi-vendor split
                const shippingResult = await ShippingService.calculateShipping(
                    group.map(g => ({
                        productId: g.product.id,
                        quantity: g.item.quantity,
                        sellerId: vId
                    })),
                    data.shippingPincode,
                    data.shippingState,
                    data.paymentMethod === 'COD',
                    false, // Standard by default, can be extended to support express toggle from FE
                    tx
                );

                const baseShippingFee = (settings as any)?.freeShippingThreshold && adjustedSubtotal >= (settings as any).freeShippingThreshold
                    ? 0
                    : shippingResult.totalShippingFee;

                const applicableShipping = baseShippingFee;

                // Collect platform margin if any (future use)
                const platformShippingRevenue = 0;
                const estimatedCourierCost = applicableShipping * 0.8; // Simulation

                // GST Calculation (5% Inclusive)
                const buyerState = data.shippingState || "";
                const sellerState = group[0]?.product?.vendor?.warehouseState || "";

                const gstResult = gstService.calculateGST({
                    amount: adjustedSubtotal,
                    gstRate: 5,
                    sellerState,
                    buyerState,
                    taxInclusive: true
                });

                const vendorTax = gstResult.totalGst;
                const vendorTotal = adjustedSubtotal + applicableShipping;

                // If platform fee should also apply to shipping/tax (depends on policy)
                // In many marketplaces, commission is only on product price.
                // We will keep it on product price (totalPlatformFee calculated above).

                const platformFee = Math.round(totalPlatformFee * 100) / 100;
                const vendorEarnings = vendorTotal - platformFee;

                const order = await tx.order.create({
                    data: {
                        orderNumber: `${orderNumberBase}-${counter++}`,
                        customerId: userId || null,
                        vendorId: vId,
                        totalAmount: vendorTotal,
                        platformFee,
                        vendorEarnings,
                        shippingFee: applicableShipping,
                        taxAmount: vendorTax,
                        cgst: gstResult.cgst,
                        sgst: gstResult.sgst,
                        igst: gstResult.igst,
                        gstAmount: gstResult.totalGst,
                        status: (data.status as OrderStatus) || OrderStatus.PENDING,
                        paymentStatus: (data.paymentStatus as PaymentStatus) || PaymentStatus.UNPAID,
                        paymentMethod: data.paymentMethod || 'COD',
                        customerName: data.customerName,
                        customerEmail: data.customerEmail,
                        customerPhone: data.customerPhone,
                        shippingAddress: JSON.stringify(shippingAddressJson),
                        paymentIntentId: data.paymentIntentId,
                        // Enterprise logistics fields
                        chargeableWeight: shippingResult.breakdown[0].chargeableWeight,
                        appliedZone: shippingResult.breakdown[0].zone,
                        slabCount: Math.ceil(shippingResult.breakdown[0].chargeableWeight / 0.5),
                        codFee: shippingResult.breakdown[0].codFee,
                        remoteSurcharge: shippingResult.breakdown[0].remoteSurcharge,
                        shippingBreakdownJson: JSON.stringify({
  totalShippingFee: shippingResult.totalShippingFee,
  zone: shippingResult.breakdown?.[0]?.zone,
  weight: shippingResult.breakdown?.[0]?.chargeableWeight,
  codFee: shippingResult.breakdown?.[0]?.codFee,
  remoteSurcharge: shippingResult.breakdown?.[0]?.remoteSurcharge
}),
                        platformShippingRevenue,
                        estimatedCourierCost,
                        shippingRateVersion: 'v1',
                        items: {
                            create: group.map(g => ({
                                productId: g.product.id,
                                quantity: g.item.quantity,
                                priceAtPurchase: g.product.price,
                                subtotal: g.product.price * g.item.quantity,
                                variantId: g.item.variantId,
                                color: g.item.color,
                                size: g.item.size
                            }))
                        },
                        statusHistory: {
                            create: {
                                status: (data.status as OrderStatus) || OrderStatus.PENDING,
                                notes: 'Order created'
                            }
                        }
                    } as any,
                    include: { items: true }
                });

                // Track COD transaction for audit/analytics
                if (data.paymentMethod === 'COD') {
                    await RazorpayService.handleCODPayment(order.id, vendorTotal, tx);
                }

                createdOrders.push(order);
                grandTotal += vendorTotal;
            }

            // Payment gateway integration will be added here
            let clientSecret = null;

            // 5. Notifications
            const { NotificationService } = await import('../notification/service');
            for (const order of createdOrders) {
                // Find matching product to get vendor details (ownerId)
                const productWithVendor = products.find(p => p.vendorId === order.vendorId);
                const targetUserId = productWithVendor?.vendor?.ownerId || order.vendorId;

                await NotificationService.createNotification({
                    userId: targetUserId,
                    title: 'New Order Received',
                    message: `You have a new order ${order.orderNumber}. Total: ₹${order.totalAmount}`,
                    type: 'order',
                    link: `/seller/orders/${order.id}`,
                }, tx).catch(e => console.error("Notification failed:", e));
            }

            if (couponIdToIncrement) {
                const { CouponService } = require('../coupon/service');
                await CouponService.incrementUsedCount(couponIdToIncrement, tx);
            }

            return { orders: createdOrders, clientSecret, grandTotal };
        });
    }

    static async getOrderById(id: string, userId: string, role: string) {
        const order = await prisma.order.findUnique({
            where: { id },
            include: {
                vendor: {
                    select: {
                        id: true,
                        storeName: true,
                        slug: true,
                        logoUrl: true,
                        bannerUrl: true,
                        rating: true,
                        reviewCount: true
                    }
                },
                customer: {
                    select: {
                        avatarUrl: true
                    }
                },
                items: {
                    include: {
                        product: {
                            include: {
                                images: true,
                                variants: true
                            }
                        }
                    }
                },
                statusHistory: {
                    orderBy: { createdAt: 'desc' }
                }
            }
        });

        if (!order) return null;

        // Transform product images for each item
        if (order.items) {
            order.items = order.items.map((item: any) => {
                if (item.product) {
                    console.log(`[OrderService] Processing item: ${item.id}, Product: ${item.product?.id}`);
                    console.log(`[OrderService] PRE-TRANSFORM Images:`, JSON.stringify(item.product?.images));

                    item.product = (ProductService as any).transformProduct(item.product);

                    console.log(`[OrderService] POST-TRANSFORM Images:`, JSON.stringify(item.product?.images));
                }
                return item;
            });
        }

        // Access Control (deny by default)
        const normalizedRole = normalizeRole(role);
        if (normalizedRole === Role.ADMIN || normalizedRole === Role.SUPER_ADMIN) return order;
        if (normalizedRole === Role.CUSTOMER) return order.customerId === userId ? order : null;
        if (normalizedRole === Role.SELLER) {
            const vendor = await prisma.vendor.findUnique({ where: { ownerId: userId } });
            return vendor && order.vendorId === vendor.id ? order : null;
        }
        return null;
    }

    /**
     * Base order filter for the caller's role (deny by default).
     * Customers see their own orders, sellers their own vendor's orders and platform admins all orders.
     * Unknown roles and sellers without a vendor get a filter that matches no orders.
     */
    private static async getOrderScope(userId: string, role: string): Promise<any> {
        const normalizedRole = normalizeRole(role);
        if (normalizedRole === Role.ADMIN || normalizedRole === Role.SUPER_ADMIN) return {};
        if (normalizedRole === Role.CUSTOMER) return { customerId: userId };
        if (normalizedRole === Role.SELLER) {
            const vendor = await prisma.vendor.findUnique({ where: { ownerId: userId } });
            if (vendor) return { vendorId: vendor.id };
            console.warn(`[OrderService] Role is SELLER but no vendor found for user ${userId}`);
            return { vendorId: 'non_existent_id' };
        }
        console.warn(`[OrderService] Denying order access for unrecognised role "${role}" (user ${userId})`);
        return { id: 'non_existent_id' };
    }

    static async listOrders(userId: string, role: string, options: {
        page?: number;
        limit?: number;
        status?: string;
        vendorId?: string;
        customerId?: string;
        search?: string;
        after?: string;
        type?: string;
    }) {
        const { page = 1, limit = 10 } = options;
        const skip = (page - 1) * limit;

        const where: any = await this.getOrderScope(userId, role);

        if (options.status) {
            const statusUpper = options.status.toUpperCase();
            // Safer check for valid status
            const validStatuses = Object.keys(OrderStatus);
            if (validStatuses.includes(statusUpper)) {
                where.status = statusUpper as OrderStatus;
            }
        }
        // Administrative filters may only narrow the platform-wide scope; they never widen a customer's or seller's scope
        const isPlatformAdmin = [Role.ADMIN, Role.SUPER_ADMIN].includes(normalizeRole(role) as Role);
        if (isPlatformAdmin && options.vendorId) where.vendorId = options.vendorId;
        if (isPlatformAdmin && options.customerId) where.customerId = options.customerId;

        if (options.search) {
            where.OR = [
                { orderNumber: { contains: options.search } },
                { customerName: { contains: options.search } },
                { customerEmail: { contains: options.search } }
            ];
        }

        try {
            const [orders, total] = await Promise.all([
                prisma.order.findMany({
                    where,
                    skip,
                    take: limit,
                    orderBy: { createdAt: 'desc' },
                    include: {
                        items: {
                            include: {
                                product: {
                                    include: {
                                        images: true,
                                        variants: true
                                    }
                                }
                            }
                        },
                        vendor: {
                            select: {
                                id: true,
                                storeName: true,
                                slug: true,
                                logoUrl: true,
                                bannerUrl: true,
                                rating: true,
                                reviewCount: true
                            }
                        },
                        customer: {
                            select: {
                                avatarUrl: true
                            }
                        }
                    }
                }),
                prisma.order.count({ where })
            ]);

            // Transform product images for each item in each order
            const transformedOrders = orders.map((order: any) => {
                if (order.items) {
                    order.items = order.items.map((item: any) => {
                        if (item.product) {
                            item.product = (ProductService as any).transformProduct(item.product);
                        }
                        return item;
                    });
                }
                return order;
            });

            return { orders: transformedOrders, total };
        } catch (error: any) {
            console.error('[OrderService.listOrders] Error:', error.message);
            throw error;
        }
    }

    static async getOrderStats(userId: string, role: string) {
        const stats: any = {
            totalOrders: 0,
            pendingOrders: 0,
            deliveredOrders: 0,
            totalRevenue: 0
        };

        const where: any = await this.getOrderScope(userId, role);

        stats.totalOrders = await prisma.order.count({ where });
        stats.pendingOrders = await prisma.order.count({ where: { ...where, status: OrderStatus.PENDING } });
        stats.deliveredOrders = await prisma.order.count({ where: { ...where, status: OrderStatus.DELIVERED } });

        const revenueResult = await prisma.order.aggregate({
            where: { ...where, paymentStatus: PaymentStatus.PAID },
            _sum: { totalAmount: true }
        });
        stats.totalRevenue = revenueResult._sum.totalAmount || 0;

        return stats;
    }

    /**
     * Restores the stock an order item consumed at order creation: the product's global
     * stock and, when a size was ordered, the exact ProductSize row (located the same way
     * createOrder located it). Returns a note when the size row no longer exists.
     */
    private static async restoreItemStock(tx: any, item: {
        productId: string;
        quantity: number;
        variantId?: string | null;
        color?: string | null;
        size?: string | null;
    }): Promise<string | null> {
        await tx.product.update({
            where: { id: item.productId },
            data: { stock: { increment: item.quantity } }
        });

        if (!item.size || (!item.variantId && !item.color)) return null;

        const variant = await tx.productVariant.findFirst({
            where: item.variantId
                ? { id: item.variantId }
                : { productId: item.productId, colorName: item.color }
        });
        const sizeRow = variant
            ? await tx.productSize.findFirst({ where: { variantId: variant.id, size: item.size } })
            : null;

        if (!sizeRow) {
            return `Size stock not restored for product ${item.productId} (${item.color || item.variantId || 'variant'} / ${item.size}): variant or size no longer exists`;
        }

        await tx.productSize.update({
            where: { id: sizeRow.id },
            data: { stock: { increment: item.quantity } }
        });
        return null;
    }

    static async cancelOrder(id: string, userId: string, role: string, reason?: string, comments?: string,
        opts: { preAuthorized?: boolean } = {}) {
        const nonCancellableStatuses = [OrderStatus.SHIPPED, OrderStatus.DELIVERED, OrderStatus.CANCELLED, OrderStatus.REFUNDED];

        // 1. Cancel, restock and record refund intent atomically
        const { order, refundAmount } = await prisma.$transaction(async (tx) => {
            const order = await tx.order.findUnique({
                where: { id },
                include: { items: true }
            });

            if (!order) throw new Error('Order not found');

            const isSuperAdmin = role === Role.SUPER_ADMIN;
            const isCustomer = role === Role.CUSTOMER && order.customerId === userId;

            let isVendor = false;
            if (role === Role.SELLER) {
                const vendor = await tx.vendor.findUnique({ where: { ownerId: userId } });
                isVendor = vendor?.id === order.vendorId;
            }

            // preAuthorized: the caller (status-update route) already enforced seller ownership / admin permissions
            if (!opts.preAuthorized && !isSuperAdmin && !isCustomer && !isVendor) {
                throw new Error('Unauthorized');
            }

            if (nonCancellableStatuses.includes(order.status as OrderStatus)) {
                throw new Error(`Cannot cancel order in ${order.status} status`);
            }

            // A refund in flight or awaiting reconciliation must be resolved first,
            // otherwise the remaining balance could be left unrefunded
            if (order.paymentStatus === PaymentStatus.REFUND_PENDING || order.paymentStatus === PaymentStatus.REFUND_FAILED) {
                throw new Error('A refund for this order is in progress or needs reconciliation; resolve it before cancelling');
            }

            const refundable = order.paymentStatus === PaymentStatus.PAID || order.paymentStatus === PaymentStatus.PARTIALLY_REFUNDED;
            const refundAmount = refundable
                ? Math.round((order.totalAmount - (order.refundedAmount || 0)) * 100) / 100
                : 0;

            // Atomic claim: only one concurrent cancellation can succeed, so stock is
            // restored and a refund is requested at most once. The payment status must
            // also be unchanged, so a payment confirmed concurrently is not cancelled
            // without its refund.
            const claimed = await tx.order.updateMany({
                where: { id, status: { notIn: nonCancellableStatuses }, paymentStatus: order.paymentStatus },
                data: {
                    status: OrderStatus.CANCELLED,
                    ...(refundAmount > 0 ? { paymentStatus: PaymentStatus.REFUND_PENDING } : {})
                }
            });
            if (claimed.count !== 1) {
                throw new Error('Order was updated concurrently or can no longer be cancelled; please retry');
            }

            const stockNotes: string[] = [];
            for (const item of order.items) {
                const note = await OrderService.restoreItemStock(tx, item as any);
                if (note) stockNotes.push(note);
            }

            const cancelNote = reason ? `Cancelled: ${reason}${comments ? ` (${comments})` : ''}` : 'Order Cancelled';
            await tx.orderStatusHistory.create({
                data: {
                    orderId: id,
                    status: OrderStatus.CANCELLED,
                    notes: stockNotes.length ? `${cancelNote}. ${stockNotes.join('; ')}` : cancelNote
                }
            });

            return { order, refundAmount };
        });

        // 2. Request the refund outside the DB transaction. The order is already
        //    REFUND_PENDING and stays so until the gateway reports the outcome
        //    (here or via the refund webhook), so every failure below is recoverable.
        if (refundAmount > 0) {
            if (!order.paymentIntentId) {
                try {
                    await RazorpayService.applyRefundOutcome(id, 'failed', {
                        reason: 'No gateway payment reference on order; manual refund required'
                    });
                } catch (persistError: any) {
                    console.error(`[OrderService] Could not record missing payment reference for order ${id}:`, persistError?.message);
                }
            } else {
                await RazorpayService.executeClaimedRefund({
                    orderId: id,
                    paymentIntentId: order.paymentIntentId,
                    amount: refundAmount,
                    reason: reason ? `Order cancelled: ${reason}` : `Order ${order.orderNumber} cancelled by ${role}`
                });
            }
        }

        return await prisma.order.findUnique({
            where: { id },
            include: { items: true }
        });
    }

    static async updateOrderStatus(id: string, newStatus: OrderStatus, options: {
        userId: string;
        role: string;
        trackingNumber?: string;
        trackingCarrier?: string;
        /** COURIER (default) or SELF_DELIVERY; see shipment-details.ts */
        shippingMethod?: string;
        /** Self-delivery reference: who is delivering the order and how */
        deliveryReference?: string;
        packingNotes?: string;
        version?: number;
        /** Delivery OTP the customer gave the courier; required to mark an OTP-protected order DELIVERED */
        otp?: unknown;
    }) {
        // No status at all is a seller-notes save: it must never change the status, delivery
        // dates or status history.
        const notesOnly = newStatus === undefined || newStatus === null || (typeof newStatus === 'string' && newStatus.trim() === '');
        const target = notesOnly ? null : normalizeOrderStatus(newStatus);
        if (!notesOnly && !target) {
            throw new Error('Invalid status transition: unknown order status');
        }
        if (notesOnly && typeof options.packingNotes !== 'string') {
            throw new Error('Required field missing: status');
        }
        const sellerNotes = notesOnly ? (options.packingNotes as string).trim() : null;
        if (sellerNotes !== null && sellerNotes.length > SELLER_NOTES_MAX_LENGTH) {
            throw new Error(`Invalid notes: seller notes can be at most ${SELLER_NOTES_MAX_LENGTH} characters`);
        }

        // A cancellation must never be a bare status change: route it through the established
        // cancellation flow (atomic claim, exact stock restoration, gateway refund rules).
        if (target === OrderStatus.CANCELLED) {
            return await OrderService.cancelViaStatusUpdate(id, options);
        }

        // Side effects (notifications, AWB) are triggered only after the transaction commits
        let statusChangedEvent: any = null;

        const result = await prisma.$transaction(async (tx) => {
            const currentOrder = await tx.order.findUnique({
                where: { id }
            });

            if (!currentOrder) throw new Error('Order not found');

            // 1. Idempotency Check
            if (target && normalizeOrderStatus(currentOrder.status) === target) {
                console.log(`[OrderService] Status update is idempotent for order ${id} (${target})`);
                return currentOrder;
            }

            // Access Control
            if (options.role === Role.SELLER) {
                const vendor = await tx.vendor.findUnique({ where: { ownerId: options.userId } });
                if (!vendor || currentOrder.vendorId !== vendor.id) {
                    throw new Error('Forbidden: You can only update orders for your own vendor');
                }
            } else {
                // For ADMIN/SUPER_ADMIN, check specific permission
                const { PermissionService: PermService } = await import('../auth/permission.service');
                const canManageOrders = await PermService.canPerform(
                    options.userId,
                    options.role as Role,
                    'UPDATE_STATUS',
                    'ORDER',
                    currentOrder.vendorId
                );

                if (!canManageOrders) {
                    throw new Error('Unauthorized: Missing permission to manage orders');
                }
            }

            if (options.version !== undefined && currentOrder.version !== options.version) {
                throw new Error(`Concurrency conflict: Order has been updated (Local: ${options.version}, DB: ${currentOrder.version})`);
            }

            if (sellerNotes !== null) {
                return await tx.order.update({
                    where: { id },
                    data: { notes: sellerNotes || null, version: { increment: 1 } },
                    include: { items: true }
                });
            }
            const nextStatus = target as OrderStatus;

            // An order can only be marked REFUNDED once its refund has been confirmed by the gateway.
            // Refunds themselves must go through the refund/return/cancel flows.
            if (nextStatus === OrderStatus.REFUNDED && currentOrder.paymentStatus !== PaymentStatus.REFUNDED) {
                throw new Error('Invalid status transition: an order can only be marked REFUNDED after its refund is confirmed; use the refund flow');
            }

            // 2. Only the fulfilment steps in FULFILMENT_TRANSITIONS, for every role
            if (nextStatus !== OrderStatus.REFUNDED && !isAllowedFulfilmentTransition(currentOrder.status, nextStatus)) {
                throw new Error(`Invalid status transition: an order cannot move from ${currentOrder.status} to ${nextStatus}`);
            }

            // 3. Shipment details: the seller's own courier and tracking number, or a self-delivery
            // reference. A failed delivery attempt (OUT_FOR_DELIVERY -> SHIPPED) keeps the recorded
            // shipment unless new details are supplied.
            let shipment: ShipmentDetails | null = null;
            if (nextStatus === OrderStatus.SHIPPED) {
                const shipmentInput = {
                    shippingMethod: options.shippingMethod,
                    trackingCarrier: options.trackingCarrier,
                    trackingNumber: options.trackingNumber,
                    deliveryReference: options.deliveryReference
                };
                if (currentOrder.status !== OrderStatus.OUT_FOR_DELIVERY || hasShipmentInput(shipmentInput)) {
                    shipment = parseShipmentDetails(shipmentInput);
                }
            }

            // 4. Delivery Verification (OTP, optional): an order that went out for delivery has an
            // OTP, which only the customer can see; the courier/seller must supply it, before it
            // expires, to complete delivery. Orders without an OTP are confirmed without one.
            if (nextStatus === OrderStatus.DELIVERED && currentOrder.deliveryOtp) {
                const providedOtp = options.otp;
                if (providedOtp === undefined || providedOtp === null || String(providedOtp).trim() === '') {
                    throw new Error('Delivery OTP is required to mark this order as delivered');
                }
                if (isDeliveryOtpExpired(currentOrder.otpExpiresAt)) {
                    throw new Error('The delivery OTP has expired. Move the order back to Shipped, then Out for Delivery, to issue a new OTP');
                }
                if (!isDeliveryOtpMatch(currentOrder.deliveryOtp, providedOtp)) {
                    throw new Error('Invalid delivery verification code (OTP)');
                }
            }

            const updateData: any = {
                status: nextStatus,
                version: { increment: 1 }
            };

            if (shipment) {
                updateData.trackingCarrier = shipment.carrier;
                updateData.trackingNumber = shipment.reference;
            }
            if (nextStatus === OrderStatus.SHIPPED) {
                if (currentOrder.status === OrderStatus.OUT_FOR_DELIVERY) {
                    // Failed attempt: that attempt's OTP is no longer valid; shippedAt stays as recorded
                    updateData.deliveryOtp = null;
                    updateData.otpExpiresAt = null;
                } else {
                    updateData.shippedAt = new Date();
                }
            }
            if (nextStatus === OrderStatus.DELIVERED) {
                updateData.deliveredAt = new Date();
                // The OTP has served its purpose; do not keep it around
                updateData.deliveryOtp = null;
                updateData.otpExpiresAt = null;
            }
            if (nextStatus === OrderStatus.OUT_FOR_DELIVERY) {
                updateData.deliveryOtp = generateDeliveryOtp();
                updateData.otpExpiresAt = new Date(Date.now() + DELIVERY_OTP_TTL_HOURS * 60 * 60 * 1000);
            }

            const defaultNote = shipment
                ? `Shipped via ${shipment.carrier} (${shipment.method === 'SELF_DELIVERY' ? 'reference' : 'tracking'}: ${shipment.reference})`
                : `Status updated to ${nextStatus}`;

            const updatedOrder = await tx.order.update({
                where: { id },
                data: {
                    ...updateData,
                    statusHistory: {
                        create: {
                            status: nextStatus,
                            notes: options.packingNotes || defaultNote
                        }
                    }
                },
                include: { items: true }
            });

            // 3. Event for side effects (AWB, notifications), emitted after commit below
            statusChangedEvent = {
                orderId: updatedOrder.id,
                oldStatus: currentOrder.status,
                newStatus: updatedOrder.status,
                userId: options.userId,
                role: options.role,
                metadata: {
                    trackingNumber: updatedOrder.trackingNumber,
                    trackingCarrier: updatedOrder.trackingCarrier
                }
            };

            return updatedOrder;
        });

        if (statusChangedEvent) {
            marketplaceEmitter.emit(MARKETPLACE_EVENTS.ORDER_STATUS_CHANGED, statusChangedEvent);
        }
        return result;
    }

    /**
     * Handles a status update to CANCELLED (seller/admin status routes) by enforcing the same
     * access rules as a status update, plus the CANCEL_ORDER permission for admins, and then
     * delegating to cancelOrder. Already-cancelled orders are returned unchanged (idempotent).
     */
    private static async cancelViaStatusUpdate(id: string, options: {
        userId: string;
        role: string;
        packingNotes?: string;
        version?: number;
    }) {
        const order = await prisma.order.findUnique({ where: { id } });
        if (!order) throw new Error('Order not found');
        if (order.status === OrderStatus.CANCELLED) return order;

        if (options.role === Role.SELLER) {
            const vendor = await prisma.vendor.findUnique({ where: { ownerId: options.userId } });
            if (!vendor || order.vendorId !== vendor.id) {
                throw new Error('Forbidden: You can only update orders for your own vendor');
            }
        } else {
            const { PermissionService: PermService } = await import('../auth/permission.service');
            const canUpdate = await PermService.canPerform(options.userId, options.role as Role, 'UPDATE_STATUS', 'ORDER', order.vendorId);
            const canCancel = await PermService.canPerform(options.userId, options.role as Role, 'CANCEL_ORDER', 'ORDER', order.vendorId);
            if (!canUpdate || !canCancel) {
                throw new Error('Unauthorized: Missing permission to cancel orders');
            }
        }

        if (options.version !== undefined && order.version !== options.version) {
            throw new Error(`Concurrency conflict: Order has been updated (Local: ${options.version}, DB: ${order.version})`);
        }

        return await OrderService.cancelOrder(
            id,
            options.userId,
            options.role,
            options.packingNotes || `Cancelled by ${options.role} via status update`,
            undefined,
            { preAuthorized: true }
        );
    }

    static async markOrderAsShipped(id: string, data: {
        vendorId: string;
        trackingNumber: string;
        trackingCarrier?: string;
        version?: number;
    }) {
        // Find owner of vendor to get correct userId for updateOrderStatus access check
        const vendor = await prisma.vendor.findUnique({ where: { id: data.vendorId } });
        if (!vendor) throw new Error('Vendor not found');

        return await this.updateOrderStatus(id, OrderStatus.SHIPPED, {
            userId: vendor.ownerId,
            role: Role.SELLER,
            trackingNumber: data.trackingNumber,
            trackingCarrier: data.trackingCarrier,
            version: data.version
        });
    }

    static async getOrderHistory(id: string, userId: string, role: string) {
        const order = await this.getOrderById(id, userId, role);
        if (!order) throw new Error('Order not found or access denied');
        return order.statusHistory;
    }

    static async updateItemStatus(orderId: string, itemId: string, userId: string, role: string, data: any) {
        // In this architecture, status is primarily per-order since orders are already split by vendor
        // But we can update individual item status if we had that field. 
        // For now, let's just update the order status if it's the only item or intended for all.
        // Same rules as the whole-order route (transitions, shipment details, OTP)
        return this.updateOrderStatus(orderId, data.status as OrderStatus, {
            userId,
            role,
            trackingNumber: data.trackingNumber,
            trackingCarrier: data.trackingCarrier,
            shippingMethod: data.shippingMethod,
            deliveryReference: data.deliveryReference,
            otp: data.otp
        });
    }

    static async deleteOrder(id: string, role: Role) {
        // Use PermissionService for granular RBAC
        const { PermissionService: PermService } = await import('../auth/permission.service');
        const canDelete = role === Role.SUPER_ADMIN; // For now, keep SUPER_ADMIN only for deletion

        if (!canDelete) {
            throw new Error('Unauthorized: Only Super Admin can delete orders');
        }

        return await prisma.order.update({
            where: { id },
            data: { deletedAt: new Date() }
        });
    }

    static async restoreOrder(id: string, role: Role) {
        if (role !== Role.SUPER_ADMIN) throw new Error('Unauthorized');
        return await prisma.order.update({
            where: { id },
            data: { deletedAt: null }
        });
    }

    /**
     * Issues a (full or partial) refund for a paid order through the gateway.
     *
     * 1. In a DB transaction: authorise, validate the amount against the remaining
     *    refundable balance, and atomically claim the order into REFUND_PENDING
     *    (concurrent requests cannot both claim it). A full refund also cancels the
     *    order (and optionally restores inventory) here, as before.
     * 2. Outside the transaction: request the refund from Razorpay. The order becomes
     *    REFUNDED / PARTIALLY_REFUNDED only when the gateway reports it processed.
     *
     * Orders without a gateway payment reference are rejected unchanged — a refund is
     * never recorded without a real gateway refund.
     */
    static async refundOrder(id: string, userId: string, role: string, data: {
        amount?: number;
        reason?: string;
        restoreInventory?: boolean;
    }) {
        const reason = data.reason || 'Admin/Vendor processed refund';

        const claim = await prisma.$transaction(async (tx) => {
            const order = await tx.order.findUnique({
                where: { id },
                include: { items: true }
            });
            if (!order) throw new PaymentError(404, 'ORDER_NOT_FOUND', 'Order not found');

            // 1. Authorization - Use PermissionService for granular RBAC
            const { PermissionService: PermService } = await import('../auth/permission.service');
            const canRefund = await PermService.canPerform(
                userId,
                role as Role,
                'ISSUE_REFUND',
                'ORDER',
                order.vendorId
            );

            let isVendor = false;
            if (role === Role.SELLER) {
                const vendor = await tx.vendor.findUnique({ where: { ownerId: userId } });
                isVendor = vendor?.id === order.vendorId;
            }

            if (!canRefund && !isVendor) {
                throw new PaymentError(403, 'FORBIDDEN', 'Unauthorized: You do not have permission to issue refunds');
            }

            // 2. Validation
            if (order.paymentStatus === PaymentStatus.REFUND_PENDING) {
                throw new PaymentError(409, 'REFUND_IN_PROGRESS', 'A refund for this order is already in progress');
            }
            if (order.paymentStatus === PaymentStatus.REFUND_FAILED) {
                throw new PaymentError(409, 'REFUND_NEEDS_RECONCILIATION',
                    'A previous refund for this order failed or is uncertain; reconcile it in the Razorpay Dashboard before refunding again');
            }
            if (order.paymentStatus !== PaymentStatus.PAID && order.paymentStatus !== PaymentStatus.PARTIALLY_REFUNDED) {
                throw new PaymentError(400, 'NOT_REFUNDABLE', 'Can only refund paid orders');
            }
            if (!order.paymentIntentId) {
                throw new PaymentError(409, 'NO_PAYMENT_REFERENCE',
                    'This order has no gateway payment reference; it cannot be refunded automatically. Refund manually and reconcile.');
            }

            const remaining = RazorpayService.remainingRefundable(order);
            const refundAmount = data.amount !== undefined ? Math.round(data.amount * 100) / 100 : remaining;
            if (!(refundAmount > 0)) {
                throw new PaymentError(400, 'INVALID_AMOUNT', 'Refund amount must be greater than zero');
            }
            if (refundAmount > remaining + 0.01) {
                throw new PaymentError(400, 'AMOUNT_EXCEEDS_BALANCE', `Refund amount exceeds remaining balance. Max: ₹${remaining}`);
            }

            const isFullRefund = Math.abs(refundAmount - remaining) < 0.01;
            // Orders record no per-item refund quantities, so inventory can only be restored
            // safely when the whole remaining order is refunded (all items)
            if (data.restoreInventory && !isFullRefund) {
                throw new PaymentError(400, 'PARTIAL_INVENTORY_UNSUPPORTED',
                    'Inventory can only be restored automatically for a full refund. For a partial refund, adjust stock for the returned items manually.');
            }
            const alreadyClosed = order.status === OrderStatus.CANCELLED || order.status === OrderStatus.REFUNDED;
            if (data.restoreInventory && alreadyClosed) {
                throw new PaymentError(409, 'INVENTORY_ALREADY_RESTORED', `Inventory is not restored for an order that is already ${order.status}`);
            }

            // 3. Atomic claim (payment status and refunded amount must be unchanged)
            const claimed = await tx.order.updateMany({
                where: { id, paymentStatus: order.paymentStatus, refundedAmount: order.refundedAmount },
                data: {
                    paymentStatus: PaymentStatus.REFUND_PENDING,
                    ...(isFullRefund && !alreadyClosed ? { status: OrderStatus.CANCELLED } : {})
                }
            });
            if (claimed.count !== 1) {
                throw new PaymentError(409, 'CONCURRENT_UPDATE', 'Order was updated concurrently; please retry');
            }

            const stockNotes: string[] = [];
            if (data.restoreInventory) {
                for (const item of order.items) {
                    const note = await OrderService.restoreItemStock(tx, item as any);
                    if (note) stockNotes.push(note);
                }
            }

            await tx.orderStatusHistory.create({
                data: {
                    orderId: id,
                    status: isFullRefund && !alreadyClosed ? OrderStatus.CANCELLED : order.status,
                    notes: `Refund of ₹${refundAmount.toFixed(2)} requested by ${role}. ${reason}` +
                        (data.restoreInventory ? ' Inventory restored.' : '') +
                        (stockNotes.length ? ` ${stockNotes.join('; ')}` : '')
                }
            });

            return { paymentIntentId: order.paymentIntentId, refundAmount };
        });

        // 4. Gateway call outside the DB transaction
        const refund = await RazorpayService.executeClaimedRefund({
            orderId: id,
            paymentIntentId: claim.paymentIntentId,
            amount: claim.refundAmount,
            reason
        });

        const order = await prisma.order.findUnique({ where: { id }, include: { items: true } });
        return { order, refund };
    }
}
