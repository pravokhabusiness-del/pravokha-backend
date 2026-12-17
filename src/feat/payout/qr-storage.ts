import path from 'path';
import fs from 'fs';
import crypto from 'crypto';

/**
 * Private storage for sellers' UPI QR code images.
 *
 * Files live in <cwd>/private-uploads/payout-qr, which is NOT served by the public /uploads static
 * route (that serves <cwd>/uploads only). They are read back only through authenticated, authorized
 * API endpoints. The database stores only the generated file name, never a path or URL.
 */
const QR_DIR = path.join(process.cwd(), 'private-uploads', 'payout-qr');

/** Generated names only: <vendorId>-<32 hex>.<png|jpg>; anything else is refused before touching disk */
const QR_FILE_NAME = /^[A-Za-z0-9-]{1,64}-[a-f0-9]{32}\.(png|jpg)$/;

export type QrImageType = 'png' | 'jpg';

/** Detects PNG or JPEG from the file's first bytes (its signature), ignoring the declared type */
export function detectQrImageType(buffer: Buffer): QrImageType | null {
    if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
    if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpg';
    return null;
}

export function isValidQrFileName(name: unknown): name is string {
    return typeof name === 'string' && QR_FILE_NAME.test(name);
}

export const QrStorage = {
    /** Writes the image and returns its generated file name */
    async save(vendorId: string, type: QrImageType, data: Buffer): Promise<string> {
        const safeVendor = String(vendorId).replace(/[^A-Za-z0-9-]/g, '').slice(0, 64) || 'vendor';
        const name = `${safeVendor}-${crypto.randomBytes(16).toString('hex')}.${type}`;
        await fs.promises.mkdir(QR_DIR, { recursive: true });
        await fs.promises.writeFile(path.join(QR_DIR, name), data, { flag: 'wx' });
        return name;
    },

    /** Reads a stored image, or null when the name is invalid or the file is gone */
    async read(name: string): Promise<{ data: Buffer; contentType: string } | null> {
        if (!isValidQrFileName(name)) return null;
        try {
            const data = await fs.promises.readFile(path.join(QR_DIR, name));
            return { data, contentType: name.endsWith('.png') ? 'image/png' : 'image/jpeg' };
        } catch (error: any) {
            if (error?.code === 'ENOENT') return null;
            throw error;
        }
    },

    /**
     * Removes a file that was written but never recorded (its database update failed). Files that
     * were recorded are kept, even when replaced later, so earlier submissions stay reviewable.
     */
    async discard(name: string): Promise<void> {
        if (!isValidQrFileName(name)) return;
        await fs.promises.unlink(path.join(QR_DIR, name)).catch(() => undefined);
    }
};
