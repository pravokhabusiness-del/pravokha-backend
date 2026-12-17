import { OrderStatus } from '../../shared/domain/types';

/**
 * Fulfilment status changes allowed through the order status routes (whole-order and item-level),
 * for every role. CANCELLED and REFUNDED are not listed: they go through their own flows
 * (cancelOrder, refunds, returns), which apply their own rules.
 *
 * - DELIVERED can only follow a shipment (SHIPPED or OUT_FOR_DELIVERY), so a seller cannot
 *   jump straight to DELIVERED and start the payout hold early.
 * - DELIVERED is final here, so deliveredAt cannot be reset by moving an order back and forward.
 * - OUT_FOR_DELIVERY -> SHIPPED records a failed delivery attempt and discards that attempt's OTP.
 */
export const FULFILMENT_TRANSITIONS: Record<string, OrderStatus[]> = {
    [OrderStatus.PENDING]: [OrderStatus.CONFIRMED, OrderStatus.PROCESSING],
    [OrderStatus.CONFIRMED]: [OrderStatus.PROCESSING, OrderStatus.PACKED, OrderStatus.SHIPPED],
    [OrderStatus.PROCESSING]: [OrderStatus.PACKED, OrderStatus.SHIPPED, OrderStatus.PENDING],
    [OrderStatus.PACKED]: [OrderStatus.SHIPPED],
    [OrderStatus.SHIPPED]: [OrderStatus.OUT_FOR_DELIVERY, OrderStatus.DELIVERED],
    [OrderStatus.OUT_FOR_DELIVERY]: [OrderStatus.DELIVERED, OrderStatus.SHIPPED],
    [OrderStatus.DELIVERED]: [],
    [OrderStatus.CANCELLED]: [],
    [OrderStatus.REFUNDED]: []
};

/** A known order status (case-insensitive), or null */
export const normalizeOrderStatus = (status: unknown): OrderStatus | null => {
    if (typeof status !== 'string') return null;
    const value = status.trim().toUpperCase();
    return (Object.values(OrderStatus) as string[]).includes(value) ? (value as OrderStatus) : null;
};

export const isAllowedFulfilmentTransition = (from: unknown, to: OrderStatus): boolean => {
    const current = normalizeOrderStatus(from);
    return !!current && (FULFILMENT_TRANSITIONS[current] || []).includes(to);
};
