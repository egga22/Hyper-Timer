(() => {
  'use strict';
  const TOKEN_KEY = 'hyperTimer_secure_session_v1';
  const base = (window.HYPER_TIMER_API_URL || '').replace(/\/$/, '');
  let revision = null;
  let writes = Promise.resolve();
  let factorChallenge;
  async function request(path, { method = 'GET', body, headers = {}, anonymous = false, signal } = {}) {
    if (!base) throw new Error('Cloud migration has not been activated. Local timers remain available.');
    const token = anonymous ? null : localStorage.getItem(TOKEN_KEY);
    const response = await fetch(base + path, {
      method, signal, credentials: 'omit', cache: 'no-store',
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (response.status === 401 && !anonymous) { localStorage.removeItem(TOKEN_KEY); revision = null; }
      const error = new Error(data.error?.message || data.error || data.message || 'Cloud request failed');
      error.status = response.status;
      throw error;
    }
    const newToken = response.headers.get('set-auth-token');
    if (data?.twoFactorRedirect) {
      factorChallenge = response.headers.get('X-Two-Factor-Challenge');
      if (!factorChallenge) throw new Error('Could not start two-factor sign-in. Try again.');
    } else if (newToken) localStorage.setItem(TOKEN_KEY, newToken);
    return data;
  }
  const cloud = {
    configured: !!base,
    wheelPlayback: body => request('/api/wheel/playback', {
      ...(body ? { method: 'POST', body } : {}),
      signal: AbortSignal.timeout(2500)
    }),
    wheelClock: () => request('/health', { anonymous: true, signal: AbortSignal.timeout(2000) }),
    wheel: (path, body, signal) => request('/api/wheel/' + path, { ...(body ? { method: 'POST', body } : {}), signal }),
    hasSession: () => !!localStorage.getItem(TOKEN_KEY),
    async login(email, password) {
      factorChallenge = null;
      const result = await request('/auth/sign-in/email', { method: 'POST', body: { email, password }, anonymous: true });
      if (result.twoFactorRedirect) return result;
      return cloud.account();
    },
    async finishLogin(code, backup) {
      if (!factorChallenge) throw new Error('Start sign-in again.');
      await request('/auth/two-factor/' + (backup ? 'verify-backup-code' : 'verify-totp'), {
        method: 'POST', body: { code }, headers: { 'X-Two-Factor-Challenge': factorChallenge }, anonymous: true
      });
      factorChallenge = null;
      return cloud.account();
    },
    cancelFactor: () => { factorChallenge = null; },
    authSession: () => request('/auth/get-session'),
    factor: (action, body) => request('/auth/two-factor/' + action, { method: 'POST', body }),
    requestPasswordReset: email => request('/auth/request-password-reset', { method: 'POST', body: { email }, anonymous: true }),
    resetPassword: (token, newPassword) =>
      request('/auth/reset-password', { method: 'POST', body: { token, newPassword }, anonymous: true }),
    signup: (email, password) => request('/auth/sign-up/email', { method: 'POST', body: { name: email, email, password } }),
    agentConnections: body => request('/api/mcp/keys', body ? { method: 'POST', body } : {}),
    async boardRevisionChanged() {
      const result = await request('/account?revisionOnly=true', { signal: AbortSignal.timeout(8000) });
      return result.revision !== revision;
    },
    async account() { const data = await request('/account'); revision = data.revision; return data; },
    patch(body, expectedRevision) {
      const session = localStorage.getItem(TOKEN_KEY);
      const operation = writes.then(async () => {
        if (session !== localStorage.getItem(TOKEN_KEY)) throw new Error('Account changed during sync.');
        const match = expectedRevision ?? revision;
        if (!match) throw new Error('Sync before saving to the cloud.');
        const data = await request('/account', { method: 'PATCH', body, headers: { 'If-Match': match } });
        revision = data.revision;
        return data;
      });
      writes = operation.catch(() => {});
      return operation;
    },
    async logout() {
      try { if (cloud.hasSession()) await request('/auth/sign-out', { method: 'POST', body: {} }); }
      finally { localStorage.removeItem(TOKEN_KEY); revision = null; }
    },
    async changePassword(currentPassword, newPassword) {
      await request('/auth/change-password', { method: 'POST', body: { currentPassword, newPassword, revokeOtherSessions: true } });
    }
  };
  window.HyperTimerCloud = Object.freeze(cloud);
})();
