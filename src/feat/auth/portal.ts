import { Role } from '../../shared/domain/types';

/**
 * Role-specific login entry points. A portal only NARROWS who may sign in through it: the role
 * always comes from the user's record in the database, never from the request. Logins without a
 * portal (the original /auth page) are unchanged and accept every role.
 */
export const LOGIN_PORTALS = ['customer', 'seller', 'admin', 'super-admin'] as const;
export type LoginPortal = typeof LOGIN_PORTALS[number];

const PORTAL_ROLES: Record<LoginPortal, Role[]> = {
    customer: [Role.CUSTOMER],
    seller: [Role.SELLER],
    admin: [Role.ADMIN],
    'super-admin': [Role.SUPER_ADMIN]
};

/** Where each role signs in (frontend routes), for the error message */
const ROLE_LOGIN_PATH: Record<string, string> = {
    [Role.CUSTOMER]: '/login',
    [Role.SELLER]: '/seller/login',
    [Role.ADMIN]: '/admin/login',
    [Role.SUPER_ADMIN]: '/super-admin/login'
};

export class LoginPortalError extends Error {
    statusCode = 403;
    code = 'WRONG_LOGIN_PORTAL';
    constructor(public userId: string, public userRole: string, public userEmail: string, public portal: LoginPortal) {
        const path = ROLE_LOGIN_PATH[String(userRole).toUpperCase()];
        super(path
            ? `This account cannot sign in here. Please use the sign-in page at ${path}.`
            : 'This account cannot sign in here.');
        this.name = 'LoginPortalError';
    }
}

export function isLoginPortal(value: unknown): value is LoginPortal {
    return typeof value === 'string' && (LOGIN_PORTALS as readonly string[]).includes(value);
}

/**
 * Throws LoginPortalError when the user's actual role does not belong to `portal`. Call it only
 * after the password (or Google token) has been verified, so it never reveals an account's role
 * to someone without valid credentials.
 */
export function assertLoginPortal(user: { id: string; role: string; email: string }, portal?: LoginPortal | null) {
    if (!portal) return;
    const role = String(user.role).toUpperCase() as Role;
    if (!PORTAL_ROLES[portal].includes(role)) {
        throw new LoginPortalError(user.id, role, user.email, portal);
    }
}
