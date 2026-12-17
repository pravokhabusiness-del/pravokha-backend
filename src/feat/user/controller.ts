import { Request, Response } from 'express';
import { prisma } from '../../infra/database/client';
import { asyncHandler } from '../../utils/asyncHandler';
import { PermissionService } from '../auth/permission.service';
import { AuditService } from '../../shared/service/audit.service';
import { Role, PayoutStatus } from '../../shared/domain/types';
import { redactUser, redactVendor, maskAccountNumber, accountNumberLast4, isMaskedAccountNumber } from '../../shared/utils/sensitive-data';
import { verificationResetFor } from '../payout/details.service';

/** Thrown inside the vendor-settings transaction to return a specific status */
class VendorSettingsError extends Error {
    constructor(public statusCode: number, public code: string, message: string) {
        super(message);
    }
}

export class UserController {
    // 1. Profile Management
    static getMyProfile = asyncHandler(async (req: Request, res: Response) => {
        const user = (req as any).user;
        const userId = user.id;

        const userData = await prisma.user.findUnique({
            where: { id: userId },
            include: {
                vendor: true,
                adminPermission: true
            }
        });

        if (!userData) {
            return res.status(404).json({ success: false, message: 'User not found' });
        }

        // Never returns the password hash, reset token or the full bank account number
        const userResponse = redactUser(userData);

        res.json({
            success: true,
            user: {
                ...userResponse,
                full_name: userData.name,
                avatar_url: userData.avatarUrl || userData.vendor?.logoUrl,
                date_of_birth: userData.dateOfBirth,
                phone: userData.phoneNumber
            }
        });
    });

    // Admin Stats
    static getAdminStats = asyncHandler(async (req: Request, res: Response) => {
        const [superAdmins, staffAdmins, vendors, customers] = await Promise.all([
            prisma.user.count({ where: { role: Role.SUPER_ADMIN } }),
            prisma.user.count({ where: { role: Role.ADMIN } }),
            prisma.user.count({ where: { role: Role.SELLER } }),
            prisma.user.count({ where: { role: Role.CUSTOMER } })
        ]);

        res.json({
            success: true,
            data: {
                total: superAdmins + staffAdmins + vendors + customers,
                superAdmins,
                staffAdmins,
                vendors,
                customers
            }
        });
    });

    static getProfile = asyncHandler(async (req: Request, res: Response) => {
        const { id } = req.params;
        const requester = (req as any).user;

        const user = await prisma.user.findUnique({
            where: { id },
            include: { vendor: true }
        });

        if (!user) {
            return res.status(404).json({ success: false, message: 'User not found' });
        }

        // SECURITY: Check if user has permission to view full profile
        const canViewFullProfile = await PermissionService.canPerform(
            requester.id,
            requester.role,
            'VIEW_USERS',
            'USER'
        );

        if (!canViewFullProfile && requester.id !== user.id) {
            // User without permission viewing another user - strip PII
            return res.json({
                success: true,
                user: {
                    id: user.id,
                    name: user.name,
                    storeName: user.vendor?.storeName,
                    avatarUrl: user.avatarUrl,
                    role: user.role,
                    status: user.status
                }
            });
        }

        // Password hash and reset token removed; bank account number masked
        res.json({ success: true, user: redactUser(user) });
    });

    static updateProfile = asyncHandler(async (req: Request, res: Response) => {
        const user = (req as any).user;
        const userId = user.id;
        const { phone, ...otherData } = req.body;
        const updateData: any = { ...otherData };
        if (phone !== undefined) {
            updateData.phoneNumber = phone;
        }

        try {
            const updatedUser = await prisma.user.update({
                where: { id: userId },
                data: updateData,
            });

            res.json({ success: true, user: redactUser(updatedUser) });
        } catch (error: any) {
            console.error(`[UserController] Prisma Update Error for ${userId}:`, error);
            res.status(500).json({
                success: false,
                message: 'Failed to update user profile',
                error: (error as Error).message,
            });
        }
    });

    // 2. Vendor Settings
    static getVendorSettings = asyncHandler(async (req: Request, res: Response) => {
        const user = (req as any).user;
        const userId = user.id;

        const userData = await prisma.user.findUnique({
            where: { id: userId },
            include: { vendor: true }
        });

        if (!userData || !userData.vendor) {
            return res.status(404).json({ success: false, message: 'Vendor profile not found' });
        }

        const vendor = userData.vendor;

        res.json({
            success: true,
            settings: {
                storeName: vendor.storeName || "",
                storeDescription: vendor.description || "",
                storeLogoUrl: vendor.logoUrl || "",
                storeBannerUrl: vendor.bannerUrl || "",
                gst: vendor.gstNumber || "",
                pan: vendor.panNumber || "",
                // Masked: the full number is never sent back. Saving the masked value leaves it unchanged.
                bankAccount: maskAccountNumber(vendor.bankAccountNumber) || "",
                bankAccountLast4: accountNumberLast4(vendor.bankAccountNumber),
                ifsc: vendor.bankIfscCode || "",
                beneficiaryName: vendor.beneficiaryName || "",
                autoConfirm: vendor.autoConfirm ?? true,
                vacationMode: (vendor as any).vacationMode ?? false,
                returnPolicy: vendor.returnPolicy || "",
                metaTitle: (vendor as any).metaTitle || "",
                metaDescription: (vendor as any).metaDescription || "",
                email: vendor.supportEmail || userData.email,
                supportEmail: vendor.supportEmail || "",
                supportPhone: vendor.supportPhone || "",
                phone: userData.phoneNumber || vendor.supportPhone || "",
                address: vendor.businessAddress || ""
            }
        });
    });

    static updateVendorSettings = asyncHandler(async (req: Request, res: Response) => {
        const user = (req as any).user;
        const userId = user.id;
        const {
            storeName,
            storeDescription,
            storeLogoUrl,
            storeBannerUrl,
            supportEmail,
            supportPhone,
            gstNumber,
            panNumber,
            bankAccountNumber,
            bankIfscCode,
            beneficiaryName,
            bankName,
            businessAddress,
            autoConfirm,
            vacationMode,
            returnPolicy,
            metaTitle,
            metaDescription,
            phone // From frontend for profile phone
        } = req.body;
        const vendorUpdates: any = {};
        const userUpdates: any = {};

        if (storeName !== undefined) vendorUpdates.storeName = storeName;
        if (storeDescription !== undefined) vendorUpdates.description = storeDescription;
        if (storeLogoUrl !== undefined) vendorUpdates.logoUrl = storeLogoUrl;
        if (storeBannerUrl !== undefined) vendorUpdates.bannerUrl = storeBannerUrl;
        if (supportEmail !== undefined) vendorUpdates.supportEmail = supportEmail;
        if (supportPhone !== undefined) vendorUpdates.supportPhone = supportPhone;
        if (gstNumber !== undefined) vendorUpdates.gstNumber = gstNumber;
        if (panNumber !== undefined) vendorUpdates.panNumber = panNumber;
        // Bank details are applied separately below: the masked account number this API returns is
        // never saved over the real one, and real changes are blocked during open payouts and audited.
        const requestedBank: Record<string, string | null> = {};
        if (bankAccountNumber !== undefined && !isMaskedAccountNumber(bankAccountNumber)) requestedBank.bankAccountNumber = bankAccountNumber;
        if (bankIfscCode !== undefined) requestedBank.bankIfscCode = bankIfscCode;
        if (beneficiaryName !== undefined) requestedBank.beneficiaryName = beneficiaryName;
        if (bankName !== undefined) requestedBank.bankName = bankName;
        if (businessAddress !== undefined) vendorUpdates.businessAddress = businessAddress;
        if (autoConfirm !== undefined) vendorUpdates.autoConfirm = autoConfirm;
        if (vacationMode !== undefined) vendorUpdates.vacationMode = vacationMode;
        if (returnPolicy !== undefined) vendorUpdates.returnPolicy = returnPolicy;
        if (metaTitle !== undefined) vendorUpdates.metaTitle = metaTitle;
        if (metaDescription !== undefined) vendorUpdates.metaDescription = metaDescription;

        if (phone !== undefined && phone !== "") {
            userUpdates.phoneNumber = phone;
        } else if (supportPhone !== undefined && supportPhone !== "") {
            userUpdates.phoneNumber = supportPhone;
        }

        try {
            if (vendorUpdates.storeName) {
                vendorUpdates.slug = vendorUpdates.storeName
                    .toLowerCase()
                    .replace(/[^\w ]+/g, '')
                    .replace(/ +/g, '-');
            }

            const result = await prisma.$transaction(async (tx) => {
                // Lock the seller's vendor row first. Payout requests take the same lock, so a bank
                // change and a payout request for this seller cannot interleave.
                await tx.$queryRaw`SELECT id FROM vendors WHERE owner_id = ${userId} FOR UPDATE`;
                const current = await tx.vendor.findUnique({ where: { ownerId: userId } });

                // Only fields whose value actually changes count as a bank-detail change
                const bankChanges: Record<string, { before: string | null; after: string | null }> = {};
                for (const [field, value] of Object.entries(requestedBank)) {
                    const before = ((current as any)?.[field] ?? null) as string | null;
                    const after = value ?? null;
                    if (before !== after) {
                        bankChanges[field] = { before, after };
                        vendorUpdates[field] = after;
                    }
                }

                // Only exception to the payout lock: adding a bank account number or IFSC that is
                // currently empty. A Super Admin can reserve a payout for a seller with no payout
                // details, and it cannot be marked paid until both are on file. Replacing or removing
                // them, and any beneficiaryName/bankName change, stay blocked during an open payout.
                const isBlank = (v: string | null) => typeof v !== 'string' || v.trim() === '';
                const addsMissingPayoutDetail = (field: string, change: { before: string | null; after: string | null }) =>
                    (field === 'bankAccountNumber' || field === 'bankIfscCode') && isBlank(change.before) && !isBlank(change.after);
                const lockedByOpenPayout = Object.entries(bankChanges)
                    .some(([field, change]) => !addsMissingPayoutDetail(field, change));
                if (current && lockedByOpenPayout) {
                    const openPayout = await tx.payout.findFirst({
                        where: { vendorId: current.id, status: { in: [PayoutStatus.PENDING, PayoutStatus.PROCESSING] } },
                        select: { id: true }
                    });
                    if (openPayout) {
                        throw new VendorSettingsError(409, 'PAYOUT_IN_PROGRESS',
                            'Bank details cannot be changed while a payout is pending or processing. ' +
                            'Wait until the payout is completed or rejected, or contact support.');
                    }
                }

                // Changed bank details must be verified again by a Super Admin before a payout can be
                // marked paid to them (same rule as the payout-details endpoint)
                const verificationBefore = (current as any)?.payoutDetailsStatus ?? null;
                if (current && Object.keys(bankChanges).length > 0) {
                    Object.assign(vendorUpdates, verificationResetFor({ ...current, ...vendorUpdates }));
                }

                if (Object.keys(userUpdates).length > 0) {
                    await tx.user.update({ where: { id: userId }, data: userUpdates });
                }

                const vendor = await tx.vendor.upsert({
                    where: { ownerId: userId },
                    update: vendorUpdates,
                    create: {
                        ownerId: userId,
                        ...vendorUpdates,
                        // Ensure required fields for creation if they're missing in this specific update
                        storeName: vendorUpdates.storeName || user.name || 'My Store',
                        slug: vendorUpdates.slug || (vendorUpdates.storeName || user.name || 'my-store')
                            .toLowerCase()
                            .replace(/[^\w ]+/g, '')
                            .replace(/ +/g, '-'),
                        status: 'PENDING'
                    }
                });

                // Audit every bank-detail change in the same transaction, so a change is never
                // saved without its record. Account numbers are recorded masked only.
                if (Object.keys(bankChanges).length > 0) {
                    const audited: Record<string, { before: string | null; after: string | null }> = {};
                    for (const [field, change] of Object.entries(bankChanges)) {
                        audited[field] = field === 'bankAccountNumber'
                            ? { before: maskAccountNumber(change.before), after: maskAccountNumber(change.after) }
                            : change;
                    }
                    await tx.auditLog.create({
                        data: {
                            performedBy: user.id,
                            performerRole: user.role,
                            performerEmail: user.email,
                            action: 'UPDATE_BANK_DETAILS',
                            entity: 'Vendor',
                            entityId: vendor.id,
                            changes: JSON.stringify({
                                ...audited,
                                verification: { before: verificationBefore, after: vendorUpdates.payoutDetailsStatus ?? verificationBefore }
                            }),
                            reason: 'Seller updated bank details',
                            ipAddress: req.ip,
                            userAgent: req.get('user-agent')
                        }
                    });
                }

                return vendor;
            });

            console.log('[updateVendorSettings] Update/Upsert successful');
            res.json({ success: true, settings: redactVendor(result) });
        } catch (error: any) {
            if (error instanceof VendorSettingsError) {
                return res.status(error.statusCode).json({ success: false, code: error.code, message: error.message });
            }
            console.error('[updateVendorSettings] Fatal Error:', {
                userId,
                message: error.message,
                code: error.code,
                meta: error.meta,
                stack: error.stack
            });
            res.status(500).json({
                success: false,
                message: 'Failed to update store settings.',
                error: error.message,
                code: error.code,
                meta: error.meta
            });
        }
    });

    // 3. Address Management
    static listAddresses = asyncHandler(async (req: Request, res: Response) => {
        const user = (req as any).user;
        const addresses = await prisma.address.findMany({
            where: { userId: user.id },
            orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }]
        });
        res.json(addresses);
    });

    static addAddress = asyncHandler(async (req: Request, res: Response) => {
        const user = (req as any).user;
        const { name, phoneNumber, addressLine1, addressLine2, city, state, pincode, type, isDefault } = req.body;

        const address = await prisma.$transaction(async (tx) => {
            if (isDefault) {
                await tx.address.updateMany({ where: { userId: user.id }, data: { isDefault: false } });
            }
            return await tx.address.create({
                data: {
                    name,
                    phoneNumber,
                    addressLine1,
                    addressLine2,
                    city,
                    state,
                    pincode,
                    type,
                    isDefault,
                    userId: user.id
                }
            });
        });
        res.status(201).json(address);
    });

    static updateAddress = asyncHandler(async (req: Request, res: Response) => {
        const user = (req as any).user;
        const { id } = req.params;
        const { name, phoneNumber, addressLine1, addressLine2, city, state, pincode, type, isDefault } = req.body;

        const address = await prisma.$transaction(async (tx) => {
            if (isDefault) {
                await tx.address.updateMany({ where: { userId: user.id }, data: { isDefault: false } });
            }
            return await tx.address.update({
                where: { id, userId: user.id },
                data: { name, phoneNumber, addressLine1, addressLine2, city, state, pincode, type, isDefault }
            });
        });
        res.json(address);
    });

    static deleteAddress = asyncHandler(async (req: Request, res: Response) => {
        const user = (req as any).user;
        const { id } = req.params;
        await prisma.address.delete({ where: { id, userId: user.id } });
        res.json({ success: true, message: 'Address deleted' });
    });

    // 4. Admin User Management
    static listUsers = asyncHandler(async (req: Request, res: Response) => {
        const user = (req as any).user;
        const canViewUsers = await PermissionService.canPerform(user.id, user.role, 'VIEW_USERS', 'USER');
        if (!canViewUsers) return res.status(403).json({ success: false, message: 'Permission denied' });

        const { role, status, searchQuery, skip, take } = req.query;
        const where: any = {};

        if (role) where.role = role;
        if (status) where.status = status;
        const { verificationStatus } = req.query;
        if (verificationStatus) where.verificationStatus = verificationStatus;

        if (searchQuery) {
            where.OR = [
                { email: { contains: searchQuery as string } },
                { name: { contains: searchQuery as string } },
                { vendor: { storeName: { contains: searchQuery as string } } }
            ];
        }

        const [users, count] = await prisma.$transaction([
            prisma.user.findMany({
                where,
                skip: skip ? parseInt(skip as string) : 0,
                take: take ? parseInt(take as string) : 10,
                orderBy: { createdAt: 'desc' },
                include: { vendor: true }
            }),
            prisma.user.count({ where })
        ]);

        res.json({ success: true, users: users.map(u => redactUser(u)), count });
    });

    /**
     * An administrator deactivates their OWN account (the "Terminate account" action in settings).
     * This is a soft, reversible lockout, not a deletion: the user row and every order, payment,
     * payout and audit record are kept. status 'deactivated' blocks login and every authenticated
     * request; another administrator can restore the account by setting its status back to 'active'.
     * The last active Super Admin cannot deactivate themselves (nobody could administer the platform).
     */
    static deactivateOwnAccount = asyncHandler(async (req: Request, res: Response) => {
        const actor = (req as any).user;
        const confirmEmail = typeof req.body?.confirmEmail === 'string' ? req.body.confirmEmail.trim().toLowerCase() : '';
        if (!confirmEmail || confirmEmail !== String(actor.email || '').trim().toLowerCase()) {
            return res.status(400).json({ success: false, code: 'CONFIRMATION_MISMATCH', message: 'Type your account email exactly to confirm' });
        }

        try {
            const user = await prisma.$transaction(async (tx) => {
                if (actor.role === Role.SUPER_ADMIN) {
                    // Lock the Super Admin rows so two Super Admins cannot both deactivate at once
                    const superAdmins = await tx.$queryRaw<{ id: string; status: string }[]>`SELECT id, status FROM users WHERE role = ${Role.SUPER_ADMIN} FOR UPDATE`;
                    const othersActive = superAdmins.filter(u => u.id !== actor.id && String(u.status).toLowerCase() === 'active');
                    if (othersActive.length === 0) {
                        throw new VendorSettingsError(409, 'LAST_SUPER_ADMIN',
                            'You are the only active Super Admin. Make another account Super Admin before deactivating this one.');
                    }
                }

                const updated = await tx.user.update({
                    where: { id: actor.id },
                    data: {
                        status: 'deactivated',
                        suspendedBy: actor.id,
                        suspendedAt: new Date(),
                        suspensionReason: 'Account deactivated by its owner',
                        suspensionExpiresAt: null
                    }
                });

                // Recorded in the same transaction: the deactivation is never saved without its audit entry
                await tx.auditLog.create({
                    data: {
                        performedBy: actor.id,
                        performerRole: actor.role,
                        performerEmail: actor.email,
                        action: 'DEACTIVATE_OWN_ACCOUNT',
                        entity: 'User',
                        entityId: actor.id,
                        changes: JSON.stringify({ status: 'deactivated' }),
                        reason: 'Account deactivated by its owner',
                        ipAddress: req.ip,
                        userAgent: req.get('user-agent')?.slice(0, 191)
                    }
                });
                return updated;
            });

            res.json({ success: true, message: 'Your account has been deactivated', user: redactUser(user) });
        } catch (error: any) {
            if (error instanceof VendorSettingsError) {
                return res.status(error.statusCode).json({ success: false, code: error.code, message: error.message });
            }
            throw error;
        }
    });

    static updateUserStatus = asyncHandler(async (req: Request, res: Response) => {
        const adminUser = (req as any).user;
        const { id } = req.params;
        const { status } = req.body;

        const canManage = await PermissionService.canPerform(adminUser.id, adminUser.role, 'MANAGE_USER', 'USER');
        if (!canManage) return res.status(403).json({ success: false, message: 'Permission denied' });

        const user = await prisma.user.update({ where: { id }, data: { status } });

        await AuditService.logAction({
            performedBy: adminUser.id,
            performerRole: adminUser.role,
            performerEmail: adminUser.email,
            action: 'UPDATE_USER_STATUS',
            entity: 'User',
            entityId: id,
            changes: { status },
            reason: 'Admin updated user status',
            ipAddress: req.ip
        });

        res.json({ success: true, user: redactUser(user) });
    });

    static updateUserRole = asyncHandler(async (req: Request, res: Response) => {
        const adminUser = (req as any).user;
        const { id } = req.params;
        const { role } = req.body;

        // SUPER_ADMIN-only restriction for role changes
        if (adminUser.role !== Role.SUPER_ADMIN) {
            return res.status(403).json({
                success: false,
                message: 'Only Super Admin can change user roles'
            });
        }

        // CRITICAL CHECK: Prevent downgrade if user has vendor-specific data
        const targetUser = await prisma.user.findUnique({
            where: { id },
            include: { vendor: true }
        });

        if (!targetUser) {
            return res.status(404).json({ success: false, message: 'User not found' });
        }

        // If downgrading from ADMIN/SELLER to CUSTOMER, check for dependencies
        if ((targetUser.role === Role.ADMIN || targetUser.role === Role.SELLER) && role === Role.CUSTOMER) {
            // Check if user has a vendor profile
            if (targetUser.vendor) {
                const productCount = await prisma.product.count({
                    where: { vendorId: targetUser.vendor.id }
                });

                if (productCount > 0) {
                    return res.status(400).json({
                        success: false,
                        message: `Cannot downgrade role: User has ${productCount} active products as a vendor. Please delete vendor data first.`,
                        constraint: 'VENDOR_DATA_EXISTS',
                        productCount
                    });
                }
            }
        }

        // Use transaction to ensure data integrity

        const user = await prisma.$transaction(async (tx) => {
            const updatedUser = await tx.user.update({ where: { id }, data: { role } });

            // If promoting to SELLER, ensure Vendor profile exists
            if (role === Role.SELLER) {
                const existingVendor = await tx.vendor.findUnique({ where: { ownerId: id } });
                if (!existingVendor) {
                    const userData = await tx.user.findUnique({ where: { id } });
                    const storeName = (userData?.name || 'My Store') + ' ' + Math.floor(Math.random() * 1000);
                    const slug = storeName.toLowerCase().replace(/[^\w ]+/g, '').replace(/ +/g, '-');

                    await tx.vendor.create({
                        data: {
                            ownerId: id,
                            storeName: storeName,
                            slug: slug,
                            status: 'PENDING'
                        }
                    });
                }
            }
            return updatedUser;
        });

        await AuditService.logAction({
            performedBy: adminUser.id,
            performerRole: adminUser.role,
            performerEmail: adminUser.email,
            action: 'CHANGE_USER_ROLE',
            entity: 'User',
            entityId: id,
            changes: { role },
            reason: 'Super Admin updated user role',
            ipAddress: req.ip
        });

        res.json({ success: true, user: redactUser(user) });
    });

    static verifySeller = asyncHandler(async (req: Request, res: Response) => {
        const adminUser = (req as any).user;
        const { id } = req.params; // This is the user ID of the seller
        const { status, reason } = req.body; // status is 'approved' or 'rejected' from frontend

        const canVerify = await PermissionService.canPerform(adminUser.id, adminUser.role, 'VERIFY_VENDOR', 'USER');
        if (!canVerify) return res.status(403).json({ success: false, message: 'Permission denied' });

        // Map frontend status to database values
        const userVerificationStatus = status === 'approved' ? 'verified' : 'rejected';
        const vendorStatus = status === 'approved' ? 'ACTIVE' : 'REJECTED';

        // Update both user and vendor in transaction
        const result = await prisma.$transaction(async (tx) => {
            // Update user verification status for badge persistence
            await tx.user.update({
                where: { id },
                data: {
                    verificationStatus: userVerificationStatus,
                    status: status === 'approved' ? 'active' : undefined
                }
            });

            // Update vendor status IF vendor exists
            const vendor = await tx.vendor.findUnique({ where: { ownerId: id } });
            if (vendor) {
                return await tx.vendor.update({
                    where: { ownerId: id },
                    data: {
                        status: vendorStatus,
                        approvedAt: status === 'approved' ? new Date() : null
                    }
                });
            }
            return { id: null }; // Return dummy if no vendor
        });

        await AuditService.logAction({
            performedBy: adminUser.id,
            performerRole: adminUser.role,
            performerEmail: adminUser.email,
            action: status === 'approved' ? 'VERIFY_VENDOR' : 'REJECT_VENDOR',
            entity: 'Vendor',
            entityId: result.id || id, // Use user ID if vendor ID is null (user-only verification)
            changes: { status: vendorStatus, userVerificationStatus, reason },
            reason: reason,
            ipAddress: req.ip
        });

        res.json({ success: true, vendor: redactVendor(result) });
    });
}
