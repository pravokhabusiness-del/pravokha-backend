import crypto from 'crypto';
import { OrderStatus, Role } from '../../shared/domain/types';
import { normalizeRole } from '../../shared/utils/role.utils';

/** Delivery OTPs stay valid for 24 hours; an expired OTP cannot confirm delivery */
export const DELIVERY_OTP_TTL_HOURS = 24;

/** An OTP with no recorded expiry is treated as expired (every generated OTP records one) */
export function isDeliveryOtpExpired(otpExpiresAt: Date | string | null | undefined, now: Date = new Date()): boolean {
    if (!otpExpiresAt) return true;
    const expires = new Date(otpExpiresAt).getTime();
    return !Number.isFinite(expires) || expires <= now.getTime();
}

/** A 6-digit delivery OTP from a cryptographically secure source */
export function generateDeliveryOtp(): string {
    return crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
}

/** Constant-time comparison of the stored OTP with the one supplied at delivery */
export function isDeliveryOtpMatch(expected: string, provided: unknown): boolean {
    if (typeof provided !== 'string' && typeof provided !== 'number') return false;
    const a = Buffer.from(String(expected));
    const b = Buffer.from(String(provided).trim());
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Removes the delivery OTP from an order before it leaves the API. Only the customer who owns
 * the order may see it, and only while the order is OUT_FOR_DELIVERY (they give it to the courier).
 * Sellers and admins must never see it, otherwise they could confirm delivery themselves.
 */
export function redactDeliveryOtp<T>(order: T, viewer?: { userId: string; role: string }): T {
    if (!order || typeof order !== 'object') return order;
    const { deliveryOtp, otpExpiresAt, ...rest } = order as any;
    if (deliveryOtp === undefined && otpExpiresAt === undefined) return order;

    const isOwningCustomer = !!viewer &&
        normalizeRole(viewer.role) === Role.CUSTOMER &&
        (order as any).customerId === viewer.userId;
    const isOutForDelivery = String((order as any).status).toUpperCase() === OrderStatus.OUT_FOR_DELIVERY;

    if (isOwningCustomer && isOutForDelivery && deliveryOtp) {
        return { ...rest, deliveryOtp, otpExpiresAt } as T;
    }
    return rest as T;
}

/**
 * Removes the seller's private notes (Order.notes) from an order before it is sent to a customer.
 * Sellers and admins keep them.
 */
export function redactSellerNotes<T>(order: T, viewerRole?: string): T {
    if (!order || typeof order !== 'object' || !('notes' in (order as any))) return order;
    if (normalizeRole(viewerRole || '') !== Role.CUSTOMER) return order;
    const { notes, ...rest } = order as any;
    return rest as T;
}
