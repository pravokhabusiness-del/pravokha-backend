
import { z } from 'zod';

export const registerSchema = z.object({
    email: z.string().email('Invalid email format'),
    password: z.string().min(8, 'Password must be at least 8 characters'),
    name: z.string().min(2, 'Name must be at least 2 characters'),
    phoneNumber: z.string()
        .regex(/^[6-9]\d{9}$/, 'Phone number must be a valid 10-digit Indian number')
        .optional(),
});

export const loginSchema = z.object({
    email: z.string().email('Invalid email format'),
    password: z.string().min(1, 'Password is required'),
    // Optional role-specific sign-in page; it can only restrict which roles may sign in
    portal: z.enum(['customer', 'seller', 'admin', 'super-admin']).optional(),
});

// Public seller sign-up: no role field (the server always creates a SELLER with a PENDING store)
export const registerSellerSchema = registerSchema.extend({
    storeName: z.string().trim().min(2, 'Store name must be at least 2 characters').max(100, 'Store name must be at most 100 characters'),
});

export const updateProfileSchema = z.object({
    name: z.string().min(2).optional(),
    phone: z.string().regex(/^\+?[\d\s-]{10,}$/, 'Invalid phone format').optional().nullable(),
    address: z.string().optional().nullable(),
    storeName: z.string().optional().nullable(),
    storeDescription: z.string().optional().nullable(),
});
