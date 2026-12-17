/**
 * Shipment details a seller must record before an order can be marked SHIPPED.
 *
 * Sellers choose their own courier or deliver the order themselves; Pravokha never assigns a
 * courier or invents a tracking number. Courier shipments need the courier's name and its
 * tracking/AWB number; self-deliveries need a reference describing how the order is delivered.
 */

export const SELF_DELIVERY_CARRIER = 'Self delivery';

export type ShippingMethod = 'COURIER' | 'SELF_DELIVERY';

export interface ShipmentInput {
    shippingMethod?: unknown;
    trackingCarrier?: unknown;
    trackingNumber?: unknown;
    deliveryReference?: unknown;
}

export interface ShipmentDetails {
    method: ShippingMethod;
    /** Stored in Order.trackingCarrier */
    carrier: string;
    /** Stored in Order.trackingNumber: the courier tracking number or the self-delivery reference */
    reference: string;
}

/** Thrown for missing or unusable shipment details (reported as 400) */
export class ShipmentDetailsError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'ShipmentDetailsError';
    }
}

// Values that do not identify a courier or a delivery
const PLACEHOLDERS = new Set([
    'other', 'others', 'na', 'n/a', 'none', 'nil', 'null', 'unknown', 'test', 'tbd', 'courier',
    'self', 'self delivery', 'self-delivery', 'selfdelivery', 'delivery', 'delivered', 'pending'
]);

const collapse = (value: unknown) => (typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '');
const isPlaceholder = (value: string) => PLACEHOLDERS.has(value.toLowerCase()) || /^(.)\1*$/.test(value.replace(/[\s\-\/]/g, ''));

export function normalizeShippingMethod(method: unknown): ShippingMethod | null {
    if (method === undefined || method === null || method === '') return 'COURIER';
    if (typeof method !== 'string') return null;
    const value = method.trim().toUpperCase().replace(/[\s-]/g, '_');
    if (value === 'COURIER') return 'COURIER';
    if (value === 'SELF_DELIVERY' || value === 'SELF') return 'SELF_DELIVERY';
    return null;
}

/** Validates the seller's shipment details; throws ShipmentDetailsError with a message for the seller */
export function parseShipmentDetails(input: ShipmentInput): ShipmentDetails {
    const method = normalizeShippingMethod(input.shippingMethod);
    if (!method) {
        throw new ShipmentDetailsError('Invalid shipment details: choose courier shipping or self delivery');
    }

    if (method === 'SELF_DELIVERY') {
        const reference = collapse(input.deliveryReference ?? input.trackingNumber);
        if (!reference) {
            throw new ShipmentDetailsError('Required field missing: a delivery reference is required for self delivery (for example who is delivering it and how)');
        }
        if (reference.length < 8 || reference.length > 120 || (reference.match(/[A-Za-z0-9]/g) || []).length < 5 || isPlaceholder(reference)) {
            throw new ShipmentDetailsError('Invalid shipment details: enter a meaningful self-delivery reference (8-120 characters, for example the delivery person and vehicle or a delivery note number)');
        }
        return { method, carrier: SELF_DELIVERY_CARRIER, reference };
    }

    const carrier = collapse(input.trackingCarrier);
    const trackingNumber = collapse(input.trackingNumber);
    if (!carrier || !trackingNumber) {
        throw new ShipmentDetailsError('Required field missing: the courier name and tracking number are required to mark the order as shipped');
    }
    if (carrier.length < 2 || carrier.length > 60 || !/[A-Za-z]/.test(carrier) || isPlaceholder(carrier)) {
        throw new ShipmentDetailsError("Invalid shipment details: enter the courier's actual name");
    }
    if (trackingNumber.length < 4 || trackingNumber.length > 40 || !/^[A-Za-z0-9][A-Za-z0-9\-\/ ]*[A-Za-z0-9]$/.test(trackingNumber) ||
        !/[0-9]/.test(trackingNumber) || isPlaceholder(trackingNumber)) {
        throw new ShipmentDetailsError("Invalid shipment details: enter the courier's tracking (AWB) number (4-40 letters or digits)");
    }
    return { method, carrier, reference: trackingNumber };
}

/** True if any shipment field was supplied */
export function hasShipmentInput(input: ShipmentInput): boolean {
    return [input.shippingMethod, input.trackingCarrier, input.trackingNumber, input.deliveryReference]
        .some(v => v !== undefined && v !== null && v !== '');
}
