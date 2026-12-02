export function gmailRecoverySender(env) {
  const { RECOVERY_GMAIL_CLIENT_ID: client_id, RECOVERY_GMAIL_CLIENT_SECRET: client_secret,
    RECOVERY_GMAIL_REFRESH_TOKEN: refresh_token, PASSWORD_RESET_FROM: from } = env;
  const address = /^[^\s<>@,;]+@[^\s<>@,;]+\.[^\s<>@,;]+$/;
  if (!client_id || !client_secret || !refresh_token || !address.test(from || '')) return null;

  return async (to, link) => {
    if (!address.test(to)) throw new Error('Invalid recovery recipient');
    const token = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', signal: AbortSignal.timeout(8000),
      body: new URLSearchParams({ client_id, client_secret, refresh_token, grant_type: 'refresh_token' })
    });
    if (!token.ok) throw new Error('Recovery sender authorization failed');
    const { access_token } = await token.json();
    if (!access_token) throw new Error('Recovery sender authorization was incomplete');
    const message = [
      'From: Hyper-Timer <' + from + '>', 'To: ' + to, 'Subject: Reset your Hyper-Timer password',
      'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', '',
      'Use this link within 15 minutes to reset your Hyper-Timer password:', '', String(link), '',
      'If you did not request this, ignore this email.'
    ].join('\r\n');
    const response = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
      method: 'POST', signal: AbortSignal.timeout(8000),
      headers: { Authorization: 'Bearer ' + access_token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ raw: Buffer.from(message).toString('base64url') })
    });
    if (!response.ok) throw new Error('Recovery email delivery failed');
  };
}
