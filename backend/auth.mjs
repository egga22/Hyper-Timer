import { gmailRecoverySender } from './recovery-mail.mjs';
import { betterAuth } from 'better-auth';
import { bearer, twoFactor } from 'better-auth/plugins';

export function createAuth(pool, env) {
  if (!env.BETTER_AUTH_SECRET || env.BETTER_AUTH_SECRET.length < 32) throw new Error('Missing strong BETTER_AUTH_SECRET');
  if (!env.API_URL || !env.ALLOWED_ORIGINS) throw new Error('API_URL and ALLOWED_ORIGINS required');
  const origins = env.ALLOWED_ORIGINS.split(',').map(s => s.trim());
  const recoveryPage = env.PASSWORD_RESET_URL && URL.parse(env.PASSWORD_RESET_URL);
  const sendRecovery = recoveryPage?.protocol === 'https:' && origins.includes(recoveryPage.origin)
    ? gmailRecoverySender(env) : null;
  return betterAuth({
    appName: 'Hyper-Timer',
    database: pool,
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.API_URL,
    basePath: '/auth',
    trustedOrigins: origins,
    emailAndPassword: {
      enabled: true, minPasswordLength: 8, maxPasswordLength: 1024, autoSignIn: false,
      resetPasswordTokenExpiresIn: 900, revokeSessionsOnPasswordReset: true,
      sendResetPassword: sendRecovery ? async ({ user, token }) => {
        const link = new URL(recoveryPage);
        link.hash = new URLSearchParams({ resetPassword: token }).toString();
        try { await sendRecovery(user.email, link); }
        catch { console.error('Password recovery email delivery was unavailable'); }
      } : undefined
    },
    session: { expiresIn: 60 * 60 * 24 * 7, cookieCache: { enabled: false } },
    plugins: [twoFactor(), bearer()],
    rateLimit: { enabled: true, storage: 'database', window: 60, max: 30,
      customRules: { '/sign-in/email': { window: 60, max: 5 }, '/sign-up/email': { window: 60, max: 3 },
        '/change-password': { window: 60, max: 5 }, '/request-password-reset': { window: 300, max: 3 },
        '/reset-password': { window: 60, max: 5 } } },
    advanced: {
      ...(env.DB ? { ipAddress: { ipAddressHeaders: ['cf-connecting-ip'] } } : {}),
      useSecureCookies: !env.API_URL.startsWith('http://localhost'), database: { generateId: () => crypto.randomUUID() } },
    logger: { level: 'error' }
  });
}
