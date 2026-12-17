import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { prisma } from '../../infra/database/client';
import { config } from '../../core/config/env';
import { User } from '@prisma/client';
import { Role } from '../../shared/domain/types';
import { isAdmin } from '../../shared/utils/role.utils';
import { LoginPortal, assertLoginPortal } from './portal';

export class AuthService {
    static async register(data: { email: string; password: string; name: string; phoneNumber?: string }) {
        const existingUser = await prisma.user.findUnique({ where: { email: data.email } });
        if (existingUser) {
            throw { statusCode: 400, message: 'Email already exists' };
        }

        const hashedPassword = await bcrypt.hash(data.password, 10);

        // SECURITY: Build creation data explicitly. Public registration always creates
        // CUSTOMER accounts; seller/admin roles are granted only via the admin workflow.
        const user = await prisma.user.create({
            data: {
                email: data.email,
                password: hashedPassword,
                name: data.name,
                ...(data.phoneNumber ? { phoneNumber: data.phoneNumber } : {}),
                role: 'CUSTOMER',
            },
        });

        const token = this.generateToken(user as any);
        return { user: { id: user.id, email: user.email, name: user.name, role: user.role }, token };
    }

    static async login(data: Pick<User, 'email' | 'password'>, portal?: LoginPortal | null) {
        const user = await prisma.user.findUnique({ where: { email: data.email } });
        if (!user) {
            console.warn('[AuthService.login] user not found for email', data.email);
            throw { statusCode: 401, message: 'Invalid credentials' };
        }

        if (!user.password) {
            console.warn('[AuthService.login] attempt to login to SSO account', data.email);
            throw { statusCode: 401, message: 'This account uses SSO. Please login with Google.' };
        }

        if (!data.password) {
            console.warn('[AuthService.login] missing password in login request for', data.email);
            throw { statusCode: 400, message: 'Password is required' };
        }

        const isMatch = await bcrypt.compare(data.password as string, user.password as string);
        if (!isMatch) {
            console.warn('[AuthService.login] password mismatch for', data.email);
            throw { statusCode: 401, message: 'Invalid credentials' };
        }

        // Checked after the password, so the status of an account is never revealed without it
        if (user.status?.toLowerCase() === 'deactivated') {
            throw { statusCode: 403, message: 'This account has been deactivated. Contact support to restore it.' };
        }

        // Role-specific sign-in page: refuse (no token) when the account's real role does not belong there
        assertLoginPortal(user, portal);

        const token = this.generateToken(user);
        return { user: { id: user.id, email: user.email, name: user.name, role: user.role }, token };
    }

    /**
     * Public seller sign-up. The role is fixed here as SELLER (never taken from the request) and the
     * store starts PENDING, exactly like a Super Admin promotion: until an administrator approves the
     * seller, their products are forced to DRAFT and payouts are refused. Same password hashing and
     * token as register().
     */
    static async registerSeller(data: { email: string; password: string; name: string; phoneNumber?: string; storeName: string }) {
        const existingUser = await prisma.user.findUnique({ where: { email: data.email } });
        if (existingUser) {
            throw { statusCode: 400, message: 'Email already exists' };
        }

        const storeName = data.storeName.trim().replace(/\s+/g, ' ');
        const slug = storeName.toLowerCase().replace(/[^\w ]+/g, '').trim().replace(/ +/g, '-');
        if (!slug) {
            throw { statusCode: 400, message: 'Store name must contain letters or digits' };
        }
        const taken = await prisma.vendor.findFirst({ where: { OR: [{ storeName }, { slug }] }, select: { id: true } });
        if (taken) {
            throw { statusCode: 400, message: 'This store name is already taken' };
        }

        const hashedPassword = await bcrypt.hash(data.password, 10);

        const user = await prisma.$transaction(async (tx) => {
            const created = await tx.user.create({
                data: {
                    email: data.email,
                    password: hashedPassword,
                    name: data.name,
                    ...(data.phoneNumber ? { phoneNumber: data.phoneNumber } : {}),
                    role: Role.SELLER,
                },
            });
            await tx.vendor.create({
                data: { ownerId: created.id, storeName, slug, status: 'PENDING' },
                select: { id: true }
            });
            return created;
        });

        const token = this.generateToken(user as any);
        return { user: { id: user.id, email: user.email, name: user.name, role: user.role }, token };
    }

    static async googleLogin(googleData: { googleId: string, email: string | null | undefined, name?: string | null, picture?: string | null }, portal?: LoginPortal | null) {
        const { googleId, email, name, picture } = googleData;

        // Google sign-in is offered on the customer page (and the original /auth page) only
        if (portal && portal !== 'customer') {
            throw { statusCode: 400, message: 'Google sign-in is only available on the customer sign-in page' };
        }

        if (!email) {
            throw { statusCode: 400, message: 'Email is required from Google' };
        }

        // 1. Find user by googleId
        let user = await prisma.user.findUnique({ where: { googleId } });

        if (!user) {
            // 2. If not found by googleId, check if email exists
            user = await prisma.user.findUnique({ where: { email } });

            if (user) {
                // SECURITY: Never auto-link Google to privileged accounts
                if (isAdmin(user.role)) {
                    throw { statusCode: 403, message: 'Google sign-in is not available for this account. Please log in with your email and password.' };
                }

                // Link account if email matches
                user = await prisma.user.update({
                    where: { id: user.id },
                    data: { googleId }
                });
            } else {
                // 3. Create new user
                user = await prisma.user.create({
                    data: {
                        email,
                        name: name || email.split('@')[0],
                        googleId,
                        avatarUrl: picture,
                        role: 'CUSTOMER',
                        status: 'active',
                    }
                });
            }
        }

        if (user.status?.toLowerCase() === 'deactivated') {
            throw { statusCode: 403, message: 'This account has been deactivated. Contact support to restore it.' };
        }

        assertLoginPortal(user, portal);

        const token = this.generateToken(user as any);
        return {
            user: {
                id: user.id,
                email: user.email,
                name: user.name,
                role: user.role,
                avatarUrl: user.avatarUrl
            },
            token
        };
    }

    static async changePassword(userId: string, data: { currentPassword: string, newPassword: string }) {
        const user = await prisma.user.findUnique({ where: { id: userId } });
        if (!user || !user.password) {
            throw { statusCode: 404, message: 'User not found or uses SSO' };
        }

        const isMatch = await bcrypt.compare(data.currentPassword, user.password);
        if (!isMatch) {
            throw { statusCode: 401, message: 'Incorrect current password' };
        }

        const hashedPassword = await bcrypt.hash(data.newPassword, 10);
        await prisma.user.update({
            where: { id: userId },
            data: { password: hashedPassword }
        });

        return { success: true };
    }

    static async generateResetToken(email: string) {
        const user = await prisma.user.findUnique({ where: { email } });
        if (!user) {
            // Security Best Practice: Don't reveal if user exists
            return { success: true, message: 'If an account exists, a reset link will be sent.' };
        }

        if (!user.password && user.googleId) {
            return { success: false, message: 'This account uses Google Social Login. Please login via Google.' };
        }

        const crypto = await import('crypto');
        const token = crypto.randomBytes(32).toString('hex');
        const expires = new Date(Date.now() + 3600000); // 1 hour

        await prisma.user.update({
            where: { id: user.id },
            data: {
                resetToken: token,
                resetTokenExpires: expires
            }
        });

        // Audit Log
        const { AuditService } = await import('../../shared/service/audit.service');
        await AuditService.logAction({
            performedBy: user.id,
            performerRole: user.role as Role,
            performerEmail: user.email,
            action: 'PWD_RESET_REQUESTED',
            entity: 'User',
            entityId: user.id,
            reason: 'User requested a password reset link'
        });

        // Send Email
        const { EmailService } = await import('../../shared/service/email.service');
        await EmailService.sendPasswordResetEmail(
            email,
            token,
            user.name || 'User'
        ).catch(e => console.error('[AuthService] Reset email failed:', e));

        return { success: true, message: 'Password reset link sent to your email.' };
    }

    static async resetPassword(data: { token: string, newPassword: string }) {
        const user = await prisma.user.findFirst({
            where: {
                resetToken: data.token,
                resetTokenExpires: { gte: new Date() }
            }
        });

        if (!user) {
            throw { statusCode: 400, message: 'Invalid or expired reset token' };
        }

        const hashedPassword = await bcrypt.hash(data.newPassword, 10);
        await prisma.user.update({
            where: { id: user.id },
            data: {
                password: hashedPassword,
                resetToken: null,
                resetTokenExpires: null
            }
        });

        // Audit Log
        const { AuditService } = await import('../../shared/service/audit.service');
        await AuditService.logAction({
            performedBy: user.id,
            performerRole: user.role as Role,
            performerEmail: user.email,
            action: 'PWD_RESET_SUCCESS',
            entity: 'User',
            entityId: user.id,
            reason: 'User successfully reset their password via token'
        });

        return { success: true, message: 'Password updated successfully' };
    }

    private static generateToken(user: Pick<User, 'id' | 'role'>) {
        return jwt.sign({ id: user.id, role: user.role }, config.jwtSecret, { expiresIn: '1d' });
    }
}
