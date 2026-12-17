/**
 * Customer return rules: reasons, the return window, and request validation.
 *
 * Storage note: return_requests.reason and .images are VARCHAR(191). Until a schema change adds
 * dedicated columns, the reason code and description are stored together in `reason` as
 * "<CODE>: <description>", and evidence image paths as a JSON array in `images`.
 */

/** A return can be requested for 24 hours after the persisted delivery timestamp */
export const RETURN_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Delivery timestamps this far in the future (clock skew) are treated as "just delivered" */
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;

export const RETURN_REASONS = {
    DAMAGED: 'Product damaged',
    DEFECTIVE: 'Defective or not working',
    WRONG_ITEM: 'Wrong product received',
    WRONG_SIZE: 'Wrong size or fit',
    NOT_AS_DESCRIBED: 'Product differs from description or images',
    MISSING_PARTS: 'Missing parts or items',
    QUALITY_ISSUE: 'Quality issue',
    OTHER: 'Other'
} as const;

export type ReturnReasonCode = keyof typeof RETURN_REASONS;

export const DESCRIPTION_MIN_LENGTH = 10;
/** "Other" must be explained in more detail */
export const OTHER_DESCRIPTION_MIN_LENGTH = 20;
/** Fits "<longest code>: <description>" into the 191-character reason column */
export const DESCRIPTION_MAX_LENGTH = 170;
export const MAX_EVIDENCE_IMAGES = 3;
const STORAGE_COLUMN_LIMIT = 191;

/** Only files produced by the existing /api/uploads endpoint (images only) */
const EVIDENCE_PATH = /^\/uploads\/[A-Za-z0-9_-]+\.(jpe?g|png|webp)$/i;

export class ReturnError extends Error {
    constructor(public statusCode: number, public code: string, message: string) {
        super(message);
        this.name = 'ReturnError';
    }
}

export interface ValidReturnInput {
    reasonCode: ReturnReasonCode;
    description: string;
    images: string[];
}

/** Validates the customer's reason, description and optional evidence (throws ReturnError 400) */
export function validateReturnInput(input: { reasonCode?: unknown; description?: unknown; images?: unknown }): ValidReturnInput {
    const { reasonCode, description, images } = input;

    if (typeof reasonCode !== 'string' || !Object.prototype.hasOwnProperty.call(RETURN_REASONS, reasonCode)) {
        throw new ReturnError(400, 'INVALID_REASON', 'Please select a valid return reason');
    }
    if (typeof description !== 'string') {
        throw new ReturnError(400, 'DESCRIPTION_REQUIRED', 'Please describe the problem with your order');
    }
    // Collapse whitespace and strip control characters before measuring
    const text = description.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    const minLength = reasonCode === 'OTHER' ? OTHER_DESCRIPTION_MIN_LENGTH : DESCRIPTION_MIN_LENGTH;
    if (text.length < minLength) {
        throw new ReturnError(400, 'DESCRIPTION_TOO_SHORT', reasonCode === 'OTHER'
            ? `Please explain your reason in at least ${OTHER_DESCRIPTION_MIN_LENGTH} characters`
            : `Please describe the problem in at least ${DESCRIPTION_MIN_LENGTH} characters`);
    }
    if (text.length > DESCRIPTION_MAX_LENGTH) {
        throw new ReturnError(400, 'DESCRIPTION_TOO_LONG', `The description must be at most ${DESCRIPTION_MAX_LENGTH} characters`);
    }

    let evidence: string[] = [];
    if (images !== undefined && images !== null) {
        if (!Array.isArray(images) || images.length > MAX_EVIDENCE_IMAGES ||
            !images.every(i => typeof i === 'string' && EVIDENCE_PATH.test(i))) {
            throw new ReturnError(400, 'INVALID_EVIDENCE', `Attach up to ${MAX_EVIDENCE_IMAGES} photos uploaded through the return form`);
        }
        evidence = Array.from(new Set(images as string[]));
        if (JSON.stringify(evidence).length > STORAGE_COLUMN_LIMIT) {
            throw new ReturnError(400, 'INVALID_EVIDENCE', 'Too many or too long photo references');
        }
    }

    return { reasonCode: reasonCode as ReturnReasonCode, description: text, images: evidence };
}

/**
 * Checks the 24-hour return window against the persisted delivery timestamp (server clock).
 * Throws ReturnError when the timestamp is missing/invalid or the window has closed.
 */
export function assertWithinReturnWindow(deliveredAt: unknown, now: Date = new Date()): { deadline: Date } {
    const delivered = deliveredAt instanceof Date ? deliveredAt : (typeof deliveredAt === 'string' ? new Date(deliveredAt) : null);
    if (!delivered || Number.isNaN(delivered.getTime()) || delivered.getTime() > now.getTime() + MAX_CLOCK_SKEW_MS) {
        throw new ReturnError(422, 'DELIVERY_DATE_UNKNOWN',
            'We could not confirm when this order was delivered, so a return cannot be requested online. Please contact support.');
    }
    const deadline = new Date(delivered.getTime() + RETURN_WINDOW_MS);
    if (now.getTime() >= deadline.getTime()) {
        throw new ReturnError(422, 'RETURN_WINDOW_CLOSED', 'The 24-hour return window for this order has closed');
    }
    return { deadline };
}

export function encodeReason(reasonCode: ReturnReasonCode, description: string): string {
    return `${reasonCode}: ${description}`;
}

/** Splits a stored reason into code and description (older free-text reasons map to OTHER) */
export function decodeReason(stored: string | null | undefined): { reasonCode: ReturnReasonCode; reasonLabel: string; description: string } {
    const value = stored || '';
    const match = /^([A-Z_]+): ([\s\S]*)$/.exec(value);
    if (match && Object.prototype.hasOwnProperty.call(RETURN_REASONS, match[1])) {
        const code = match[1] as ReturnReasonCode;
        return { reasonCode: code, reasonLabel: RETURN_REASONS[code], description: match[2] };
    }
    return { reasonCode: 'OTHER', reasonLabel: RETURN_REASONS.OTHER, description: value };
}

export function parseEvidence(stored: string | null | undefined): string[] {
    if (!stored) return [];
    try {
        const parsed = JSON.parse(stored);
        return Array.isArray(parsed) ? parsed.filter((i: unknown) => typeof i === 'string') : [];
    } catch {
        return [];
    }
}
