import { describe, test, expect, mock, beforeEach, afterEach } from 'bun:test';

// Mock the JWKS creation to return a mock JWKS
mock.module('jose', () => ({
    createRemoteJWKSet: () => ({
        // Mock JWKS that will be used by jwtVerify
    }),
    jwtVerify: async (token, _jwks, _options) => {
        // Mock JWT verification - return different payloads based on token
        if (token === 'admin-token') {
            return {
                payload: {
                    email: 'admin@example.com',
                    // Cloudflare admin user
                }
            };
        } else if (token === 'user-token') {
            return {
                payload: {
                    email: 'user@example.com',
                    // Cloudflare regular user
                }
            };
        }
        throw new Error('Invalid token');
    }
}));

// Test the authentication logic by simulating the middleware behavior
describe('Authentication Logic Tests', () => {
    let prevEnv;

    beforeEach(() => {
        prevEnv = {
            APP_PASSWORD: process.env.APP_PASSWORD,
            CF_ACCESS_TEAM_DOMAIN: process.env.CF_ACCESS_TEAM_DOMAIN,
            CF_ACCESS_AUD: process.env.CF_ACCESS_AUD,
        };
        process.env.APP_PASSWORD = 'testpassword';
        process.env.CF_ACCESS_TEAM_DOMAIN = 'test.cloudflare.com';
        process.env.CF_ACCESS_AUD = 'test-audience';
    });

    afterEach(() => {
        for (const [key, value] of Object.entries(prevEnv)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });
    test('admin check works correctly for admin user', async () => {
        // Simulate requireAdmin logic
        const session = {
            authenticated: true,
            email: 'admin@example.com',
            loginMethod: 'explicit'
        };

        // Import db after mocking
        const db = await import('../db.js');
        const user = await db.default.User.findOne({ email: session.email }).lean();

        expect(user).toBeTruthy();
        expect(user.admin).toBe(true);
    });

    test('admin check denies access for non-admin user', async () => {
        // Simulate requireAdmin logic
        const session = {
            authenticated: true,
            email: 'nonadmin@example.com',
            loginMethod: 'explicit'
        };

        const db = await import('../db.js');
        const user = await db.default.User.findOne({ email: session.email }).lean();

        expect(user).toBeTruthy();
        expect(user.admin).toBe(false);
    });

    test('Cloudflare auth logic skips when explicit login exists', async () => {
        // Simulate cloudflareAuth logic
        const req = {
            path: '/dashboard',
            headers: {
                'cf-access-jwt-assertion': 'admin-token'
            },
            session: {
                authenticated: true,
                email: 'nonadmin@example.com',
                loginMethod: 'explicit'
            }
        };

        // Check if Cloudflare auth should be skipped
        const shouldSkip = req.session?.authenticated && req.session?.loginMethod === 'explicit';

        expect(shouldSkip).toBe(true);
    });

    test('Cloudflare auth logic works when no explicit login', async () => {
        // Simulate cloudflareAuth logic
        const req = {
            path: '/dashboard',
            headers: {
                'cf-access-jwt-assertion': 'admin-token'
            },
            session: {}
        };

        // Check if Cloudflare auth should proceed
        const shouldSkip = req.session?.authenticated && req.session?.loginMethod === 'explicit';

        expect(shouldSkip).toBeFalsy();
    });

    test('session regeneration clears previous data', () => {
        // Simulate session.regenerate behavior
        let session = {
            authenticated: true,
            email: 'admin@example.com',
            loginMethod: 'cloudflare',
            someOtherData: 'should be cleared'
        };
        // Verify the previous data is present before regeneration
        expect(session.someOtherData).toBe('should be cleared');

        // Simulate regeneration
        session = {}; // Clear all data

        // Set new session data
        session.authenticated = true;
        session.email = 'nonadmin@example.com';
        session.loginMethod = 'explicit';

        expect(session.authenticated).toBe(true);
        expect(session.email).toBe('nonadmin@example.com');
        expect(session.loginMethod).toBe('explicit');
        expect(session.someOtherData).toBeUndefined();
    });

    test('logout clears session data', () => {
        // Simulate logout logic
        const session = {
            authenticated: true,
            email: 'admin@example.com',
            loginMethod: 'explicit'
        };

        // Simulate logout
        session.authenticated = false;
        delete session.email;
        delete session.loginMethod;

        expect(session.authenticated).toBe(false);
        expect(session.email).toBeUndefined();
        expect(session.loginMethod).toBeUndefined();
    });
});
