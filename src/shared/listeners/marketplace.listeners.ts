import { marketplaceEmitter, MARKETPLACE_EVENTS, OrderStatusChangedEvent } from '../util/events';
import { prisma } from '../../infra/database/client';
import { OrderStatus } from '../../shared/types/enums';

export const registerMarketplaceListeners = () => {
    console.log('[MarketplaceListeners] Initializing listeners...');

    // 1. Handle Order Status Changes
    marketplaceEmitter.on(MARKETPLACE_EVENTS.ORDER_STATUS_CHANGED, async (event: OrderStatusChangedEvent) => {
        const { orderId, newStatus } = event;

        try {
            // A. Shipped: sellers use their own courier or deliver it themselves. The seller's
            // carrier and tracking number (or self-delivery reference) are required and stored by
            // OrderService.updateOrderStatus; nothing is generated or assigned here.

            // B. Out for Delivery: the delivery OTP is generated in the same transaction as the
            // status change (OrderService.updateOrderStatus) and shown only to the customer.

            // C. Delivered: Perform final financial settlement (simulation)
            if (newStatus === OrderStatus.DELIVERED) {
                // We could trigger payout eligibility logic here
                console.log(`[MarketplaceListeners] Order ${orderId} delivered. Settlement cycle initiated.`);
            }

        } catch (error) {
            console.error(`[MarketplaceListeners] Error handling status change for order ${orderId}:`, error);
        }
    });

    // 2. Handle Admin Actions for Audit Logs
    marketplaceEmitter.on(MARKETPLACE_EVENTS.ADMIN_ACTION_PERFORMED, async (data: any) => {
        try {
            await prisma.auditLog.create({
                data: {
                    performedBy: data.adminId,
                    performerRole: data.role,
                    action: data.action,
                    entity: data.entity,
                    entityId: data.entityId,
                    changes: JSON.stringify(data.changes),
                    reason: data.reason,
                    ipAddress: data.ip
                }
            });
            console.log(`[MarketplaceListeners] Logged admin action: ${data.action} on ${data.entity}`);
        } catch (error) {
            console.error('[MarketplaceListeners] Failed to log admin action:', error);
        }
    });
};
