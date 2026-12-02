const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function normalizeAuthenticatorSeed(value: string): string | null {
  const seed = value.replace(/\s/g, '').toUpperCase();
  if (!seed) return '';
  if (!/^[A-Z2-7]{16,256}={0,6}$/.test(seed)) return null;
  const key = seed.replace(/=+$/, '');
  const spareBits = key.length * 5 % 8;
  return spareBits < 5 && (BASE32.indexOf(key.at(-1)!) & ((1 << spareBits) - 1)) === 0 ? key : null;
}

function unquoteExportLine(line: string): string {
  const row = line.trim();
  return row.startsWith('"') && row.endsWith('"') ? row.slice(1, -1) : row;
}

function instagramCredentials(login: string, password: string, seed: string): {
  accountName: string;
  username: string;
  password: string;
  twoFactorSeed?: string;
} | null {
  const username = login.trim().replace(/^@/, '');
  const twoFactorSeed = normalizeAuthenticatorSeed(seed);
  if (!/^[a-z\d._]{1,100}$/i.test(username) || !password.trim() || twoFactorSeed === null) return null;
  return { accountName: username, username, password, twoFactorSeed: twoFactorSeed || undefined };
}

/** Only the credential prefix is used for a physical Android login; cookies drive the session. */
export function parsePhoneAccountExport(line: string) {
  const row = unquoteExportLine(line);
  const separator = row.indexOf('|');
  if (separator < 0 || row.indexOf('|', separator + 1) < 0) return null;
  const credentials = row.slice(0, separator);
  // format: login:password:2fa|device_data|cookies
  const cookies = row.slice(row.indexOf('|', separator + 1) + 1).trim();
  const first = credentials.indexOf(':');
  const last = credentials.lastIndexOf(':');
  if (first < 1 || last <= first) return null;

  const base = instagramCredentials(credentials.slice(0, first), credentials.slice(first + 1, last), credentials.slice(last + 1));
  return base ? { ...base, cookie: cookies || undefined } : null;
}

export function parseInstagramPhoneExport(line: string) {
  const parts = unquoteExportLine(line).split(';');
  if (parts.length < 4) return null;
  const [login, password, seed] = parts;
  const cookie = parts.slice(3).join(';').trim();
  const base = instagramCredentials(login, password, seed);
  return base ? { ...base, cookie: cookie || undefined } : null;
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
  cookie?: string;
} | null {
  const trimmed = line.trim();
  const row = trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed.slice(1, -1) : trimmed;
  const fields = row.split('|');
  if (fields.length < 7) return null;
  const [login, password, mailbox, mailboxPassword, refreshToken, clientId] = fields;

  // The tail is `[additional_email|]cookie`: everything after the optional extra mailbox is the jar.
  const [extraMailbox, ...cookieParts] = fields.slice(6);
  const cookieRaw = cookieParts.length ? cookieParts.join('|') : (/[=;]/.test(extraMailbox) ? extraMailbox : undefined);
  if (cookieParts.length === 0 && EMAIL_ADDRESS.test(extraMailbox.trim())) return null;
  const cookie = cookieRaw?.trim() || undefined;

  const username = login.trim().replace(/^@/, '');
  const email = mailbox.trim();
  const base = { accountName: username, username, password, email: email || undefined, cookie };
  if (!/^[a-z\d._]{1,100}$/i.test(username) || !password.trim() || (email && !EMAIL_ADDRESS.test(email))) return null;
  if (!useMicrosoftOAuth) return { ...base, emailPassword: mailboxPassword || undefined };

  const token = refreshToken.trim();
  const applicationId = clientId.trim();
  if (!email || !token || !CLIENT_ID.test(applicationId)) return null;
  return { ...base, emailOAuthRefreshToken: token, emailOAuthClientId: applicationId };
}
