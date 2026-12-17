import { OAuth2Client } from 'google-auth-library';
import { config } from '../../core/config/env';

const client = new OAuth2Client(config.google.clientId);

export class GoogleAuthService {
    /**
     * Verifies a Google ID token. There are no mock or fallback paths:
     * every environment requires a genuine, verified Google identity.
     */
    static async verifyToken(idToken: string) {
        if (!config.google.clientId) {
            throw { statusCode: 503, message: 'Google login is not configured' };
        }

        let payload;
        try {
            const ticket = await client.verifyIdToken({
                idToken,
                audience: config.google.clientId,
            });
            payload = ticket.getPayload();
        } catch (error: any) {
            console.error('Google verification error:', error?.message);
            throw { statusCode: 401, message: 'Invalid Google token' };
        }

        if (!payload || !payload.sub || !payload.email || payload.email_verified !== true) {
            throw { statusCode: 401, message: 'Invalid Google token' };
        }

        return {
            googleId: payload.sub,
            email: payload.email,
            name: payload.name,
            picture: payload.picture,
            email_verified: payload.email_verified,
        };
    }
}
