/** Only the credential prefix is used for a physical Android login. */
export function parsePhoneAccountExport(line: string): {
  accountName: string;
  username: string;
  password: string;
  twoFactorSeed?: string;
} | null {
  const separator = line.indexOf('|');
  if (separator < 0 || line.indexOf('|', separator + 1) < 0) return null;
  const credentials = line.slice(0, separator);
  const first = credentials.indexOf(':');
  const last = credentials.lastIndexOf(':');
  if (first < 1 || last <= first) return null;

  const username = credentials.slice(0, first).trim().replace(/^@/, '');
  const password = credentials.slice(first + 1, last);
  const twoFactorSeed = credentials.slice(last + 1).replace(/\s/g, '').toUpperCase();
  if (!/^[a-z\d._]{1,100}$/i.test(username) || !password.trim() ||
    (twoFactorSeed && !/^[A-Z2-7]{16,256}={0,6}$/.test(twoFactorSeed))) return null;
  return { accountName: username, username, password, twoFactorSeed: twoFactorSeed || undefined };
}

const EMAIL_ADDRESS = /^[^\s@|]+@[^\s@|]+\.[^\s@|]+$/;
const CLIENT_ID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

export function parseTikTokPhoneExport(line: string, useMicrosoftOAuth: boolean): {
  accountName: string;
  username: string;
  password: string;
  email?: string;
  emailPassword?: string;
  emailOAuthRefreshToken?: string;
  emailOAuthClientId?: string;
} | null {
  const trimmed = line.trim();
  const row = trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed.slice(1, -1) : trimmed;
  const [login, password, mailbox, mailboxPassword, refreshToken, clientId, extraOrCookies, cookies] = row.split('|', 8);
  if (extraOrCookies === undefined || (EMAIL_ADDRESS.test(extraOrCookies.trim()) && cookies === undefined)) return null;

  const username = login.trim().replace(/^@/, '');
  const email = mailbox.trim();
  const base = { accountName: username, username, password, email: email || undefined };
  if (!/^[a-z\d._]{1,100}$/i.test(username) || !password.trim() || (email && !EMAIL_ADDRESS.test(email))) return null;
  if (!useMicrosoftOAuth) return { ...base, emailPassword: mailboxPassword || undefined };

  const token = refreshToken.trim();
  const applicationId = clientId.trim();
  if (!email || !token || !CLIENT_ID.test(applicationId)) return null;
  return { ...base, emailOAuthRefreshToken: token, emailOAuthClientId: applicationId };
}
