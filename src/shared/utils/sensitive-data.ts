/**
 * Redaction of sensitive user and seller data before it leaves the API.
 *
 * - Seller bank account numbers are only ever returned masked (last 4 digits). The one exception
 *   is the audited, SUPER_ADMIN-only payout bank-details endpoint.
 * - Password hashes and password-reset tokens are never returned.
 */

const MASK_CHAR = 'X';

/** "123456789012" -> "XXXXXXXX9012"; short or empty values are fully masked or returned as-is */
export function maskAccountNumber(accountNumber: string | null | undefined): string | null {
    if (accountNumber === null || accountNumber === undefined) return null;
    const value = String(accountNumber).trim();
    if (!value) return '';
    if (value.length <= 4) return MASK_CHAR.repeat(value.length);
    return MASK_CHAR.repeat(value.length - 4) + value.slice(-4);
}

/** Last 4 characters of the account number, or null */
export function accountNumberLast4(accountNumber: string | null | undefined): string | null {
    if (!accountNumber) return null;
    const value = String(accountNumber).trim();
    return value ? value.slice(-4) : null;
}

/**
 * True for a value that is (or looks like) a masked account number, e.g. "XXXXXX1234" or
 * "****1234". Such a value must never be saved over the real account number.
 */
export function isMaskedAccountNumber(value: unknown): boolean {
    return typeof value === 'string' && /[Xx*•]/.test(value) && /^[Xx*•\s-]*[0-9A-Za-z]{0,4}$/.test(value.trim());
}

/** "seller.one@okhdfc" -> "se******@okhdfc"; values without an "@" are fully masked */
export function maskUpiId(upiId: string | null | undefined): string | null {
    if (upiId === null || upiId === undefined) return null;
    const value = String(upiId).trim();
    if (!value) return '';
    const at = value.lastIndexOf('@');
    if (at <= 0) return MASK_CHAR.repeat(value.length);
    const name = value.slice(0, at);
    const shown = name.length > 2 ? name.slice(0, 2) : '';
    return shown + MASK_CHAR.repeat(name.length - shown.length) + value.slice(at);
}

const USER_SECRET_FIELDS = ['password', 'resetToken', 'resetTokenExpires'] as const;

/**
 * Copy of a vendor record with the bank account number masked (and its last 4 digits added), the
 * UPI ID masked, and the private QR file name replaced by whether a QR is on file. The full values
 * are only returned by the payout-details endpoints (the owner's own UPI ID and QR; Super Admin).
 */
export function redactVendor<T>(vendor: T): T {
    if (!vendor || typeof vendor !== 'object') return vendor;
    const v: any = { ...(vendor as any) };
    if ('bankAccountNumber' in v) {
        v.bankAccountLast4 = accountNumberLast4(v.bankAccountNumber);
        v.bankAccountNumber = maskAccountNumber(v.bankAccountNumber);
    }
    if ('upiId' in v) v.upiId = maskUpiId(v.upiId);
    if ('upiQrPath' in v) {
        v.hasUpiQr = typeof v.upiQrPath === 'string' && v.upiQrPath !== '';
        delete v.upiQrPath;
    }
    return v as T;
}

/** Copy of a user record without password/reset-token fields and with its vendor redacted */
export function redactUser<T>(user: T): T {
    if (!user || typeof user !== 'object') return user;
    const u: any = { ...(user as any) };
    for (const field of USER_SECRET_FIELDS) delete u[field];
    if (u.vendor) u.vendor = redactVendor(u.vendor);
    return u as T;
}
