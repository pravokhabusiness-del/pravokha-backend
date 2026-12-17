/**
 * Product Ownership Security Tests
 *
 * Validates that a SELLER can only create, update and delete products belonging to
 * their own Vendor, while platform admins are governed by their role/permissions.
 * Tests IDOR (Insecure Direct Object Reference) protection.
 *
 * Fully mocked: the PrismaClient constructor is replaced by an in-memory fake, so every
 * Prisma client in the app (the shared client AND the one PermissionService creates)
 * uses the fake. These tests never connect to or modify a real database.
 */
import { ProductService } from '../src/feat/product/service';
import { prisma } from '../src/infra/database/client';
import { Role } from '../src/shared/domain/types';

// ---------------------------------------------------------------------------
// In-memory fake Prisma
// ---------------------------------------------------------------------------
const mockDb: Record<string, any[]> = {};
let mockIdCounter = 0;

function mockMatches(rec: any, where: any = {}): boolean {
    return Object.entries(where).every(([key, cond]: [string, any]) => {
        if (key === 'OR') return (cond as any[]).some(sub => mockMatches(rec, sub));
        if (cond !== null && typeof cond === 'object' && !(cond instanceof Date)) {
            if ('in' in cond) return cond.in.includes(rec[key]);
            if ('not' in cond) return rec[key] !== cond.not;
            if ('contains' in cond) return typeof rec[key] === 'string' && rec[key].includes(cond.contains);
            // Nested relation filters are not modelled: no match
            return false;
        }
        return rec[key] === cond;
    });
}

function mockTable(name: string) {
    const rows = () => (mockDb[name] = mockDb[name] || []);
    return {
        findUnique: async ({ where }: any) => { const r = rows().find(x => mockMatches(x, where)); return r ? { ...r } : null; },
        findFirst: async ({ where }: any = {}) => { const r = rows().find(x => mockMatches(x, where)); return r ? { ...r } : null; },
        findMany: async ({ where }: any = {}) => rows().filter(x => mockMatches(x, where)).map(x => ({ ...x })),
        count: async ({ where }: any = {}) => rows().filter(x => mockMatches(x, where)).length,
        create: async ({ data }: any) => {
            const rec = { id: data.id || `${name}-${++mockIdCounter}`, createdAt: new Date(), updatedAt: new Date(), deletedAt: null, ...data };
            rows().push(rec);
            return { ...rec };
        },
        update: async ({ where, data }: any) => {
            const r = rows().find(x => mockMatches(x, where));
            if (!r) throw new Error(`${name} record not found`);
            Object.assign(r, data, { updatedAt: new Date() });
            return { ...r };
        },
        updateMany: async ({ where, data }: any) => {
            const rs = rows().filter(x => mockMatches(x, where));
            rs.forEach(r => Object.assign(r, data));
            return { count: rs.length };
        },
        deleteMany: async ({ where }: any = {}) => {
            const before = rows().length;
            mockDb[name] = rows().filter(x => !mockMatches(x, where));
            return { count: before - mockDb[name].length };
        }
    };
}

const MOCK_TABLES: Record<string, string> = {
    user: 'users', vendor: 'vendors', product: 'products', category: 'categories',
    adminPermission: 'adminPermissions', productSize: 'productSizes', productVariant: 'productVariants',
    wishlist: 'wishlists', auditLog: 'auditLogs', order: 'orders'
};

/** Resolves a Prisma delegate lazily, so it can be used before this module's constants initialise */
function mockDelegate(prop: string | symbol): any {
    if (prop === '__isFakePrisma') return true;
    if (prop === '$transaction') return async (cb: any) => cb(mockPrismaProxy());
    if (prop === '$connect' || prop === '$disconnect') {
        return async () => { throw new Error('Real database connections are not allowed in these tests'); };
    }
    if (typeof prop === 'string' && MOCK_TABLES[prop]) return mockTable(MOCK_TABLES[prop]);
    return undefined;
}

function mockPrismaProxy(): any {
    return new Proxy({}, { get: (_t, prop) => mockDelegate(prop) });
}

// Every `new PrismaClient()` anywhere in the app returns the fake
jest.mock('@prisma/client', () => {
    const actual = jest.requireActual('@prisma/client');
    return { ...actual, PrismaClient: function MockPrismaClient() { return mockPrismaProxy(); } };
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
const sellerA = { id: 'user-seller-a', email: 'sellerA@test.com', name: 'Seller A', role: Role.SELLER };
const sellerB = { id: 'user-seller-b', email: 'sellerB@test.com', name: 'Seller B', role: Role.SELLER };
const sellerWithoutVendor = { id: 'user-seller-novendor', email: 'novendor@test.com', name: 'No Vendor', role: Role.SELLER };
const admin = { id: 'user-admin', email: 'admin@test.com', name: 'Admin User', role: Role.ADMIN };
const adminWithoutPermissions = { id: 'user-admin-noperm', email: 'staff@test.com', name: 'Staff', role: Role.ADMIN };
const superAdmin = { id: 'user-super', email: 'super@test.com', name: 'Super Admin', role: Role.SUPER_ADMIN };

const vendorA = { id: 'vendor-a', ownerId: sellerA.id, storeName: 'Store A', slug: 'store-a', status: 'ACTIVE' };
const vendorB = { id: 'vendor-b', ownerId: sellerB.id, storeName: 'Store B', slug: 'store-b', status: 'ACTIVE' };

// Products must belong to a subcategory (a category with a parent), per ProductService validation
const categoryRoot = { id: 'category-root', name: 'Test Root Category', slug: 'test-root-category', parentId: null };
const categorySub = { id: 'category-sub', name: 'Test Subcategory', slug: 'test-subcategory', parentId: categoryRoot.id };

const product = (id: string, vendorId: string, title: string) => ({
    id, vendorId, title, slug: `${id}-slug`, description: `Test ${title}`, price: 100, stock: 5,
    status: 'DRAFT', categoryId: categorySub.id, deletedAt: null
});

beforeEach(() => {
    for (const key of Object.keys(mockDb)) delete mockDb[key];
    mockDb.users = [sellerA, sellerB, sellerWithoutVendor, admin, adminWithoutPermissions, superAdmin].map(u => ({ ...u }));
    mockDb.vendors = [{ ...vendorA }, { ...vendorB }];
    mockDb.categories = [{ ...categoryRoot }, { ...categorySub }];
    mockDb.products = [product('product-a', vendorA.id, 'Product A'), product('product-b', vendorB.id, 'Product B')];
    // Granular admin permissions (current RBAC design): this ADMIN may edit and delete any product
    mockDb.adminPermissions = [{ adminId: admin.id, canEditAnyProduct: true, canDeleteAnyProduct: true }];
});

const productRow = (id: string) => mockDb.products.find((p: any) => p.id === id);

describe('Test isolation', () => {
    it('uses the in-memory fake Prisma client, never a real database', () => {
        expect((prisma as any).__isFakePrisma).toBe(true);
        const { PrismaClient } = jest.requireMock('@prisma/client');
        expect((new PrismaClient() as any).__isFakePrisma).toBe(true);
    });
});

describe('Product Ownership Validation', () => {
    describe('Product Creation', () => {
        it('SELLER can create their own products (linked to their own vendor)', async () => {
            const created: any = await ProductService.createProduct(sellerA.id, {
                title: 'Seller A New Product',
                slug: 'seller-a-new-test',
                description: 'New product',
                price: 150,
                categoryId: categorySub.id,
                published: false
            });

            expect(created.vendorId).toBe(vendorA.id);
            expect(created.categoryId).toBe(categorySub.id);
        });

        it('SELLER cannot create a product for another vendor by supplying a vendorId (IDOR protection)', async () => {
            const created: any = await ProductService.createProduct(sellerA.id, {
                title: 'Spoofed Vendor Product',
                slug: 'spoofed-vendor-test',
                description: 'Spoofed vendor product',
                price: 99,
                categoryId: categorySub.id,
                vendorId: vendorB.id,
                published: false
            });

            expect(created.vendorId).toBe(vendorA.id);
            expect(mockDb.products.filter((p: any) => p.vendorId === vendorB.id)).toHaveLength(1);
        });

        it('a user without a vendor profile cannot create products', async () => {
            await expect(ProductService.createProduct(sellerWithoutVendor.id, {
                title: 'No Vendor Product', slug: 'no-vendor-test', description: 'No vendor product',
                price: 10, categoryId: categorySub.id
            })).rejects.toMatchObject({ statusCode: 403 });
        });
    });

    describe('Product Update - Ownership Validation', () => {
        it('SELLER can update their own products', async () => {
            const updated: any = await ProductService.updateProduct(
                'product-a',
                { id: sellerA.id, role: Role.SELLER },
                { title: 'Updated Product A' }
            );

            expect(updated.title).toBe('Updated Product A');
        });

        it('SELLER cannot update another seller\'s product (IDOR protection)', async () => {
            await expect(
                ProductService.updateProduct(
                    'product-b',                              // Product B belongs to Seller B's vendor
                    { id: sellerA.id, role: Role.SELLER },     // But Seller A is trying to update it
                    { title: 'Hacked Product' }
                )
            ).rejects.toMatchObject({
                statusCode: 403,
                message: expect.stringContaining('can only update your own products')
            });

            expect(productRow('product-b').title).toBe('Product B');
        });

        it('a SELLER without a vendor profile cannot update any product', async () => {
            await expect(
                ProductService.updateProduct('product-a', { id: sellerWithoutVendor.id, role: Role.SELLER }, { title: 'x' })
            ).rejects.toMatchObject({ statusCode: 403 });
            expect(productRow('product-a').title).toBe('Product A');
        });

        it('ADMIN with the edit-any-product permission can update any product', async () => {
            const updated: any = await ProductService.updateProduct(
                'product-b',
                { id: admin.id, role: Role.ADMIN },
                { title: 'Admin Updated Product B' }
            );

            expect(updated.title).toBe('Admin Updated Product B');
        });

        it("ADMIN without the edit-any-product permission cannot update another vendor's product", async () => {
            await expect(
                ProductService.updateProduct('product-b', { id: adminWithoutPermissions.id, role: Role.ADMIN }, { title: 'Unauthorised edit' })
            ).rejects.toMatchObject({ statusCode: 403 });

            expect(productRow('product-b').title).toBe('Product B');
        });

        it("ADMIN whose permission record has canEditAnyProduct=false cannot update another vendor's product", async () => {
            mockDb.adminPermissions.push({ adminId: adminWithoutPermissions.id, canEditAnyProduct: false, canDeleteAnyProduct: true });

            await expect(
                ProductService.updateProduct('product-b', { id: adminWithoutPermissions.id, role: Role.ADMIN }, { isFeatured: true })
            ).rejects.toMatchObject({ statusCode: 403 });

            expect(productRow('product-b').isFeatured).toBeUndefined();
        });

        it('a lowercase admin role without the permission is also denied', async () => {
            await expect(
                ProductService.updateProduct('product-b', { id: adminWithoutPermissions.id, role: 'admin' as Role }, { title: 'x' })
            ).rejects.toMatchObject({ statusCode: 403 });
        });

        it('the approval path uses the approve-products permission, which does not allow general edits', async () => {
            mockDb.adminPermissions.push({ adminId: adminWithoutPermissions.id, canEditAnyProduct: false, canApproveProducts: true });

            const updated: any = await ProductService.updateProduct(
                'product-b',
                { id: adminWithoutPermissions.id, role: Role.ADMIN },
                { isVerified: true },
                { adminAction: 'APPROVE_PRODUCT' }
            );
            expect(updated.isVerified).toBe(true);

            await expect(
                ProductService.updateProduct('product-b', { id: adminWithoutPermissions.id, role: Role.ADMIN }, { title: 'x' })
            ).rejects.toMatchObject({ statusCode: 403 });
        });

        it('SUPER_ADMIN can update any product without a permission record', async () => {
            const updated: any = await ProductService.updateProduct(
                'product-a',
                { id: superAdmin.id, role: Role.SUPER_ADMIN },
                { title: 'Super Admin Updated Product A' }
            );

            expect(updated.title).toBe('Super Admin Updated Product A');
        });

        it('a deleted product cannot be updated', async () => {
            productRow('product-a').deletedAt = new Date();

            await expect(
                ProductService.updateProduct('product-a', { id: sellerA.id, role: Role.SELLER }, { title: 'x' })
            ).rejects.toMatchObject({ statusCode: 404 });
        });
    });

    describe('Product Delete - Ownership Validation', () => {
        it('SELLER can delete their own products', async () => {
            const deleted: any = await ProductService.deleteProduct(
                'product-a',
                { id: sellerA.id, role: Role.SELLER }
            );

            expect(deleted.deletedAt).toBeTruthy();
        });

        it('SELLER cannot delete another seller\'s product (IDOR protection)', async () => {
            await expect(
                ProductService.deleteProduct(
                    'product-b',                              // Product B belongs to Seller B's vendor
                    { id: sellerA.id, role: Role.SELLER }      // Seller A tries to delete it
                )
            ).rejects.toMatchObject({
                statusCode: 403,
                message: expect.stringContaining('can only delete your own products')
            });

            expect(productRow('product-b').deletedAt).toBeNull();
        });

        it('ADMIN can delete any product (with the delete-any-product permission)', async () => {
            const deleted: any = await ProductService.deleteProduct(
                'product-b',
                { id: admin.id, role: Role.ADMIN }
            );

            expect(deleted.deletedAt).toBeTruthy();
        });

        it('ADMIN without the delete-any-product permission cannot delete another vendor\'s product', async () => {
            await expect(
                ProductService.deleteProduct('product-b', { id: adminWithoutPermissions.id, role: Role.ADMIN })
            ).rejects.toMatchObject({ statusCode: 403 });

            expect(productRow('product-b').deletedAt).toBeNull();
        });

        it('SUPER_ADMIN can delete any product', async () => {
            const deleted: any = await ProductService.deleteProduct('product-a', { id: superAdmin.id, role: Role.SUPER_ADMIN });

            expect(deleted.deletedAt).toBeTruthy();
        });

        it('an already deleted product cannot be deleted again', async () => {
            productRow('product-a').deletedAt = new Date();

            await expect(
                ProductService.deleteProduct('product-a', { id: sellerA.id, role: Role.SELLER })
            ).rejects.toMatchObject({ statusCode: 404 });
        });
    });
});
