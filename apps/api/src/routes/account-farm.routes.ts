/**
 * Account Farm routes — mass social account management with auto-assignment.
 */
import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'crypto';
import { isIP } from 'net';
import { lookup as dnsLookup } from 'dns/promises';
import { db } from '../lib/db';
import { encrypt, decrypt } from '../lib/crypto';
import { parseCookiePairs, parseTikTokCookies, sessionidFromCookie } from '../lib/cookies';
import { computeReadiness } from '../lib/publish-readiness';
import { getRedis } from '../lib/redis';
import { logger } from '../logger';
import { deviceAgentClient, describeDeviceAgentError, deviceAgentErrorStatus, hasFarmAccess, type DeviceProxyConfig } from '../lib/device-agent';
import { farmScheduler } from '../lib/farm-scheduler';
import { signValue, verifySignedValue } from '../lib/signed-url';
import { config } from '../config';
import { farmControlRateLimit } from '../plugins/rate-limit.plugin';

// ── Validation schemas ──────────────────────────────────────────────────────

/** Android package name as accepted by the device-agent (no shell metacharacters). */
const PackageName = z.string().regex(/^[A-Za-z0-9._]{1,200}$/, 'Invalid package name');

/** Plain http(s) URL (zod's .url() also accepts javascript:, file:, ftp: …). */
const isHttpUrl = (v: string) => /^https?:\/\//i.test(v);
const HttpUrl = z.string().trim().url().refine(isHttpUrl, 'Only http(s) URLs are allowed');
const OptionalHttpUrl = z.string().trim().url().refine(isHttpUrl, 'Only http(s) URLs are allowed')
  .optional().or(z.literal('')).transform((v) => v || undefined);

const MAX_SCRIPT_JS_CODE = 100 * 1024;
const MAX_SCRIPT_STEPS = 500;
const MAX_BOARD_PHOTO_BYTES = 8 * 1024 * 1024;

const CreateAccountGroupBody = z.object({
  name: z.string().min(1).max(200),
  niche: z.string().min(1).max(200),
  timezone: z.string().max(50).default('UTC'),
  maxPostsPerDay: z.number().int().min(1).max(100).default(3),
  staggerMinutes: z.number().int().min(1).max(1440).default(120),
  bgmPool: z.array(z.string().url()).default([]),
  enforceWarmup: z.boolean().default(false),
});

const UpdateAccountGroupBody = z.object({
  name: z.string().min(1).max(200).optional(),
  niche: z.string().min(1).max(200).optional(),
  timezone: z.string().max(50).optional(),
  maxPostsPerDay: z.number().int().min(1).max(100).optional(),
  staggerMinutes: z.number().int().min(1).max(1440).optional(),
  bgmPool: z.array(z.string().url()).optional(),
  enforceWarmup: z.boolean().optional(),
  isActive: z.boolean().optional(),
});

const BulkProxyBody = z.object({
  proxies: z.array(z.object({
    host: z.string().min(1),
    port: z.number().int().min(1).max(65535),
    type: z.enum(['http', 'https', 'socks5', 'residential', 'mobile']),
    country: z.string().optional(),
    city: z.string().optional(),
    username: z.string().optional(),
    password: z.string().optional(),
    maxAccounts: z.number().int().min(1).max(100).default(3),
  })).min(1).max(1000),
});

const BulkSocialAccountBody = z.object({
  accounts: z.array(z.object({
    platform: z.enum(['tiktok', 'instagram', 'youtube_shorts', 'postbridge']),
    accountName: z.string().min(1).max(200),
    // Publishing method: 'official' (OAuth) or 'private' (unofficial publisher).
    authMethod: z.enum(['official', 'private', 'device']).default('official'),
    // Official-path credentials.
    accessToken: z.string().optional(),
    refreshToken: z.string().optional(),
    expiresAt: z.string().datetime().optional(),
    igUserId: z.string().optional(),
    // Private-path credentials. Instagram: username+password (+ optional cookie,
    // techData). TikTok: sessionId/cookie for posting, and/or username+password
    // (+ twoFactorSeed / email+emailPassword) for the account record & future login.
    username: z.string().optional(),
    password: z.string().optional(),
    sessionId: z.string().optional(),
    cookie: z.string().optional(),
    techData: z.string().optional(),
    twoFactorSeed: z.string().optional(),
    email: z.string().optional(),
    emailPassword: z.string().optional(),
    emailOAuthRefreshToken: z.string().max(8192).optional(),
    emailOAuthClientId: z.string().uuid().optional(),
    imapHost: z.string().optional(),
    imapPort: z.number().int().min(1).max(65535).optional(),
    // Device-path: id of the phone as known to ADB (serial, see GET /devices on device-agent).
    deviceId: z.string().optional(),
    accountGroupId: z.string().uuid().optional(),
    niche: z.string().optional(),
    language: z.string().max(10).default('en'),
  })).min(1).max(500),
  autoAssign: z.boolean().default(true),
});

const SetCredentialsBody = z.object({
  authMethod: z.enum(['official', 'private', 'device']).default('private'),
  username: z.string().optional(),
  password: z.string().optional(),
  sessionId: z.string().optional(),
  cookie: z.string().optional(),
  techData: z.string().optional(),
  twoFactorSeed: z.string().optional(),
  email: z.string().optional(),
  emailPassword: z.string().optional(),
  emailOAuthRefreshToken: z.string().max(8192).optional(),
  emailOAuthClientId: z.string().uuid().optional(),
  imapHost: z.string().optional(),
  imapPort: z.number().int().min(1).max(65535).optional(),
  accessToken: z.string().optional(),
  deviceId: z.string().optional(),
});

const ProxySourceFields = {
  proxyId: z.string().uuid().optional(),
  host: z.string().trim().optional(),
  port: z.number().int().min(1).max(65535).optional(),
  username: z.string().optional(),
  password: z.string().optional(),
  type: z.enum(['http', 'https', 'socks5', 'residential', 'mobile']).optional(),
  rotateUrl: OptionalHttpUrl,
};

const hasProxySource = (data: { proxyId?: string; host?: string; port?: number }) =>
  Boolean(data.proxyId || (data.host && data.port));

const SetDeviceProxyBody = z.object({
  ...ProxySourceFields,
  // shared_sequential mode: also hand the shared proxy to this phone (default true)
  activate: z.boolean().optional(),
}).refine(hasProxySource, {
  message: 'Either proxyId or both host and port must be provided',
});

const TestProxyBody = z.object({ ...ProxySourceFields, deviceId: z.string().min(1).optional() }).refine(hasProxySource, {
  message: 'Either proxyId or both host and port must be provided',
});

const RotateDeviceIpBody = z.object({
  rotateUrl: OptionalHttpUrl,
  cooldownMs: z.number().int().min(0).max(30000).optional(),
});

const RestartNetworkBody = z.object({
  deviceId: z.string().min(1).optional(),
  mode: z.enum(['ethernet', 'wifi', 'all']).default('ethernet'),
  targetDeviceIds: z.array(z.string()).optional(),
});

const BatchSetDeviceProxyBody = z.object({
  assignments: z.array(z.object({
    deviceId: z.string().min(1),
    host: z.string().min(1),
    port: z.number().int().min(1).max(65535),
    username: z.string().optional(),
    password: z.string().optional(),
    type: z.enum(['http', 'https', 'socks5', 'residential', 'mobile']).optional(),
    rotateUrl: OptionalHttpUrl,
  })).min(1),
});

const BatchCheckIpBody = z.object({
  deviceIds: z.array(z.string()).min(1),
});

const InstallApkBody = z.object({
  apkUrl: HttpUrl,
  targetDeviceIds: z.array(z.string()).min(1),
  reinstall: z.boolean().default(true),
  grantPermissions: z.boolean().default(true),
});

const BatchAppActionBody = z.object({
  action: z.enum(['uninstall', 'clear-data', 'force-stop', 'launch']),
  packageName: PackageName,
  targetDeviceIds: z.array(z.string()).min(1),
});

const RunScriptDispatchBody = z.object({
  engine: z.enum(['adb_flow', 'autojs']).default('adb_flow'),
  steps: z.array(z.any()).max(MAX_SCRIPT_STEPS).optional(),
  jsCode: z.string().max(MAX_SCRIPT_JS_CODE).optional(),
  targetDeviceIds: z.array(z.string()).min(1),
  variables: z.record(z.string()).optional(),
  scriptName: z.string().optional(),
});

const DeviceOrientationBody = z.object({
  orientation: z.union([z.literal(0), z.literal(1)]),
  targetDeviceIds: z.array(z.string()).optional(),
});

const DeviceAcceptDialogBody = z.object({
  targetDeviceIds: z.array(z.string()).optional(),
});

const DeviceGrantPermissionsBody = z.object({
  packageName: PackageName.optional(),
  targetDeviceIds: z.array(z.string()).optional(),
});


const ViewTargetBody = z.object({
  platform: z.enum(['instagram', 'tiktok']),
  targetUsername: z.string().min(1).max(100),
  watchDurationSeconds: z.number().int().min(5).max(300).default(25),
  scrollCount: z.number().int().min(1).max(20).default(3),
  likeProbability: z.number().min(0).max(1).default(0.3),
  checkIpFirst: z.boolean().default(true),
});

const WbWarmupBody = z.object({
  sku: z.union([z.string().min(1), z.number().int()]),
  dwellDurationSeconds: z.number().int().min(10).max(300).default(60),
  swipePhotos: z.boolean().default(true),
  readReviews: z.boolean().default(true),
  addToFavorites: z.boolean().default(true),
  checkIpFirst: z.boolean().default(true),
});

const AssignDeviceBody = z.object({
  socialAccountId: z.string().uuid(),
});


type PrivateCreds = {
  username?: string; password?: string; sessionId?: string; cookie?: string;
  techData?: string; twoFactorSeed?: string; email?: string; emailPassword?: string;
};


/**
 * Build the private-publisher session blob from import/credential input.
 * Stored encrypted; the publisher microservice reads it to log in.
 * Returns { session, note } — note surfaces a non-fatal caveat (e.g. a TikTok
 * account stored without a posting session).
 */
function buildPrivateSession(platform: string, acc: PrivateCreds): { session: Record<string, unknown>; note?: string } {
  if (platform === 'instagram') {
    if (!acc.username || !acc.password) {
      throw new Error('Instagram private account needs username and password');
    }
    const session: Record<string, unknown> = { username: acc.username, password: acc.password };
    const sid = acc.sessionId || sessionidFromCookie(acc.cookie);
    if (sid) session.sessionid = sid;
    if (acc.cookie) session.cookie = acc.cookie;
    if (acc.techData) session.tech_data = acc.techData;
    return { session };
  }
  if (platform === 'tiktok') {
    const parsed = parseTikTokCookies(acc.cookie);
    const sid = acc.sessionId || parsed.sessionid;
    const session: Record<string, unknown> = {};
    if (sid) session.sessionid = sid;
    // Full cookie list authenticates the headless browser (preferred over sessionid alone).
    if (parsed.cookies?.length) session.cookies = parsed.cookies;
    else if (acc.cookie) session.cookie = acc.cookie;
    // Store login material for the account record + future automated login.
    if (acc.username) session.username = acc.username;
    if (acc.password) session.password = acc.password;
    if (acc.twoFactorSeed) session.two_factor_seed = acc.twoFactorSeed;
    if (acc.email) session.email = acc.email;
    if (acc.emailPassword) session.email_password = acc.emailPassword;
    if (Object.keys(session).length === 0) {
      throw new Error('TikTok private account needs a sessionId/cookie or username+password');
    }
    // Posting via tiktok-uploader needs a sessionid or a cookie list.
    const postReady = Boolean(sid || parsed.cookies?.length);
    const note = postReady ? undefined
      : 'stored without posting session — add a TikTok sessionid/cookie before publishing';
    return { session, note };
  }
  throw new Error(`Private publishing is not supported for platform "${platform}"`);
}

// ── Device fingerprint generator ─────────────────────────────────────────────

const USER_AGENTS = [
  'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Mobile/15E148 Safari/604.1',
  'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Mobile Safari/537.36',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1',
];

/**
 * Build a proxy connection URL from a Proxy record for use by the publish worker.
 * Password is stored encrypted, so decrypt it here.
 */
function buildProxyUrl(proxy: {
  type: string;
  host: string;
  port: number;
  username: string | null;
  password: string | null;
}): string {
  const scheme = proxy.type === 'socks5' ? 'socks5' : 'http';
  const auth = proxy.username
    ? `${encodeURIComponent(proxy.username)}:${encodeURIComponent(proxy.password ? decrypt(proxy.password) : '')}@`
    : '';
  return `${scheme}://${auth}${proxy.host}:${proxy.port}`;
}

/**
 * Strip userinfo (username:password) from a proxy URL so it is safe to return to API clients.
 * Returns `scheme://host:port`, or null when absent / unparseable.
 */
export function maskProxyUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}`;
  } catch {
    return null;
  }
}

// ── Proxy host validation (anti-SSRF / blind port-scan) ─────────────────────

function ipv4ToParts(ip: string): number[] | null {
  const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((n) => n <= 255) ? parts : null;
}

function isPrivateIPv4(p: number[]): boolean {
  const [a, b] = p;
  return (
    a === 0 ||                              // 0.0.0.0/8
    a === 10 ||                             // 10/8
    a === 127 ||                            // loopback
    (a === 100 && b >= 64 && b <= 127) ||   // CGNAT 100.64/10
    (a === 169 && b === 254) ||             // link-local
    (a === 172 && b >= 16 && b <= 31) ||    // 172.16/12
    (a === 192 && b === 168) ||             // 192.168/16
    a >= 224                                // multicast / reserved / broadcast
  );
}

/** Expand an IPv6 literal to 8 hextets (handles `::` and an embedded IPv4 tail). */
function ipv6ToHextets(ip: string): number[] | null {
  let s = ip.split('%')[0].toLowerCase();
  const tail = s.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (tail) {
    const v4 = ipv4ToParts(tail[1]);
    if (!v4) return null;
    s = s.slice(0, -tail[1].length) + ((v4[0] << 8) | v4[1]).toString(16) + ':' + ((v4[2] << 8) | v4[3]).toString(16);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const groups = [...head, ...Array(fill).fill('0'), ...rest].map((g) => parseInt(g, 16));
  return groups.length === 8 && groups.every((n) => Number.isInteger(n) && n >= 0 && n <= 0xffff) ? groups : null;
}

/** True for loopback / private / link-local / CGNAT / unspecified / multicast IP literals. Unparseable → true. */
export function isPrivateIp(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    const p = ipv4ToParts(ip);
    return !p || isPrivateIPv4(p);
  }
  if (v === 6) {
    const h = ipv6ToHextets(ip);
    if (!h) return true;
    if (h.every((x) => x === 0)) return true;                        // ::
    if (h.slice(0, 7).every((x) => x === 0) && h[7] === 1) return true; // ::1
    if ((h[0] & 0xfe00) === 0xfc00) return true;                     // fc00::/7
    if ((h[0] & 0xffc0) === 0xfe80) return true;                     // fe80::/10
    if ((h[0] & 0xff00) === 0xff00) return true;                     // multicast
    // IPv4-mapped (::ffff:a.b.c.d) / IPv4-compatible (::a.b.c.d) → judge by the embedded v4
    if (h.slice(0, 5).every((x) => x === 0) && (h[5] === 0xffff || h[5] === 0)) {
      return isPrivateIPv4([h[6] >> 8, h[6] & 0xff, h[7] >> 8, h[7] & 0xff]);
    }
    return false;
  }
  return true;
}

/**
 * Static check of a proxy host (no DNS): rejects private IP literals, bare single-label
 * names (docker service names: postgres, redis, minio …) and non-canonical numeric IPs.
 * Returns an error message, or null when the host looks acceptable.
 */
export function checkProxyHostStatic(rawHost: string): string | null {
  const host = rawHost.trim().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) return 'Proxy host is empty';
  if (isIP(host)) {
    return isPrivateIp(host) ? `Proxy host ${host} is a private/internal address` : null;
  }
  if (!host.includes('.')) return `Proxy host "${host}" is a single-label (internal) hostname`;
  // 2130706433, 0x7f.1, 127.1 … — numeric forms that resolvers turn into IPs
  if (/^(0x[0-9a-f]+|\d+)(\.(0x[0-9a-f]+|\d+))*$/i.test(host)) {
    return `Proxy host "${host}" is not a valid public address`;
  }
  return null;
}

/**
 * Full check for outbound connects from the API container: static rules plus DNS resolution
 * of ALL addresses (any private result rejects). Returns the address to connect to so the
 * socket can't be re-pointed by a second (rebinding) lookup.
 */
export async function resolvePublicProxyHost(
  rawHost: string,
): Promise<{ ok: true; address: string } | { ok: false; error: string }> {
  const staticErr = checkProxyHostStatic(rawHost);
  if (staticErr) return { ok: false, error: staticErr };
  const host = rawHost.trim().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (isIP(host)) return { ok: true, address: host };
  try {
    const addrs = await dnsLookup(host, { all: true });
    if (addrs.length === 0) return { ok: false, error: `Proxy host "${host}" does not resolve` };
    const bad = addrs.find((a) => isPrivateIp(a.address));
    if (bad) return { ok: false, error: `Proxy host "${host}" resolves to a private/internal address` };
    return { ok: true, address: addrs[0].address };
  } catch {
    return { ok: false, error: `Proxy host "${host}" does not resolve` };
  }
}

type ProxyRow = { id: string; type: string; host: string; port: number; username: string | null; password: string | null };

/**
 * Proxy.type keeps the wire protocol when the farm detected it (socks5 must stay socks5 for
 * proxyUrl), otherwise the declared category (mobile / residential / http).
 */
function resolveStoredProxyType(declared?: string, detected?: string, fallback = 'http'): string {
  if (detected === 'socks5') return 'socks5';
  if (detected === 'http') return declared && declared !== 'socks5' ? declared : 'http';
  return declared ?? fallback;
}

/** Resolve a request's proxy source (pool record or raw fields) into a full config for the agent. */
async function resolveProxySource(
  tenantId: string,
  body: {
    proxyId?: string;
    host?: string;
    port?: number;
    username?: string;
    password?: string;
    type?: DeviceProxyConfig['type'];
    rotateUrl?: string;
  },
): Promise<{ cfg: DeviceProxyConfig; record: ProxyRow | null } | null> {
  if (body.proxyId) {
    const p = await db.proxy.findFirst({ where: { id: body.proxyId, tenantId } });
    if (!p) return null;
    return {
      record: p,
      cfg: {
        host: p.host,
        port: p.port,
        username: p.username ?? undefined,
        password: p.password ? decrypt(p.password) : undefined,
        type: p.type as DeviceProxyConfig['type'],
        rotateUrl: body.rotateUrl,
      },
    };
  }
  return {
    record: null,
    cfg: {
      host: body.host!,
      port: body.port!,
      username: body.username?.trim() || undefined,
      password: body.password || undefined,
      type: body.type,
      rotateUrl: body.rotateUrl,
    },
  };
}

/**
 * Keep the tenant's proxy pool in sync with what was applied on the farm: every proxy put on
 * a phone shows up under Proxies (and is reused instead of duplicated).
 */
async function upsertProxyRecord(tenantId: string, cfg: DeviceProxyConfig, detectedProtocol?: string): Promise<ProxyRow> {
  const username = cfg.username?.trim() || null;
  const existing = await db.proxy.findFirst({ where: { tenantId, host: cfg.host, port: cfg.port, username } });
  const type = resolveStoredProxyType(cfg.type, detectedProtocol, existing?.type ?? 'http');
  if (existing) {
    return db.proxy.update({
      where: { id: existing.id },
      data: {
        type,
        isActive: true,
        failCount: 0,
        lastError: null,
        healthCheckAt: new Date(),
        ...(cfg.password ? { password: encrypt(cfg.password) } : {}),
      },
    });
  }
  return db.proxy.create({
    data: {
      tenantId,
      host: cfg.host,
      port: cfg.port,
      type,
      username,
      password: cfg.password ? encrypt(cfg.password) : null,
      healthCheckAt: new Date(),
    },
  });
}

/**
 * Accounts that live on a phone use that phone's network, so their proxy link must follow the
 * phone's proxy. Keeps Proxy.assignedAccounts consistent. `proxy = null` unlinks.
 */
async function linkDeviceAccountsToProxy(tenantId: string, deviceId: string, proxy: ProxyRow | null): Promise<number> {
  const accounts = await db.socialAccount.findMany({
    where: { tenantId, deviceId },
    select: { id: true, proxyId: true },
  });
  if (accounts.length === 0) return 0;
  const proxyUrl = proxy ? buildProxyUrl(proxy) : null;
  await db.$transaction(async (tx) => {
    for (const acc of accounts) {
      if (acc.proxyId !== (proxy?.id ?? null)) {
        if (acc.proxyId) {
          await tx.proxy.updateMany({
            where: { id: acc.proxyId, assignedAccounts: { gt: 0 } },
            data: { assignedAccounts: { decrement: 1 } },
          });
        }
        if (proxy) {
          await tx.proxy.update({ where: { id: proxy.id }, data: { assignedAccounts: { increment: 1 } } });
        }
      }
      await tx.socialAccount.update({ where: { id: acc.id }, data: { proxyId: proxy?.id ?? null, proxyUrl } });
    }
  });
  return accounts.length;
}

/**
 * Pick a proxy for a new account of `platform`, enforcing "one account per
 * platform per proxy" (so a single proxy hosts at most 1 TikTok + 1 Instagram +
 * 1 YouTube …). Prefers proxies that ALREADY host accounts of other platforms so
 * the fleet pairs up (1 TikTok + 1 IG on the same IP) instead of scattering.
 * Returns the proxy row or null when none is free for this platform.
 */
async function pickProxyForPlatform(
  tx: typeof db,
  tenantId: string,
  platform: string,
): Promise<{ id: string; type: string; host: string; port: number; username: string | null; password: string | null } | null> {
  const proxy = await tx.proxy.findFirst({
    where: {
      tenantId,
      isActive: true,
      assignedAccounts: { lt: tx.proxy.fields.maxAccounts },
      accounts: { none: { platform: platform as any } }, // no same-platform account yet
    },
    // Most-loaded-but-still-free first → completes 1-of-each-platform pairings.
    orderBy: [{ assignedAccounts: 'desc' }],
    select: { id: true, type: true, host: true, port: true, username: true, password: true },
  });
  return proxy;
}

function generateFingerprint() {
  return {
    deviceId: randomUUID(),
    userAgent: USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)],
    screenResolution: ['1080x1920', '1170x2532', '1080x2400'][Math.floor(Math.random() * 3)],
    osVersion: ['Android 14', 'Android 13', 'iOS 17.1', 'iOS 16.6'][Math.floor(Math.random() * 4)],
    appVersion: ['30.5.0', '31.1.2', '29.8.1'][Math.floor(Math.random() * 3)],
    language: 'en-US',
    carrier: ['Verizon', 'T-Mobile', 'AT&T', 'O2', 'Vodafone'][Math.floor(Math.random() * 5)],
  };
}

// ── Farm access ─────────────────────────────────────────────────────────────

const FARM_PREFIX = '/api/v1/farm';
const APK_DOWNLOAD_ROUTE = `${FARM_PREFIX}/apks/download`;
const APK_URL_PURPOSE = 'farm-apk-download';
const APK_URL_TTL_SEC = 6 * 60 * 60;

/** Routes that reach the device-agent (or schedule work on it). */
function isFarmDeviceRoute(route: string): boolean {
  const p = route.startsWith(FARM_PREFIX) ? route.slice(FARM_PREFIX.length) : route;
  return (
    /^\/(devices|network|apks|apps|schedules)(\/|$)/.test(p) ||
    p === '/scripts/run' ||
    /^\/proxies\/batch-/.test(p) ||
    /^\/social-accounts\/:id\/(device-login|test-email|submit-code)$/.test(p)
  );
}

/** First deviceId (of `deviceIds`) already bound to a SocialAccount of ANOTHER tenant, if any. */
async function findForeignDeviceBinding(tenantId: string, deviceIds: string[]): Promise<string | null> {
  if (deviceIds.length === 0) return null;
  const taken = await db.socialAccount.findFirst({
    where: { deviceId: { in: deviceIds }, tenantId: { not: tenantId } },
    select: { deviceId: true },
  });
  return taken?.deviceId ?? null;
}

// ── Routes ──────────────────────────────────────────────────────────────────

export async function accountFarmRoutes(app: FastifyInstance) {
  // All farm routes require JWT authentication, except the APK download the device-agent
  // fetches (it carries an HMAC signature instead). Match on the route *pattern*, never on
  // request.url: the raw URL includes the query string and is attacker-controlled.
  app.addHook('preHandler', async (request, reply) => {
    const route = request.routeOptions.url ?? '';
    if (route === APK_DOWNLOAD_ROUTE) return;
    await app.authenticate(request, reply);
    if (reply.sent) return;
    // Routes that drive the shared physical phone farm are not tenant-scoped,
    // so only super_admins / explicitly allowed tenants may use them.
    if (isFarmDeviceRoute(route) && !hasFarmAccess(request.user)) {
      return reply.code(403).send({ error: 'Forbidden', message: 'Нет доступа к телефонной ферме' });
    }
  });

  // ── Account Groups ─────────────────────────────────────────────────────────

  app.post('/account-groups', async (request, reply) => {
    const { tenantId } = request.user;
    const body = CreateAccountGroupBody.parse(request.body);
    const group = await db.accountGroup.create({
      data: { ...body, tenantId },
    });
    logger.info({ groupId: group.id, tenantId }, 'AccountGroup created');
    return reply.status(201).send(group);
  });

  app.get('/account-groups', async (request, reply) => {
    const { tenantId } = request.user;
    const { isActive } = z.object({ isActive: z.enum(['true', 'false']).optional() }).parse(request.query);
    const groups = await db.accountGroup.findMany({
      where: {
        tenantId,
        ...(isActive !== undefined ? { isActive: isActive === 'true' } : {}),
      },
      include: { _count: { select: { accounts: true } } },
      orderBy: { createdAt: 'desc' },
    });
    return reply.send(groups);
  });

  app.put('/account-groups/:id', async (request, reply) => {
    const { tenantId } = request.user;
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const body = UpdateAccountGroupBody.parse(request.body);
    const group = await db.accountGroup.updateMany({
      where: { id, tenantId },
      data: body,
    });
    if (group.count === 0) return reply.status(404).send({ error: 'Group not found' });
    return reply.send({ updated: group.count });
  });

  app.delete('/account-groups/:id', async (request, reply) => {
    const { tenantId } = request.user;
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    await db.accountGroup.deleteMany({ where: { id, tenantId } });
    return reply.status(204).send();
  });

  // ── Proxies ────────────────────────────────────────────────────────────────

  app.post('/proxies/bulk', async (request, reply) => {
    const { tenantId } = request.user;
    const { proxies } = BulkProxyBody.parse(request.body);
    // Farm operators (trusted) may use LAN proxies; everyone else gets only public hosts.
    if (!hasFarmAccess(request.user)) {
      const bad: string[] = [];
      for (const p of proxies) {
        const err = checkProxyHostStatic(p.host);
        if (err) bad.push(err);
      }
      if (bad.length > 0) {
        return reply.status(400).send({
          error: 'Invalid proxy host',
          message: `${bad.length} proxy host(s) rejected: ${[...new Set(bad)].slice(0, 5).join('; ')}`,
        });
      }
    }
    const created = await db.proxy.createMany({
      data: proxies.map((p) => ({
        ...p,
        tenantId,
        password: p.password ? encrypt(p.password) : undefined,
      })),
      skipDuplicates: false,
    });
    logger.info({ count: created.count, tenantId }, 'Proxies bulk imported');
    return reply.status(201).send({ imported: created.count });
  });

  app.get('/proxies', async (request, reply) => {
    const { tenantId } = request.user;
    const { isActive, country, limit } = z.object({
      isActive: z.enum(['true', 'false']).optional(),
      country: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(2000).default(500),
    }).parse(request.query);

    const proxies = await db.proxy.findMany({
      where: {
        tenantId,
        ...(isActive !== undefined ? { isActive: isActive === 'true' } : {}),
        ...(country ? { country: { equals: country, mode: 'insensitive' } } : {}),
      },
      include: { _count: { select: { accounts: true } } },
      orderBy: [{ isActive: 'desc' }, { assignedAccounts: 'asc' }],
      take: limit,
    });
    // Never expose proxy passwords
    return reply.send(proxies.map((p: any) => { const { password: _pw, ...rest } = p; return rest; }));
  });

  app.post('/proxies/:id/health-check', async (request, reply) => {
    const { tenantId } = request.user;
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const proxy = await db.proxy.findFirst({ where: { id, tenantId } });
    if (!proxy) return reply.status(404).send({ error: 'Proxy not found' });

    // The connect originates from the API container: never let it reach internal services.
    // Farm operators (trusted) may check LAN proxies.
    let target = proxy.host;
    if (!hasFarmAccess(request.user)) {
      const resolved = await resolvePublicProxyHost(proxy.host);
      if (!resolved.ok) {
        await db.proxy.update({ where: { id }, data: { healthCheckAt: new Date(), lastError: resolved.error.slice(0, 500) } });
        return reply.send({ id, ok: false, error: resolved.error });
      }
      target = resolved.address;
    }

    // Simple TCP connectivity check
    const net = await import('net');
    const ok = await new Promise<boolean>((resolve) => {
      const socket = new net.Socket();
      socket.setTimeout(5000);
      socket.once('connect', () => { socket.destroy(); resolve(true); });
      socket.once('error', () => resolve(false));
      socket.once('timeout', () => { socket.destroy(); resolve(false); });
      socket.connect(proxy.port, target);
    });

    await db.proxy.update({
      where: { id },
      data: {
        healthCheckAt: new Date(),
        ...(ok ? { failCount: 0 } : { failCount: { increment: 1 }, lastError: 'Connection timeout' }),
        ...(ok ? {} : { isActive: proxy.failCount >= 2 ? false : undefined }),
      },
    });

    return reply.send({ id, ok });
  });

  // ── Auto-assign proxies to accounts that don't have one ─────────────────────
  // Enforces "1 account per platform per proxy". Idempotent — accounts that
  // already have a proxy are left untouched.
  app.post('/proxies/auto-assign', async (request, reply) => {
    const { tenantId } = request.user;

    const unassigned = await db.socialAccount.findMany({
      where: { tenantId, isActive: true, proxyId: null },
      select: { id: true, platform: true },
      orderBy: { createdAt: 'asc' },
    });

    let assigned = 0;
    const noProxyFor: string[] = [];
    for (const acc of unassigned) {
      const proxy = await pickProxyForPlatform(db, tenantId, acc.platform);
      if (!proxy) { noProxyFor.push(acc.platform); continue; }
      await db.$transaction([
        db.socialAccount.update({
          where: { id: acc.id },
          data: { proxyId: proxy.id, proxyUrl: buildProxyUrl(proxy) },
        }),
        db.proxy.update({
          where: { id: proxy.id },
          data: { assignedAccounts: { increment: 1 } },
        }),
      ]);
      assigned++;
    }

    logger.info({ tenantId, assigned, unassigned: unassigned.length }, 'Proxies auto-assigned');
    return reply.send({
      assigned,
      remaining: unassigned.length - assigned,
      note: noProxyFor.length
        ? `Не хватило свободных прокси для платформ: ${[...new Set(noProxyFor)].join(', ')} (нужен ещё 1 прокси на каждый такой аккаунт)`
        : undefined,
    });
  });

  // ── Social Accounts Bulk Import with Auto-Assignment ───────────────────────

  app.post('/social-accounts/bulk', async (request, reply) => {
    const { tenantId } = request.user;
    const { accounts, autoAssign } = BulkSocialAccountBody.parse(request.body);

    // Binding an account to a physical phone is a farm operation: workers will drive that device.
    const deviceIds = [...new Set(accounts.map((a) => a.deviceId?.trim()).filter((d): d is string => !!d))];
    if (accounts.some((a) => a.authMethod === 'device') || deviceIds.length > 0) {
      if (!hasFarmAccess(request.user)) {
        return reply.code(403).send({ error: 'Forbidden', message: 'Нет доступа к телефонной ферме' });
      }
      const conflict = await findForeignDeviceBinding(tenantId, deviceIds);
      if (conflict) return reply.status(409).send({ error: 'Conflict', message: `Устройство ${conflict} уже привязано к аккаунту другого тенанта` });
    }

    // Reject unknown / foreign account groups up front instead of storing a dangling id.
    const groupIds = [...new Set(accounts.map((a) => a.accountGroupId).filter((g): g is string => !!g))];
    const groupsById = new Map<string, any>();
    if (groupIds.length > 0) {
      const groups = await db.accountGroup.findMany({ where: { id: { in: groupIds }, tenantId } });
      for (const g of groups) groupsById.set(g.id, g);
      const missing = groupIds.filter((g) => !groupsById.has(g));
      if (missing.length > 0) {
        return reply.status(400).send({ error: 'Invalid accountGroupId', message: `Группа аккаунтов не найдена: ${missing.slice(0, 5).join(', ')}` });
      }
    }

    const results: Array<{ accountName: string; status: 'created' | 'failed'; error?: string; note?: string }> = [];

    for (const acc of accounts) {
      try {
        let accountGroupId = acc.accountGroupId ?? null;
        let groupRecord: any = null;
        let proxyId: string | null = null;
        let deviceFingerprint: any = null;
        let timezone = 'UTC';

        // Build proxyUrl string used by the publish worker (decrypt password for URL)
        let proxyUrl: string | null = null;

        if (accountGroupId) {
          groupRecord = groupsById.get(accountGroupId) ?? null;
          if (groupRecord) timezone = groupRecord.timezone;
        }
        // Auto-assign a proxy per the "1 account per platform per proxy" rule
        // (independent of group — every private account should get its own IP).
        if (autoAssign && acc.authMethod !== 'device') {
          const proxy = await pickProxyForPlatform(db, tenantId, acc.platform);
          if (proxy) {
            proxyId = proxy.id;
            proxyUrl = buildProxyUrl(proxy);
          }
          deviceFingerprint = generateFingerprint();
        }

        // Resolve credentials per publishing method.
        let accessTokenEnc: string;
        let sessionDataEnc: string | undefined;
        let importNote: string | undefined;
        if (acc.authMethod === 'private') {
          const { session, note } = buildPrivateSession(acc.platform, acc); // throws → recorded as failed below
          sessionDataEnc = encrypt(JSON.stringify(session));
          accessTokenEnc = encrypt('private'); // placeholder (column is NOT NULL)
          importNote = note;
        } else if (acc.authMethod === 'device') {
          accessTokenEnc = encrypt('device');
          const cookieNormalized = parseCookiePairs(acc.cookie);
          if (acc.username || acc.password || acc.email || acc.emailPassword || cookieNormalized) {
            sessionDataEnc = encrypt(JSON.stringify({
              username: acc.username || acc.accountName,
              password: acc.password,
              email: acc.email,
              emailPassword: acc.emailPassword,
              twoFactorSeed: acc.platform === 'instagram' ? acc.twoFactorSeed : undefined,
              emailOAuthRefreshToken: acc.emailOAuthRefreshToken,
              emailOAuthClientId: acc.emailOAuthClientId,
              imapHost: acc.imapHost,
              imapPort: acc.imapPort,
              // Bought accounts: the cookie jar lets the board enter without confirmations.
              cookieNormalized,
              loginStatus: cookieNormalized ? 'cookie_ready' : 'needs_login',
            }));
            if (cookieNormalized) importNote = `загружено cookie: ${Object.keys(cookieNormalized).length}`;
          }
        } else {
          if (!acc.accessToken) throw new Error('Official account needs accessToken');
          accessTokenEnc = encrypt(acc.accessToken);
        }

        await db.socialAccount.create({
          data: {
            tenantId,
            platform: acc.platform,
            accountName: acc.accountName,
            authMethod: acc.authMethod,
            deviceId: acc.deviceId?.trim() || undefined,
            accessToken: accessTokenEnc,
            sessionData: sessionDataEnc,
            refreshToken: acc.refreshToken ? encrypt(acc.refreshToken) : undefined,
            expiresAt: acc.expiresAt ? new Date(acc.expiresAt) : undefined,
            igUserId: acc.igUserId,
            accountGroupId,
            proxyId,
            proxyUrl: proxyUrl ?? undefined,
            deviceFingerprint: deviceFingerprint ?? undefined,
            niche: acc.niche ?? groupRecord?.niche,
            language: acc.language,
            actionLimits: { maxPostsPerDay: groupRecord?.maxPostsPerDay ?? 3 },
          },
        });

        // Increment proxy counter
        if (proxyId) {
          await db.proxy.update({
            where: { id: proxyId },
            data: { assignedAccounts: { increment: 1 } },
          });
        }

        results.push({ accountName: acc.accountName, status: 'created', ...(importNote ? { note: importNote } : {}) });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn({ err: msg, accountName: acc.accountName }, 'Bulk import failed for account');
        results.push({ accountName: acc.accountName, status: 'failed', error: msg });
      }
    }

    return reply.status(201).send({ imported: results.filter((r) => r.status === 'created').length, results });
  });

  // ── Set / update an account's publishing method + credentials ─────────────

  app.put('/social-accounts/:id/credentials', async (request, reply) => {
    const { tenantId } = request.user;
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const body = SetCredentialsBody.parse(request.body);

    // Binding an account to a physical phone is a farm operation: workers will drive that device.
    const bodyDeviceId = body.deviceId?.trim() || undefined;
    if (body.authMethod === 'device' || bodyDeviceId) {
      if (!hasFarmAccess(request.user)) {
        return reply.code(403).send({ error: 'Forbidden', message: 'Нет доступа к телефонной ферме' });
      }
      if (bodyDeviceId) {
        const conflict = await findForeignDeviceBinding(tenantId, [bodyDeviceId]);
        if (conflict) return reply.status(409).send({ error: 'Conflict', message: `Устройство ${conflict} уже привязано к аккаунту другого тенанта` });
      }
    }

    const account = await db.socialAccount.findFirst({
      where: { id, tenantId, deletedAt: null },
      select: { id: true, platform: true },
    });
    if (!account) return reply.status(404).send({ error: 'Account not found' });

    const data: Record<string, unknown> = { authMethod: body.authMethod };
    let credNote: string | undefined;
    if (body.authMethod === 'private') {
      try {
        const { session, note } = buildPrivateSession(account.platform, body);
        data.sessionData = encrypt(JSON.stringify(session));
        data.accessToken = encrypt('private');
        credNote = note;
      } catch (err: unknown) {
        return reply.status(400).send({ error: err instanceof Error ? err.message : 'Invalid credentials' });
      }
    } else if (body.authMethod === 'device') {
      if (!bodyDeviceId) return reply.status(400).send({ error: 'Device account needs deviceId (ADB device serial)' });
      data.deviceId = bodyDeviceId;
      data.accessToken = encrypt('device');

      // Preserve existing credentials if partially updated
      let existingCreds: any = {};
      const existingAcc = await db.socialAccount.findUnique({ where: { id }, select: { sessionData: true } });
      if (existingAcc?.sessionData) {
        try { existingCreds = JSON.parse(decrypt(existingAcc.sessionData)); } catch {}
      }

      const mergedUsername = body.username ?? existingCreds.username;
      const mergedPassword = (body.password !== undefined && body.password !== '') ? body.password : existingCreds.password;
      const mergedEmail = (body.email !== undefined && body.email !== '') ? body.email : existingCreds.email;
      const mergedEmailPassword = (body.emailPassword !== undefined && body.emailPassword !== '') ? body.emailPassword : existingCreds.emailPassword;
      const mergedImapHost = (body.imapHost !== undefined && body.imapHost !== '') ? body.imapHost : existingCreds.imapHost;
      const mergedImapPort = body.imapPort ?? existingCreds.imapPort;
      const mergedCookies = body.cookie ? parseCookiePairs(body.cookie) : existingCreds.cookieNormalized;

      if (mergedUsername || mergedPassword || mergedEmail || mergedEmailPassword || mergedCookies) {
        data.sessionData = encrypt(JSON.stringify({
          ...existingCreds,
          username: mergedUsername,
          password: mergedPassword,
          email: mergedEmail,
          emailPassword: mergedEmailPassword,
          twoFactorSeed: body.twoFactorSeed || existingCreds.twoFactorSeed,
          emailOAuthRefreshToken: body.emailOAuthRefreshToken || existingCreds.emailOAuthRefreshToken,
          emailOAuthClientId: body.emailOAuthClientId || existingCreds.emailOAuthClientId,
          imapHost: mergedImapHost,
          imapPort: mergedImapPort,
          cookieNormalized: mergedCookies,
          loginStatus: body.cookie ? 'cookie_ready' : (existingCreds.loginStatus ?? 'needs_login'),
        }));
      }
    } else {
      if (!body.accessToken) return reply.status(400).send({ error: 'Official account needs accessToken' });
      data.accessToken = encrypt(body.accessToken);
      data.sessionData = null;
    }

    const updated = await db.socialAccount.updateMany({ where: { id, tenantId, deletedAt: null }, data });
    if (!updated.count) return reply.status(404).send({ error: 'Account not found' });
    logger.info({ accountId: id, authMethod: body.authMethod }, 'Account credentials updated');
    return reply.send({ updated: true, authMethod: body.authMethod, ...(credNote ? { note: credNote } : {}) });
  });

  // ── Store device-account cookies (skip auto-login on the board) ───────────

  const DeviceCookieBody = z.object({
    cookieNormalized: z.record(z.string()),
    platform: z.enum(['tiktok', 'instagram']).optional(),
  });

  /** Имя cookie по RFC 6265 — мусор из ручной вставки в базу платы не пускаем. */
  const COOKIE_NAME_RE = /^[A-Za-z0-9_.\-]{1,80}$/;
  const pickValidCookies = (raw: Record<string, string>) => Object.fromEntries(
    Object.entries(raw)
      .map(([name, value]) => [name.trim(), String(value ?? '').trim()] as const)
      .filter(([name, value]) => COOKIE_NAME_RE.test(name) && value.length > 0 && value.length <= 8192),
  );

  app.post('/social-accounts/:id/cookies', async (request, reply) => {
    const { tenantId } = request.user;
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const body = DeviceCookieBody.parse(request.body);

    const account = await db.socialAccount.findFirst({
      where: { id, tenantId, deletedAt: null },
      select: { id: true, platform: true, authMethod: true, deviceId: true, sessionData: true },
    });
    if (!account) return reply.status(404).send({ error: 'Account not found' });
    if (account.authMethod !== 'device') {
      return reply.status(400).send({ error: 'Cookies can only be stored for device-auth accounts' });
    }
    if (!account.deviceId) {
      return reply.status(400).send({ error: 'Account must be bound to a device first' });
    }

    let existing: Record<string, unknown> = {};
    if (account.sessionData) {
      try {
        const parsed = JSON.parse(decrypt(account.sessionData) || '{}');
        if (parsed && typeof parsed === 'object') existing = parsed as Record<string, unknown>;
      } catch {
        existing = {};
      }
    }

    const cookies = pickValidCookies(body.cookieNormalized ?? {});
    if (!Object.keys(cookies).length) {
      return reply.status(400).send({ error: 'Не найдено ни одной пары name=value с допустимым именем cookie' });
    }

    const merged = { ...existing, ...cookies, loginStatus: 'cookie_ready' };
    const updated = await db.socialAccount.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { sessionData: encrypt(JSON.stringify(merged)) },
    });
    if (!updated.count) return reply.status(404).send({ error: 'Account not found' });

    logger.info({ accountId: id, platform: account.platform, keys: Object.keys(cookies).length }, 'Device cookies stored');
    return reply.send({ updated: true, stored: Object.keys(cookies).length, account: { platform: account.platform, deviceId: account.deviceId } });
  });

  // ── Fully automatic warmup (profile autofill + feed watching + likes) ─────

  const WarmupToggleBody = z.object({ enabled: z.boolean() });
  const WarmupBulkBody = z.object({
    platform: z.enum(['tiktok', 'instagram']),
    enabled: z.boolean(),
  });
  const WarmupRunBody = z.object({
    fillProfile: z.boolean().optional(),
    videos: z.number().int().min(1).max(40).optional(),
    likes: z.number().int().min(0).max(20).optional(),
  });

  /** Прогрев идёт только по аккаунтам платформы на привязанной плате. */
  const warmupTarget = async (id: string, tenantId: string, reply: any) => {
    const account = await db.socialAccount.findFirst({
      where: { id, tenantId, deletedAt: null },
      select: {
        id: true, platform: true, authMethod: true, deviceId: true, accountName: true,
        sessionData: true, warmupStatus: true, warmupCount: true, warmupStartedAt: true,
        healthScore: true, niche: true,
      },
    });
    if (!account) { reply.status(404).send({ error: 'Account not found' }); return null; }
    if (account.authMethod !== 'device') { reply.status(400).send({ error: 'Прогрев на плате доступен только для аккаунтов с методом device' }); return null; }
    if (!account.deviceId) { reply.status(400).send({ error: 'Аккаунт не привязан к плате' }); return null; }
    if (account.platform !== 'tiktok' && account.platform !== 'instagram') {
      reply.status(400).send({ error: `Прогрев не поддерживается для платформы ${account.platform}` });
      return null;
    }
    return account;
  };

  app.patch('/social-accounts/:id/warmup', async (request, reply) => {
    const { tenantId } = request.user;
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const body = WarmupToggleBody.parse(request.body);
    const account = await warmupTarget(id, tenantId, reply);
    if (!account) return reply;

    const updated = await db.socialAccount.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { warmupEnabled: body.enabled, ...(body.enabled && !account.warmupStartedAt ? { warmupStartedAt: new Date() } : {}) },
    });
    if (!updated.count) return reply.status(404).send({ error: 'Account not found' });
    logger.info({ accountId: id, enabled: body.enabled }, 'Warmup toggled');
    return reply.send({ updated: true, warmupEnabled: body.enabled });
  });

  app.post('/farm/warmup/bulk', async (request, reply) => {
    const { tenantId } = request.user;
    const body = WarmupBulkBody.parse(request.body);
    const result = await db.socialAccount.updateMany({
      where: {
        tenantId, deletedAt: null, isActive: true,
        authMethod: 'device', platform: body.platform, deviceId: { not: null },
      },
      data: { warmupEnabled: body.enabled },
    });
    logger.info({ tenantId, platform: body.platform, enabled: body.enabled, count: result.count }, 'Warmup bulk toggled');
    return reply.send({ updated: result.count, warmupEnabled: body.enabled });
  });

  app.post('/farm/analytics/bulk', async (request, reply) => {
    const { tenantId } = request.user;
    const body = WarmupBulkBody.parse(request.body);
    const result = await db.socialAccount.updateMany({
      where: {
        tenantId, deletedAt: null, isActive: true,
        authMethod: 'device', platform: body.platform, deviceId: { not: null },
      },
      data: { analyticsEnabled: body.enabled },
    });
    logger.info({ tenantId, platform: body.platform, enabled: body.enabled, count: result.count }, 'Analytics bulk toggled');
    return reply.send({ updated: result.count, analyticsEnabled: body.enabled });
  });

  app.post('/social-accounts/:id/warmup', async (request, reply) => {
    const { tenantId } = request.user;
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const body = WarmupRunBody.parse(request.body ?? {});
    const account = await warmupTarget(id, tenantId, reply);
    if (!account) return reply;

    let creds: Record<string, unknown> = {};
    if (account.sessionData) {
      try { creds = JSON.parse(decrypt(account.sessionData)); } catch { creds = {}; }
    }
    const username = typeof creds.username === 'string' && creds.username.trim()
      ? creds.username.trim()
      : account.accountName;

    try {
      const res = await deviceAgentClient.warmup({
        deviceId: account.deviceId!,
        platform: account.platform as 'tiktok' | 'instagram',
        username,
        niche: account.niche ?? undefined,
        fillProfile: body.fillProfile,
        videos: body.videos,
        likes: body.likes,
        status: (account.warmupStatus as 'cold' | 'warming' | 'warm') ?? 'cold',
      });
      if (!res.ok) return reply.status(502).send(res);

      const nextCount = account.warmupCount + 1;
      const startedAt = account.warmupStartedAt ?? new Date();
      const daysSinceStart = (Date.now() - startedAt.getTime()) / 86_400_000;
      const status = account.warmupStatus === 'cold'
        ? 'warming'
        : account.warmupStatus === 'warming' && nextCount >= 5 && daysSinceStart >= 5 ? 'warm' : account.warmupStatus;

      await db.socialAccount.updateMany({
        where: { id, tenantId, deletedAt: null },
        data: {
          warmupCount: nextCount,
          warmupStatus: status,
          warmupStartedAt: startedAt,
          lastWarmupAt: new Date(),
          lastError: null,
          healthScore: Math.min(100, account.healthScore + 2),
          ...(res.profile?.filled.length ? { profileFilledAt: new Date() } : {}),
        },
      });

      const parts = [
        `видео: ${res.stats?.videosWatched ?? 0}`,
        `лайков: ${res.stats?.likesGiven ?? 0}`,
        res.profile?.filled.length ? `заполнено: ${res.profile.filled.join(', ')}` : '',
        !res.profile?.avatarPresent ? 'аватар не задан' : '',
      ].filter(Boolean);
      return reply.send({ ...res, detail: `Прогрев выполнен (${parts.join(', ')})` });
    } catch (err) {
      const detail = describeDeviceAgentError(err);
      await db.socialAccount.updateMany({ where: { id, tenantId, deletedAt: null }, data: { lastError: `warmup: ${detail}`.slice(0, 1000) } });
      return reply.status(502).send({ error: detail });
    }
  });

  // ── Auto-Login on Phone Farm Board ────────────────────────────────────────

  app.post('/social-accounts/:id/device-login', async (request, reply) => {
    const { tenantId } = request.user;
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);

    const account = await db.socialAccount.findFirst({
      where: { id, tenantId, deletedAt: null },
      include: { proxy: true },
    });
    if (!account) return reply.status(404).send({ error: 'Account not found' });
    if (account.authMethod !== 'device') {
      return reply.status(400).send({ error: 'Авторизация на телефоне доступна только для аккаунтов с методом device' });
    }
    if (!account.deviceId) {
      return reply.status(400).send({ error: 'К аккаунту не привязана плата фермы (укажите deviceId)' });
    }
    if (account.platform !== 'tiktok' && account.platform !== 'instagram') {
      return reply.status(400).send({ error: `Авто-вход не поддерживается для платформы ${account.platform}` });
    }

    let creds: any = {};
    if (account.sessionData) {
      try {
        creds = JSON.parse(decrypt(account.sessionData));
      } catch (e: any) {
        return reply.status(400).send({ error: `Не удалось прочитать учетные данные: ${e.message}` });
      }
    }

    const username = creds.username || account.accountName;
    const password = creds.password;

    // Bought accounts: a stored cookie jar is enough — no password, 2FA or captcha screen.
    const storedCookies: Record<string, string> | undefined =
      creds.cookieNormalized && typeof creds.cookieNormalized === 'object'
        ? (Object.fromEntries(
            Object.entries(creds.cookieNormalized as Record<string, unknown>)
              .filter(([k, v]) => k && typeof v === 'string' && v.length > 0),
          ) as Record<string, string>)
        : undefined;
    if (storedCookies && Object.keys(storedCookies).length) {
      try {
        const applied = await deviceAgentClient.applyCookies({
          deviceId: account.deviceId,
          platform: account.platform as 'tiktok' | 'instagram',
          cookies: storedCookies,
        });
        if (applied.ok) {
          const updatedCreds = {
            ...creds,
            lastLoginAt: new Date().toISOString(),
            loginStatus: 'logged_in',
            lastLoginError: undefined,
          };
          await db.socialAccount.updateMany({
            where: { id, tenantId, deletedAt: null },
            data: {
              sessionData: encrypt(JSON.stringify(updatedCreds)),
              lastError: null,
              healthScore: Math.max(account.healthScore, 70),
            },
          });
          return reply.send({
            ...applied,
            ok: true,
            detail: `Вход по загруженным cookie без подтверждений (cookie: ${applied.applied ?? 0}, shared_prefs: ${applied.prefsUpdated ?? 0})`,
          });
        }
        logger.warn({ accountId: id, detail: applied.detail }, 'Cookie substitution failed — falling back to password login');
      } catch (err: unknown) {
        logger.warn({ accountId: id, err: describeDeviceAgentError(err) }, 'Cookie substitution request failed — falling back to password login');
      }
    }

    try {
      const loginRes = await deviceAgentClient.loginAccount({
        deviceId: account.deviceId,
        platform: account.platform as 'tiktok' | 'instagram',
        username,
        password,
        twoFactorSeed: creds.twoFactorSeed,
        email: creds.email,
        emailPassword: creds.emailPassword,
        emailOAuthRefreshToken: creds.emailOAuthRefreshToken,
        emailOAuthClientId: creds.emailOAuthClientId,
        imapHost: creds.imapHost,
        imapPort: creds.imapPort,
      });

      const updatedCreds = {
        ...creds,
        lastLoginAt: new Date().toISOString(),
        loginStatus: loginRes.ok ? 'logged_in' : 'login_failed',
        lastLoginError: loginRes.ok ? undefined : (loginRes.error || loginRes.detail),
      };

      const updated = await db.socialAccount.updateMany({
        where: { id, tenantId, deletedAt: null },
        data: {
          sessionData: encrypt(JSON.stringify(updatedCreds)),
          lastError: loginRes.ok ? null : account.lastError?.startsWith('Требуется вход на плате')
            ? account.lastError : loginRes.detail,
          healthScore: loginRes.ok ? Math.max(account.healthScore, 70) : account.healthScore,
        },
      });
      if (!updated.count) return reply.status(404).send({ error: 'Account not found' });

      return reply.send(loginRes);
    } catch (err: unknown) {
      const msg = describeDeviceAgentError(err);
      return reply.status(deviceAgentErrorStatus(err)).send({
        ok: false,
        detail: msg,
        error: msg,
        message: msg,
      });
    }
  });

  app.post('/social-accounts/:id/test-email', async (request, reply) => {
    const { tenantId } = request.user;
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);

    const account = await db.socialAccount.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
    if (!account) return reply.status(404).send({ error: 'Account not found' });

    let creds: any = {};
    if (account.sessionData) {
      try {
        creds = JSON.parse(decrypt(account.sessionData));
      } catch {}
    }

    if (!creds.email || (!creds.emailPassword && !(creds.emailOAuthRefreshToken && creds.emailOAuthClientId))) {
      return reply.status(400).send({ error: 'Укажите данные доступа к почте. Для Outlook нужен Microsoft OAuth2.' });
    }

    try {
      const testRes = await deviceAgentClient.testEmail({
        email: creds.email,
        password: creds.emailPassword,
        oauthRefreshToken: creds.emailOAuthRefreshToken,
        oauthClientId: creds.emailOAuthClientId,
        host: creds.imapHost,
        port: creds.imapPort,
      });
      return reply.send(testRes);
    } catch (err: unknown) {
      const msg = describeDeviceAgentError(err);
      return reply.status(deviceAgentErrorStatus(err)).send({
        ok: false,
        error: msg,
        detail: msg,
        message: msg,
      });
    }
  });

  app.post('/social-accounts/:id/submit-code', async (request, reply) => {
    const { tenantId } = request.user;
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const { code } = z.object({ code: z.string().min(4).max(10) }).parse(request.body);

    const account = await db.socialAccount.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
    if (!account) return reply.status(404).send({ error: 'Account not found' });

    let creds: any = {};
    if (account.sessionData) {
      try {
        creds = JSON.parse(decrypt(account.sessionData));
      } catch {}
    }

    const deviceId = account.deviceId || creds.deviceId;
    if (!deviceId) {
      return reply.status(400).send({ error: 'К аккаунту не привязан телефон в ферме (deviceId)' });
    }

    try {
      const res = await deviceAgentClient.submitVerificationCode({
        deviceId,
        code,
        platform: account.platform as 'tiktok' | 'instagram',
        username: creds.username || account.accountName,
      });

      if (res.ok) {
        const updatedCreds = {
          ...creds,
          lastLoginAt: new Date().toISOString(),
          loginStatus: 'logged_in',
          lastLoginError: undefined,
        };
        const updated = await db.socialAccount.updateMany({
          where: { id, tenantId, deletedAt: null },
          data: {
            sessionData: encrypt(JSON.stringify(updatedCreds)),
            lastError: null,
            healthScore: Math.max(account.healthScore, 70),
          },
        });
        if (!updated.count) return reply.status(404).send({ error: 'Account not found' });
      }

      return reply.send(res);
    } catch (err: unknown) {
      const msg = describeDeviceAgentError(err);
      return reply.status(deviceAgentErrorStatus(err)).send({
        ok: false,
        detail: msg,
        error: msg,
        message: msg,
      });
    }
  });

  // ── Reset Daily Post Counts (call via cron every midnight per timezone) ────

  app.post('/social-accounts/reset-daily', async (request, reply) => {
    const { tenantId } = request.user;
    const { timezone } = z.object({ timezone: z.string().optional() }).parse(request.query);

    const where: any = { tenantId };
    if (timezone) {
      // Only reset accounts whose group timezone matches (or null timezone fallback)
      where.OR = [
        { accountGroup: { timezone } },
        { accountGroupId: null },
      ];
    }

    const updated = await db.socialAccount.updateMany({
      where,
      data: { dailyPostCount: 0 },
    });

    logger.info({ tenantId, timezone, updated: updated.count }, 'Daily post counts reset');
    return reply.send({ reset: updated.count });
  });

  // ── List Social Accounts with Farm Fields ──────────────────────────────────

  app.get('/social-accounts', async (request, reply) => {
    const { tenantId } = request.user;
    const { platform, accountGroupId, isActive, page, limit } = z.object({
      platform: z.enum(['tiktok', 'instagram', 'youtube_shorts', 'postbridge']).optional(),
      accountGroupId: z.string().uuid().optional(),
      isActive: z.enum(['true', 'false']).optional(),
      page: z.coerce.number().int().min(1).default(1),
      limit: z.coerce.number().int().min(1).max(200).default(50),
    }).parse(request.query);

    const where = {
      tenantId,
      deletedAt: null,
      ...(platform ? { platform } : {}),
      ...(accountGroupId ? { accountGroupId } : {}),
      ...(isActive !== undefined ? { isActive: isActive === 'true' } : {}),
    };

    const [rows, total] = await Promise.all([
      db.socialAccount.findMany({
        where,
        include: {
          accountGroup: { select: { name: true, enforceWarmup: true } },
          proxy: { select: { host: true, port: true, type: true } },
        },
        skip: (page - 1) * limit,
        take: limit,
        orderBy: { createdAt: 'desc' },
      }),
      db.socialAccount.count({ where }),
    ]);

    // Attach publish-readiness; strip secrets from the response.
    const accounts = rows.map(({ accessToken: _at, refreshToken: _rt, sessionData, ...a }) => {
      let devCreds: any = null;
      if (sessionData && a.authMethod === 'device') {
        try {
          devCreds = JSON.parse(decrypt(sessionData));
        } catch {}
      }
      const deviceAuthRequired = a.authMethod === 'device' && Boolean(a.lastError?.startsWith('Требуется вход на плате'));
      return {
        ...a,
        deviceAuthRequired,
        // proxyUrl embeds the decrypted proxy password — expose host:port only.
        proxyUrl: maskProxyUrl(a.proxyUrl),
        hasProxy: !!a.proxyUrl,
        deviceCredentials: devCreds ? {
          username: devCreds.username,
          hasPassword: Boolean(devCreds.password),
          email: devCreds.email,
          hasEmailPassword: Boolean(devCreds.emailPassword),
          hasTwoFactorSeed: Boolean(devCreds.twoFactorSeed),
          hasEmailOAuth: Boolean(devCreds.emailOAuthRefreshToken && devCreds.emailOAuthClientId),
          imapHost: devCreds.imapHost,
          imapPort: devCreds.imapPort,
          loginStatus: devCreds.loginStatus,
          lastLoginAt: devCreds.lastLoginAt,
          lastLoginError: devCreds.lastLoginError,
        } : null,
        readiness: computeReadiness({
          isActive: a.isActive, authMethod: a.authMethod, healthScore: a.healthScore,
          warmupStatus: a.warmupStatus, shadowBanDetected: a.shadowBanDetected,
          hasSession: !!sessionData, hasProxy: !!a.proxyUrl, expiresAt: a.expiresAt,
          enforceWarmup: a.accountGroup?.enforceWarmup ?? false, hasDeviceId: !!a.deviceId, deviceAuthRequired,
        }),
      };
    });

    return reply.send({ accounts, total, page, limit });
  });

  // ── Publish diagnostics — "why can't I publish" in one shot ─────────────────
  // Walks the whole chain (publisher service → accounts → sessions → proxies)
  // and returns a checklist with concrete fixes, so autopublish failures are
  // self-diagnosable instead of surfacing as cryptic per-post errors.
  app.get('/diagnostics', async (request, reply) => {
    const { tenantId } = request.user;

    // 1. Publisher microservice reachability (written to Redis by orchestrator).
    let publisher: { ok: boolean; reason?: string; url?: string; checkedAt?: string; stale?: boolean };
    try {
      const raw = await getRedis().get('kmmzavod:health:publisher');
      if (!raw) {
        publisher = { ok: false, reason: 'Нет данных о publisher (оркестратор не запущен или ещё не пинговал)', stale: true };
      } else {
        publisher = JSON.parse(raw);
      }
    } catch {
      publisher = { ok: false, reason: 'Не удалось прочитать статус publisher из Redis' };
    }

    // 2. Accounts breakdown by readiness (the same logic the workers apply).
    // Only the fields the checklist needs — never load tokens / sessionData blobs here.
    const rows = await db.socialAccount.findMany({
      where: { tenantId, deletedAt: null },
      select: {
        id: true, isActive: true, authMethod: true, healthScore: true, warmupStatus: true,
        shadowBanDetected: true, proxyUrl: true, expiresAt: true, deviceId: true, lastError: true,
        accountGroup: { select: { enforceWarmup: true } },
      },
    });
    const withSession = new Set(
      (await db.socialAccount.findMany({
        where: { tenantId, sessionData: { not: null } },
        select: { id: true },
      })).map((r) => r.id),
    );
    const blockerCounts: Record<string, number> = {};
    let canPublish = 0;
    for (const a of rows) {
      const r = computeReadiness({
        isActive: a.isActive, authMethod: a.authMethod, healthScore: a.healthScore,
        warmupStatus: a.warmupStatus, shadowBanDetected: a.shadowBanDetected,
        hasSession: withSession.has(a.id), hasProxy: !!a.proxyUrl, expiresAt: a.expiresAt,
        enforceWarmup: a.accountGroup?.enforceWarmup ?? false, hasDeviceId: !!a.deviceId,
        deviceAuthRequired: a.authMethod === 'device' && Boolean(a.lastError?.startsWith('Требуется вход на плате')),
      });
      if (r.canPublish) canPublish++;
      for (const b of r.blockers) blockerCounts[b] = (blockerCounts[b] ?? 0) + 1;
    }

    // 3. Proxy health.
    const [proxyTotal, proxyActive, accountsNoProxy] = await Promise.all([
      db.proxy.count({ where: { tenantId } }),
      db.proxy.count({ where: { tenantId, isActive: true } }),
      db.socialAccount.count({ where: { tenantId, isActive: true, proxyId: null } }),
    ]);

    // 4. Build the actionable checklist.
    const checks: Array<{ id: string; ok: boolean; label: string; fix?: string }> = [
      {
        id: 'accounts', ok: rows.length > 0,
        label: rows.length > 0 ? `Аккаунтов: ${rows.length}` : 'Нет аккаунтов',
        fix: rows.length > 0 ? undefined : 'Импортируйте аккаунты на вкладке Accounts',
      },
      {
        id: 'ready', ok: canPublish > 0,
        label: `Готовы публиковать: ${canPublish} из ${rows.length}`,
        fix: canPublish > 0 ? undefined
          : 'Ни один аккаунт не готов — см. причины ниже',
      },
      {
        id: 'proxies', ok: proxyTotal === 0 || accountsNoProxy === 0,
        label: proxyTotal === 0 ? 'Прокси не заданы' : `Аккаунтов без прокси: ${accountsNoProxy}`,
        fix: accountsNoProxy > 0 ? 'Нажмите «Распределить прокси» на вкладке Proxies' : undefined,
      },
    ];

    const hasPrivateAccounts = rows.some((a) => a.authMethod === 'private');
    if (hasPrivateAccounts) {
      checks.unshift({
        id: 'publisher', ok: publisher.ok,
        label: publisher.ok ? 'Сервис публикации (private) доступен' : 'Сервис публикации (private) недоступен',
        fix: publisher.ok ? undefined : (publisher.reason ?? 'Запустите: docker compose up -d publisher'),
      });
    }

    const hasDeviceAccounts = rows.some((a) => a.authMethod === 'device');
    if (hasDeviceAccounts) {
      let deviceAgentOk = true;
      let deviceAgentReason: string | undefined;
      try {
        const dRes = await deviceAgentClient.listDevices();
        deviceAgentOk = dRes.ok;
        if (!dRes.ok) deviceAgentReason = dRes.error;
      } catch (err) {
        deviceAgentOk = false;
        deviceAgentReason = describeDeviceAgentError(err);
      }
      checks.push({
        id: 'device-agent',
        ok: deviceAgentOk,
        label: deviceAgentOk ? 'Ферма телефонов (device-agent) подключена' : 'Ферма телефонов (device-agent) недоступна',
        fix: deviceAgentOk ? undefined : (deviceAgentReason ?? 'Проверьте туннель AmneziaWG и запуск device-agent на хост-ПК'),
      });
    }

    const canPublishNow = publisher.ok && canPublish > 0;
    return reply.send({
      canPublishNow,
      publisher,
      checks,
      accounts: { total: rows.length, ready: canPublish, blockers: blockerCounts },
      proxies: { total: proxyTotal, active: proxyActive, accountsWithoutProxy: accountsNoProxy },
    });
  });

  // ── Farm Metrics Dashboard ─────────────────────────────────────────────────

  app.get('/metrics', async (request, reply) => {
    const { tenantId } = request.user;

    const [
      totalAccounts,
      activeAccounts,
      shadowBannedAccounts,
      lowHealthAccounts,
      totalProxies,
      activeProxies,
      failedProxies,
    ] = await Promise.all([
      db.socialAccount.count({ where: { tenantId, deletedAt: null } }),
      db.socialAccount.count({ where: { tenantId, isActive: true } }),
      db.socialAccount.count({ where: { tenantId, deletedAt: null, shadowBanDetected: true } }),
      db.socialAccount.count({ where: { tenantId, deletedAt: null, healthScore: { lt: 30 } } }),
      db.proxy.count({ where: { tenantId } }),
      db.proxy.count({ where: { tenantId, isActive: true } }),
      db.proxy.count({ where: { tenantId, isActive: false } }),
    ]);

    // Health score buckets
    const healthBuckets = await db.socialAccount.groupBy({
      by: ['platform'],
      where: { tenantId, deletedAt: null },
      _avg: { healthScore: true },
      _count: { id: true },
    });

    // Daily post count today (approximate — resets via cron)
    const postsToday = await db.socialAccount.aggregate({
      where: { tenantId, deletedAt: null },
      _sum: { dailyPostCount: true },
    });

    return reply.send({
      accounts: {
        total: totalAccounts,
        active: activeAccounts,
        shadowBanned: shadowBannedAccounts,
        lowHealth: lowHealthAccounts,
        postsToday: postsToday._sum.dailyPostCount ?? 0,
        healthByPlatform: healthBuckets.map((b: any) => ({
          platform: b.platform,
          avgHealth: b._avg.healthScore ?? 0,
          count: b._count.id,
        })),
      },
      proxies: {
        total: totalProxies,
        active: activeProxies,
        failed: failedProxies,
      },
    });
  });

  // ── Physical Phone Farm (Motherboard Rack) Endpoints ───────────────────────

  app.get('/devices', async (request, reply) => {
    const { tenantId } = request.user;
    let farmResult: Awaited<ReturnType<typeof deviceAgentClient.listDevices>>;
    try {
      farmResult = await deviceAgentClient.listDevices();
    } catch (err) {
      const errMsg = describeDeviceAgentError(err);
      return reply.status(502).send({
        ok: false,
        message: errMsg,
        error: errMsg,
        devices: [],
      });
    }

    const accounts = await db.socialAccount.findMany({
      where: { tenantId, deviceId: { not: null } },
      include: {
        proxy: { select: { id: true, host: true, port: true, type: true, country: true } },
      },
    });
    const accountsByDeviceId = new Map<string, typeof accounts>();
    for (const a of accounts) {
      if (!a.deviceId) continue;
      const list = accountsByDeviceId.get(a.deviceId) ?? [];
      list.push(a);
      accountsByDeviceId.set(a.deviceId, list);
    }

    if (!farmResult.ok) {
      const errMsg = farmResult.error || 'device-agent вернул статус ok: false';
      return reply.status(502).send({
        ok: false,
        message: errMsg,
        error: errMsg,
        devices: [],
      });
    }

    let rawList: any[] = [];
    if (Array.isArray(farmResult.raw)) {
      rawList = farmResult.raw;
    } else if (farmResult.raw && typeof farmResult.raw === 'object') {
      const obj = farmResult.raw as any;
      rawList = Array.isArray(obj.data) ? obj.data : (Array.isArray(obj.devices) ? obj.devices : []);
    }

    const proxies = farmResult.proxies || {};
    const proxyStatus = farmResult.proxyStatus || {};
    const appsMap = farmResult.apps || {};
    const devices = rawList.map((d: any) => {
      const devId = String(d.deviceid || d.deviceId || d.id || d.serial || '');
      const devAccounts = accountsByDeviceId.get(devId) ?? [];
      const primaryAssigned = devAccounts[0] ?? null;
      const assignedAccounts = devAccounts.map((a) => ({
        id: a.id,
        accountName: a.accountName,
        platform: a.platform,
        healthScore: a.healthScore,
        warmupStatus: a.warmupStatus,
        warmupCount: a.warmupCount,
        followers: a.followers,
      }));
      const isOnline = d.state ? d.state === 'device' : (d.status === 1 || d.is_online === true || d.online === true);
      return {
        deviceId: devId,
        name: d.name || d.device_name || `Плата ${devId.slice(-4)}`,
        model: d.model || 'Android Board',
        online: isOnline,
        assignedAccount: primaryAssigned ? {
          id: primaryAssigned.id,
          accountName: primaryAssigned.accountName,
          platform: primaryAssigned.platform,
          healthScore: primaryAssigned.healthScore,
          warmupStatus: primaryAssigned.warmupStatus,
          warmupCount: primaryAssigned.warmupCount,
        } : null,
        assignedAccounts,
        apps: appsMap[devId] ?? null,
        // What is actually applied on the phone (from the farm agent).
        proxy: proxies[devId] ?? null,
        proxyStatus: proxyStatus[devId] ?? null,
        // What the assigned account is linked to in the DB — differs from `proxy` only if out of sync.
        accountProxy: primaryAssigned?.proxy ? {
          id: primaryAssigned.proxy.id,
          host: primaryAssigned.proxy.host,
          port: primaryAssigned.proxy.port,
          type: primaryAssigned.proxy.type,
        } : null,
      };
    });

    return reply.send({
      ok: true,
      total: devices.length,
      devices,
      proxyMode: farmResult.proxyMode ?? null,
    });
  });

  // ── Global & Batch Farm Operations (Static routes MUST precede /devices/:deviceId) ──

  app.post('/devices/optimize-all', async (request, reply) => {
    const parsed = z.object({ deviceIds: z.array(z.string()).optional() }).optional().safeParse(request.body || {});
    const deviceIds = parsed.success ? parsed.data?.deviceIds : undefined;
    try {
      const res = await deviceAgentClient.optimizeFarm(deviceIds);
      return reply.send(res);
    } catch (err) {
      return reply.status(502).send({ error: describeDeviceAgentError(err) });
    }
  });

  const restartNetworkHandler = async (request: any, reply: any) => {
    const body = RestartNetworkBody.parse(request.body || {});
    try {
      const res = await deviceAgentClient.restartNetworkInterface({
        deviceId: body.deviceId || 'all',
        mode: body.mode,
        targetDeviceIds: body.targetDeviceIds,
      });
      return reply.send(res);
    } catch (err) {
      return reply.status(502).send({ error: describeDeviceAgentError(err) });
    }
  };
  app.post('/devices/network/restart', restartNetworkHandler);
  app.post('/network/restart', restartNetworkHandler);

  const batchSetProxyHandler = async (request: any, reply: any) => {
    const { tenantId } = request.user;
    const body = BatchSetDeviceProxyBody.parse(request.body);
    let res: Awaited<ReturnType<typeof deviceAgentClient.batchSetProxy>>;
    try {
      res = await deviceAgentClient.batchSetProxy(body.assignments);
    } catch (err) {
      return reply.status(deviceAgentErrorStatus(err)).send({ error: describeDeviceAgentError(err) });
    }
    // A saved assignment can be applied later by the agent watchdog.
    const records = new Map<string, ProxyRow>();
    for (const r of res.results.filter((x) => x.saved ?? x.ok)) {
      const a = body.assignments.find((x) => x.deviceId === r.deviceId);
      if (!a) continue;
      try {
        const key = `${a.host}:${a.port}:${a.username ?? ''}`;
        let record = records.get(key);
        if (!record) {
          record = await upsertProxyRecord(tenantId, a, r.upstream?.protocol);
          records.set(key, record);
        }
        await linkDeviceAccountsToProxy(tenantId, r.deviceId, record);
      } catch (err) {
        r.syncError = 'Настройка сохранена в агенте, но привязку в базе обновить не удалось';
        logger.warn({ err: String(err), deviceId: r.deviceId }, 'farm: failed to sync applied proxy into DB');
      }
    }
    return reply.send(res);
  };
  app.post('/devices/proxy/batch-set', batchSetProxyHandler);
  app.post('/proxies/batch-set', batchSetProxyHandler);

  const batchCheckIpHandler = async (request: any, reply: any) => {
    const body = BatchCheckIpBody.parse(request.body);
    try {
      const results = await deviceAgentClient.batchCheckDeviceIp(body.deviceIds);
      return reply.send({ ok: true, count: results.length, results });
    } catch (err) {
      return reply.status(deviceAgentErrorStatus(err)).send({ error: describeDeviceAgentError(err) });
    }
  };
  app.post('/devices/proxy/batch-check-ip', batchCheckIpHandler);
  app.post('/proxies/batch-check-ip', batchCheckIpHandler);

  app.get('/devices/proxy/mode', async (_request, reply) => {
    try {
      const res = await deviceAgentClient.getProxyMode();
      return reply.send(res);
    } catch (err) {
      return reply.status(502).send({ error: describeDeviceAgentError(err) });
    }
  });

  app.post('/devices/proxy/mode', async (request, reply) => {
    const body = z.object({
      mode: z.enum(['shared_sequential', 'private_parallel']),
      inactivePolicy: z.enum(['direct', 'block']).optional(),
    }).parse(request.body);
    try {
      const res = await deviceAgentClient.setProxyMode(body.mode, body.inactivePolicy);
      return reply.send(res);
    } catch (err) {
      return reply.status(deviceAgentErrorStatus(err)).send({ error: describeDeviceAgentError(err) });
    }
  });

  app.get('/devices/proxy/traffic', async (_request, reply) => {
    try {
      const res = await deviceAgentClient.getTrafficConfig();
      return reply.send(res);
    } catch (err) {
      return reply.status(502).send({ error: describeDeviceAgentError(err) });
    }
  });

  app.post('/devices/proxy/traffic', async (request, reply) => {
    const body = z.object({
      trafficSaver: z.enum(['block_media', 'direct_media', 'off']).optional(),
      trafficStandby: z.boolean().optional(),
    }).parse(request.body);
    try {
      const res = await deviceAgentClient.setTrafficConfig(body.trafficSaver, body.trafficStandby);
      return reply.send(res);
    } catch (err) {
      return reply.status(deviceAgentErrorStatus(err)).send({ error: describeDeviceAgentError(err) });
    }
  });

  app.post('/devices/proxy/optimize-data-saver', async (request, reply) => {
    const body = z.object({
      deviceId: z.string().optional(),
    }).parse(request.body ?? {});
    try {
      const res = await deviceAgentClient.optimizeDataSaver(body.deviceId);
      return reply.send(res);
    } catch (err) {
      return reply.status(deviceAgentErrorStatus(err)).send({ error: describeDeviceAgentError(err) });
    }
  });

  app.post('/devices/proxy/switch-active', async (request, reply) => {
    const body = z.object({ deviceId: z.string().min(1), force: z.boolean().optional() }).parse(request.body);
    try {
      const res = await deviceAgentClient.switchActiveProxyDevice(body.deviceId, body.force);
      return reply.send(res);
    } catch (err) {
      return reply.status(deviceAgentErrorStatus(err)).send({ error: describeDeviceAgentError(err) });
    }
  });

  // Check a proxy from the farm PC (the network the phones actually use) without touching phones.
  app.post('/devices/proxy/test', async (request, reply) => {
    const { tenantId } = request.user;
    const body = TestProxyBody.parse(request.body);
    if (body.deviceId && await findForeignDeviceBinding(tenantId, [body.deviceId])) {
      return reply.status(403).send({ error: 'Плата принадлежит другому рабочему пространству' });
    }
    const source = await resolveProxySource(tenantId, body);
    if (!source) return reply.status(404).send({ error: 'Proxy record not found' });
    try {
      const res = await deviceAgentClient.testProxy({ ...source.cfg, deviceId: body.deviceId });
      if (source.record) {
        await db.proxy.update({
          where: { id: source.record.id },
          data: {
            healthCheckAt: new Date(),
            ...(res.ok
              ? { failCount: 0, lastError: null, type: resolveStoredProxyType(source.record.type, res.protocol) }
              : { failCount: { increment: 1 }, lastError: res.error?.slice(0, 500) }),
          },
        });
      }
      return reply.send(res);
    } catch (err) {
      return reply.status(deviceAgentErrorStatus(err)).send({ error: describeDeviceAgentError(err) });
    }
  });

  app.get('/devices/proxy/status', async (_request, reply) => {
    try {
      return reply.send(await deviceAgentClient.getProxyStatus());
    } catch (err) {
      return reply.status(deviceAgentErrorStatus(err)).send({ error: describeDeviceAgentError(err) });
    }
  });

  const installApkHandler = async (request: any, reply: any) => {
    const body = InstallApkBody.parse(request.body || {});
    try {
      const res = await deviceAgentClient.installApk(body);
      return reply.send(res);
    } catch (err) {
      return reply.status(200).send({
        ok: false,
        total: body.targetDeviceIds?.length || 0,
        successful: 0,
        failed: body.targetDeviceIds?.length || 0,
        error: describeDeviceAgentError(err),
        results: (body.targetDeviceIds || []).map((id: string) => ({
          deviceId: id,
          ok: false,
          durationMs: 0,
          output: '',
          error: describeDeviceAgentError(err),
        })),
      });
    }
  };
  app.post('/devices/install-apk', installApkHandler);
  app.post('/apks/install', installApkHandler);

  const installApkFileHandler = async (request: any, reply: any) => {
    try {
      const data = await request.file({
        limits: { fileSize: 1024 * 1024 * 1024 }, // 1 GB
      });
      if (!data) {
        return reply.status(400).send({ ok: false, error: 'Файл APK не передан' });
      }

      const query = (request.query || {}) as Record<string, string>;
      const fields = (data.fields || {}) as Record<string, any>;

      let targetDeviceIds: string[] = [];
      if (query.targetDeviceIds) {
        targetDeviceIds = query.targetDeviceIds.split(',').map((s: string) => s.trim()).filter(Boolean);
      } else if (fields?.targetDeviceIds?.value) {
        try {
          const parsed = JSON.parse(fields.targetDeviceIds.value);
          targetDeviceIds = Array.isArray(parsed) ? parsed : [parsed];
        } catch {
          targetDeviceIds = String(fields.targetDeviceIds.value).split(',').map((s: string) => s.trim()).filter(Boolean);
        }
      }

      const reinstall = query.reinstall !== undefined ? query.reinstall !== 'false' : fields?.reinstall?.value !== 'false';
      const grantPermissions = query.grantPermissions !== undefined ? query.grantPermissions !== 'false' : fields?.grantPermissions?.value !== 'false';

      if (targetDeviceIds.length === 0) {
        return reply.status(400).send({ ok: false, error: 'Не выбраны целевые устройства' });
      }

      // Stream file directly to device-agent with zero RAM allocation
      const res = await deviceAgentClient.uploadAndInstallApk({
        fileData: data.file,
        filename: data.filename || 'app.apk',
        targetDeviceIds,
        reinstall,
        grantPermissions,
      });

      return reply.send(res);
    } catch (err) {
      return reply.status(200).send({
        ok: false,
        total: 0,
        successful: 0,
        failed: 0,
        error: describeDeviceAgentError(err),
        results: [],
      });
    }
  };
  app.post('/devices/install-apk-file', installApkFileHandler);
  app.post('/apks/upload-and-install', installApkFileHandler);

  app.post('/devices/:deviceId/photos', { config: farmControlRateLimit }, async (request, reply) => {
    const params = z.object({ deviceId: z.string().regex(/^[A-Za-z0-9_.:\[\]%-]{1,128}$/) }).safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'Некорректный номер платы' });
    const { deviceId } = params.data;
    if (await findForeignDeviceBinding(request.user.tenantId, [deviceId])) {
      return reply.code(403).send({ error: 'Плата принадлежит другому рабочему пространству' });
    }
    if (!request.isMultipart()) return reply.code(415).send({ error: 'Прикрепите файл фотографии' });

    let photo: Buffer;
    try {
      const upload = await request.file({ limits: { fileSize: MAX_BOARD_PHOTO_BYTES + 1, files: 1 } });
      if (!upload) return reply.code(400).send({ error: 'Файл не передан' });
      photo = await upload.toBuffer();
      if (upload.file.truncated || photo.length > MAX_BOARD_PHOTO_BYTES) {
        return reply.code(413).send({ error: 'Размер фото должен быть не больше 8 МБ' });
      }
      if (upload.fieldname !== 'file' || !photo.length) return reply.code(400).send({ error: 'Прикрепите непустой файл' });
    } catch (error) {
      if ((error as { code?: string })?.code === 'FST_REQ_FILE_TOO_LARGE') {
        return reply.code(413).send({ error: 'Размер фото должен быть не больше 8 МБ' });
      }
      return reply.code(400).send({ error: 'Не удалось прочитать файл для загрузки' });
    }
    try {
      return reply.code(201).send(await deviceAgentClient.uploadPhoto(deviceId, photo));
    } catch (error) {
      const status = deviceAgentErrorStatus(error);
      return reply.code(status === 401 ? 502 : status).send({ error: describeDeviceAgentError(error) });
    }
  });

  const batchAppActionHandler = async (request: any, reply: any) => {
    const body = BatchAppActionBody.parse(request.body || {});
    try {
      const res = await deviceAgentClient.batchAppAction(body);
      return reply.send(res);
    } catch (err) {
      return reply.status(502).send({ error: describeDeviceAgentError(err) });
    }
  };
  app.post('/devices/apps/batch-action', batchAppActionHandler);
  app.post('/apps/batch-action', batchAppActionHandler);

  const runScriptHandler = async (request: any, reply: any) => {
    const body = RunScriptDispatchBody.parse(request.body || {});
    try {
      const res = await deviceAgentClient.runScript(body);
      return reply.send(res);
    } catch (err) {
      return reply.status(502).send({ error: describeDeviceAgentError(err) });
    }
  };
  app.post('/devices/scripts/run', runScriptHandler);
  app.post('/scripts/run', runScriptHandler);

  // ── Individual Device Endpoints (:deviceId) ────────────────────────────────

  app.post('/devices/:deviceId/proxy', async (request, reply) => {
    const { tenantId } = request.user;
    const { deviceId } = z.object({ deviceId: z.string().min(1) }).parse(request.params);
    const body = SetDeviceProxyBody.parse(request.body);

    const source = await resolveProxySource(tenantId, body);
    if (!source) return reply.status(404).send({ error: 'Proxy record not found' });

    let res: Awaited<ReturnType<typeof deviceAgentClient.setProxy>>;
    try {
      // The agent verifies the proxy from the farm PC first and refuses (400) a dead / wrong-password proxy.
      res = await deviceAgentClient.setProxy(deviceId, source.cfg, { activate: body.activate });
    } catch (err) {
      return reply.status(deviceAgentErrorStatus(err)).send({ error: describeDeviceAgentError(err) });
    }

    try {
      const record = source.record ?? (await upsertProxyRecord(tenantId, source.cfg, res.upstream?.protocol));
      const linkedAccounts = await linkDeviceAccountsToProxy(tenantId, deviceId, record);
      return reply.send({ ...res, proxyId: record.id, linkedAccounts });
    } catch (err) {
      logger.warn({ err: String(err), deviceId }, 'farm: proxy applied on phone but DB sync failed');
      return reply.send({ ...res, syncError: 'Настройка сохранена в агенте, но привязку в базе обновить не удалось' });
    }
  });

  app.post('/devices/:deviceId/clear-proxy', async (request, reply) => {
    const { tenantId } = request.user;
    const { deviceId } = z.object({ deviceId: z.string().min(1) }).parse(request.params);
    try {
      const res = await deviceAgentClient.clearProxy(deviceId);
      await linkDeviceAccountsToProxy(tenantId, deviceId, null);
      return reply.send(res);
    } catch (err) {
      return reply.status(deviceAgentErrorStatus(err)).send({ error: describeDeviceAgentError(err) });
    }
  });

  app.post('/devices/:deviceId/check-ip', async (request, reply) => {
    const { deviceId } = z.object({ deviceId: z.string().min(1) }).parse(request.params);
    try {
      const check = await deviceAgentClient.checkDeviceIp(deviceId);
      return reply.send(check);
    } catch (err) {
      return reply.status(deviceAgentErrorStatus(err)).send({ error: describeDeviceAgentError(err) });
    }
  });

  app.post('/devices/:deviceId/rotate-ip', async (request, reply) => {
    const { deviceId } = z.object({ deviceId: z.string().min(1) }).parse(request.params);
    const body = RotateDeviceIpBody.parse(request.body || {});
    try {
      const res = await deviceAgentClient.rotateProxyIp(deviceId, body.rotateUrl, body.cooldownMs);
      return reply.send(res);
    } catch (err) {
      return reply.status(deviceAgentErrorStatus(err)).send({ error: describeDeviceAgentError(err) });
    }
  });

  app.post('/devices/:deviceId/view-target', async (request, reply) => {
    const { tenantId } = request.user;
    const { deviceId } = z.object({ deviceId: z.string().min(1) }).parse(request.params);
    const body = ViewTargetBody.parse(request.body);

    try {
      const result = await deviceAgentClient.viewTarget({
        deviceId,
        platform: body.platform,
        targetUsername: body.targetUsername,
        watchDurationSeconds: body.watchDurationSeconds,
        scrollCount: body.scrollCount,
        likeProbability: body.likeProbability,
        checkIpFirst: body.checkIpFirst,
      });

      if (result.ok) {
        const account = await db.socialAccount.findFirst({
          where: { tenantId, deviceId },
        });
        if (account) {
          const nextCount = account.warmupCount + 1;
          const newStatus = nextCount >= 10 ? 'warm' : (account.warmupStatus === 'cold' ? 'warming' : account.warmupStatus);
          await db.socialAccount.update({
            where: { id: account.id },
            data: {
              warmupCount: nextCount,
              warmupStatus: newStatus,
              lastWarmupAt: new Date(),
              healthScore: Math.min(100, account.healthScore + 2),
            },
          });
        }
      } else {
        return reply.status(502).send(result);
      }

      return reply.send(result);
    } catch (err) {
      return reply.status(502).send({ error: describeDeviceAgentError(err) });
    }
  });

  app.post('/devices/:deviceId/wb-warmup', async (request, reply) => {
    const { deviceId } = z.object({ deviceId: z.string().min(1) }).parse(request.params);
    const body = WbWarmupBody.parse(request.body);

    try {
      const result = await deviceAgentClient.wbWarmup({
        deviceId,
        sku: body.sku,
        dwellDurationSeconds: body.dwellDurationSeconds,
        swipePhotos: body.swipePhotos,
        readReviews: body.readReviews,
        addToFavorites: body.addToFavorites,
        checkIpFirst: body.checkIpFirst,
      });

      if (!result.ok) {
        return reply.status(502).send(result);
      }

      return reply.send(result);
    } catch (err) {
      return reply.status(502).send({ error: describeDeviceAgentError(err) });
    }
  });

  app.post('/devices/:deviceId/reboot', async (request, reply) => {
    const { deviceId } = z.object({ deviceId: z.string().min(1) }).parse(request.params);
    try {
      const res = await deviceAgentClient.reboot(deviceId);
      return reply.send(res);
    } catch (err) {
      return reply.status(502).send({ error: describeDeviceAgentError(err) });
    }
  });

  app.post('/devices/:deviceId/wake', async (request, reply) => {
    const { deviceId } = z.object({ deviceId: z.string().min(1) }).parse(request.params);
    try {
      const res = await deviceAgentClient.wake(deviceId);
      return reply.send(res);
    } catch (err) {
      return reply.status(502).send({ error: describeDeviceAgentError(err) });
    }
  });

  app.post('/devices/:deviceId/assign-account', async (request, reply) => {
    const { tenantId } = request.user;
    const { deviceId } = z.object({ deviceId: z.string().min(1) }).parse(request.params);
    const { socialAccountId } = AssignDeviceBody.parse(request.body);

    const account = await db.socialAccount.findFirst({
      where: { id: socialAccountId, tenantId, deletedAt: null },
    });
    if (!account) return reply.status(404).send({ error: 'Social account not found' });

    // Multi-Network rule: Only unbind a previous account of the SAME platform on this device.
    // If the board already has an Instagram account and we are assigning a TikTok account, Instagram is KEPT!
    const prevSamePlatform = await db.socialAccount.findMany({
      where: { tenantId, deviceId, platform: account.platform, NOT: { id: socialAccountId } },
      select: { id: true, proxyId: true, authMethod: true },
    });
    for (const prev of prevSamePlatform) {
      if (prev.authMethod === 'device' && prev.proxyId) {
        await db.proxy.updateMany({
          where: { id: prev.proxyId, assignedAccounts: { gt: 0 } },
          data: { assignedAccounts: { decrement: 1 } },
        }).catch(() => {});
      }
    }

    await db.socialAccount.updateMany({
      where: { tenantId, deviceId, platform: account.platform, NOT: { id: socialAccountId } },
      data: { deviceId: null },
    });

    const updated = await db.socialAccount.updateMany({
      where: { id: socialAccountId, tenantId, deletedAt: null },
      data: { deviceId, authMethod: 'device' },
    });
    if (!updated.count) return reply.status(404).send({ error: 'Social account not found' });

    // The account now posts from this phone — link it to the phone's proxy (best-effort).
    let proxyLinked = false;
    try {
      const farm = await deviceAgentClient.listDevices();
      const applied = farm.proxies?.[deviceId];
      if (applied) {
        const record = await db.proxy.findFirst({
          where: { tenantId, host: applied.host, port: applied.port, username: applied.username ?? null },
        });
        if (record) proxyLinked = (await linkDeviceAccountsToProxy(tenantId, deviceId, record)) > 0;
      }
    } catch (err) {
      logger.warn({ err: describeDeviceAgentError(err), deviceId }, 'farm: could not link account to phone proxy');
    }

    return reply.send({ ok: true, deviceId, socialAccountId, platform: account.platform, proxyLinked });
  });

  app.post('/devices/:deviceId/unassign-account', async (request, reply) => {
    const { tenantId } = request.user;
    const { deviceId } = z.object({ deviceId: z.string().min(1) }).parse(request.params);
    const body = z.object({
      socialAccountId: z.string().uuid().optional(),
      platform: z.string().optional(),
      all: z.boolean().optional(),
    }).parse(request.body ?? {});

    const whereClause: any = { tenantId, deviceId };
    if (body.socialAccountId) {
      whereClause.id = body.socialAccountId;
    } else if (body.platform) {
      whereClause.platform = body.platform;
    }

    const accountsToUnassign = await db.socialAccount.findMany({
      where: whereClause,
      select: { id: true, proxyId: true, authMethod: true },
    });

    for (const acc of accountsToUnassign) {
      if (acc.authMethod === 'device' && acc.proxyId) {
        await db.proxy.updateMany({
          where: { id: acc.proxyId, assignedAccounts: { gt: 0 } },
          data: { assignedAccounts: { decrement: 1 } },
        }).catch(() => {});
      }
    }

    const result = await db.socialAccount.updateMany({
      where: whereClause,
      data: { deviceId: null },
    });

    return reply.send({ ok: true, deviceId, unassignedCount: result.count });
  });

  app.post('/devices/:deviceId/screenshot', { config: farmControlRateLimit }, async (request, reply) => {
    const { deviceId } = z.object({ deviceId: z.string().min(1) }).parse(request.params);
    try {
      const res = await deviceAgentClient.screenshot(deviceId);
      return reply.send(res);
    } catch (err) {
      return reply.status(502).send({ error: describeDeviceAgentError(err) });
    }
  });

  /** Live remote view: binary JPEG/PNG frame, screen size in X-Screen-Width/Height. */
  app.get('/devices/:deviceId/frame', { config: farmControlRateLimit }, async (request, reply) => {
    const { deviceId } = z.object({ deviceId: z.string().min(1) }).parse(request.params);
    try {
      const frame = await deviceAgentClient.frame(deviceId);
      return reply
        .header('content-type', frame.contentType)
        .header('cache-control', 'no-store')
        .header('x-screen-width', String(frame.width))
        .header('x-screen-height', String(frame.height))
        .send(frame.image);
    } catch (err) {
      return reply.status(deviceAgentErrorStatus(err)).send({ error: describeDeviceAgentError(err) });
    }
  });

  app.post('/devices/:deviceId/heal', async (request, reply) => {
    const { deviceId } = z.object({ deviceId: z.string().min(1) }).parse(request.params);
    try {
      const res = await deviceAgentClient.heal(deviceId);
      return reply.send(res);
    } catch (err) {
      return reply.status(502).send({ error: describeDeviceAgentError(err) });
    }
  });

  app.get('/devices/:deviceId/health', async (request, reply) => {
    const { deviceId } = z.object({ deviceId: z.string().min(1) }).parse(request.params);
    try {
      const res = await deviceAgentClient.getHealth(deviceId);
      return reply.send(res);
    } catch (err) {
      return reply.status(502).send({ error: describeDeviceAgentError(err) });
    }
  });

  // ── Remote Control & Master-Slave Interaction ──────────────────────────────

  const DeviceTapBody = z.object({
    x: z.number().optional(),
    y: z.number().optional(),
    targetX: z.number().optional(),
    targetY: z.number().optional(),
    xPercent: z.number().min(0).max(1).optional(),
    yPercent: z.number().min(0).max(1).optional(),
    targetDeviceIds: z.array(z.string()).optional(),
  });

  const DeviceSwipeBody = z.object({
    x1: z.number().optional(),
    y1: z.number().optional(),
    x2: z.number().optional(),
    y2: z.number().optional(),
    x1Percent: z.number().min(0).max(1).optional(),
    y1Percent: z.number().min(0).max(1).optional(),
    x2Percent: z.number().min(0).max(1).optional(),
    y2Percent: z.number().min(0).max(1).optional(),
    durationMs: z.number().int().min(50).max(5000).default(300),
    targetDeviceIds: z.array(z.string()).optional(),
  });

  const DeviceKeyBody = z.object({
    key: z.union([
      z.enum(['home', 'back', 'recents', 'power', 'wake', 'volup', 'voldown']),
      z.number().int(),
    ]),
    targetDeviceIds: z.array(z.string()).optional(),
  });

  const DeviceTextBody = z.object({
    text: z.string(),
    targetDeviceIds: z.array(z.string()).optional(),
  });

  const DeviceOpenAppBody = z.object({
    packageName: PackageName,
    targetDeviceIds: z.array(z.string()).optional(),
  });

  app.post('/devices/:deviceId/tap', { config: farmControlRateLimit }, async (request, reply) => {
    const { deviceId } = z.object({ deviceId: z.string().min(1) }).parse(request.params);
    const body = DeviceTapBody.parse(request.body || {});
    try {
      const res = await deviceAgentClient.tap({ deviceId, ...body });
      return reply.send(res);
    } catch (err) {
      return reply.status(502).send({ error: describeDeviceAgentError(err) });
    }
  });

  app.post('/devices/:deviceId/swipe', { config: farmControlRateLimit }, async (request, reply) => {
    const { deviceId } = z.object({ deviceId: z.string().min(1) }).parse(request.params);
    const body = DeviceSwipeBody.parse(request.body || {});
    try {
      const res = await deviceAgentClient.swipe({ deviceId, ...body });
      return reply.send(res);
    } catch (err) {
      return reply.status(502).send({ error: describeDeviceAgentError(err) });
    }
  });

  app.post('/devices/:deviceId/key', { config: farmControlRateLimit }, async (request, reply) => {
    const { deviceId } = z.object({ deviceId: z.string().min(1) }).parse(request.params);
    const body = DeviceKeyBody.parse(request.body || {});
    try {
      const res = await deviceAgentClient.key({ deviceId, ...body });
      return reply.send(res);
    } catch (err) {
      return reply.status(502).send({ error: describeDeviceAgentError(err) });
    }
  });

  app.post('/devices/:deviceId/text', { config: farmControlRateLimit }, async (request, reply) => {
    const { deviceId } = z.object({ deviceId: z.string().min(1) }).parse(request.params);
    const body = DeviceTextBody.parse(request.body || {});
    try {
      const res = await deviceAgentClient.text({ deviceId, ...body });
      return reply.send(res);
    } catch (err) {
      return reply.status(502).send({ error: describeDeviceAgentError(err) });
    }
  });

  app.post('/devices/:deviceId/open-app', async (request, reply) => {
    const { deviceId } = z.object({ deviceId: z.string().min(1) }).parse(request.params);
    const body = DeviceOpenAppBody.parse(request.body || {});
    try {
      const res = await deviceAgentClient.openApp({ deviceId, ...body });
      return reply.send(res);
    } catch (err) {
      return reply.status(502).send({ error: describeDeviceAgentError(err) });
    }
  });

  app.post('/devices/:deviceId/orientation', async (request, reply) => {
    const { deviceId } = z.object({ deviceId: z.string().min(1) }).parse(request.params);
    const body = DeviceOrientationBody.parse(request.body || {});
    try {
      const res = await deviceAgentClient.setOrientation({ deviceId, ...body });
      return reply.send(res);
    } catch (err) {
      return reply.status(502).send({ error: describeDeviceAgentError(err) });
    }
  });

  app.post('/devices/:deviceId/accept-dialog', async (request, reply) => {
    const { deviceId } = z.object({ deviceId: z.string().min(1) }).parse(request.params);
    const body = DeviceAcceptDialogBody.parse(request.body || {});
    try {
      const res = await deviceAgentClient.acceptDialog({ deviceId, ...body });
      return reply.send(res);
    } catch (err) {
      return reply.status(502).send({ error: describeDeviceAgentError(err) });
    }
  });

  app.post('/devices/:deviceId/grant-permissions', async (request, reply) => {
    const { deviceId } = z.object({ deviceId: z.string().min(1) }).parse(request.params);
    const body = DeviceGrantPermissionsBody.parse(request.body || {});
    try {
      const res = await deviceAgentClient.grantPermissions({ deviceId, ...body });
      return reply.send(res);
    } catch (err) {
      return reply.status(502).send({ error: describeDeviceAgentError(err) });
    }
  });

  // ── Batch APK Installation & App Management ────────────────────────────────

  app.post('/apks/upload', async (request, reply) => {
    const { tenantId } = request.user;
    const data = await request.file();
    if (!data) {
      return reply.code(400).send({ error: 'BadRequest', message: 'Файл APK не передан' });
    }

    const cleanFilename = data.filename.replace(/[^a-zA-Z0-9._-]/g, '_');
    const storageKey = `farm-apks/${tenantId}/${Date.now()}_${cleanFilename}`;

    try {
      await (app.storage as any).uploadStream(storageKey, data.file, undefined, {
        contentType: 'application/vnd.android.package-archive',
      });

      // API port 3000 is bound to loopback on the server, so the farm PC fetches via nginx.
      const baseUrl = (process.env.DEVICE_AGENT_ACCESSIBLE_API_URL || process.env.PUBLIC_API_URL || config.NEXT_PUBLIC_API_URL).replace(/\/+$/, '');
      const { exp, sig } = signValue(APK_URL_PURPOSE, storageKey, APK_URL_TTL_SEC);
      const apkUrl = `${baseUrl}/api/v1/farm/apks/download?key=${encodeURIComponent(storageKey)}&exp=${exp}&sig=${sig}`;

      return reply.send({
        ok: true,
        filename: cleanFilename,
        storageKey,
        apkUrl,
      });
    } catch (err: any) {
      try { data.file.resume(); } catch {}
      logger.error({ err, storageKey }, 'failed to upload APK');
      return reply.status(500).send({ error: 'UploadFailed', message: err.message });
    }
  });

  app.get('/apks/download', async (request, reply) => {
    // Unauthenticated (the device-agent has no JWT) — the HMAC signature issued by
    // /apks/upload is the capability: valid only for this exact key and for 6 hours.
    const { key, exp, sig } = z.object({
      key: z.string().min(1),
      exp: z.string().optional(),
      sig: z.string().optional(),
    }).parse(request.query);

    if (!key.startsWith('farm-apks/') || !verifySignedValue(APK_URL_PURPOSE, key, exp, sig)) {
      return reply.status(403).send({ error: 'Forbidden', message: 'Invalid or expired APK link' });
    }

    try {
      const stream = await (app.storage as any).client.getObject((app.storage as any).bucket, key);
      reply.header('content-type', 'application/vnd.android.package-archive');
      reply.header('content-disposition', `attachment; filename="${key.split('/').pop() || 'app.apk'}"`);
      return reply.send(stream);
    } catch (err: any) {
      logger.error({ err, key }, 'failed to download APK');
      return reply.status(404).send({ error: 'NotFound', message: 'APK file not found' });
    }
  });

  app.get('/devices/:deviceId/apps', async (request, reply) => {
    const { deviceId } = z.object({ deviceId: z.string().min(1) }).parse(request.params);
    const { thirdPartyOnly } = z.object({ thirdPartyOnly: z.enum(['true', 'false']).optional() }).parse(request.query);
    try {
      const res = await deviceAgentClient.listApps(deviceId, thirdPartyOnly !== 'false');
      return reply.send(res);
    } catch (err) {
      return reply.status(502).send({ error: describeDeviceAgentError(err) });
    }
  });

  // ── Script Presets, Custom Scripts & Batch Runner ──────────────────────────

  const BUILTIN_PRESETS = [
    {
      id: 'wb_organic_warmup',
      name: '🛍️ Wildberries: Прогрев карточки и избранное',
      category: 'Wildberries',
      description: 'Поиск товара по артикулу, просмотр фото, чтение отзывов и добавление в избранное',
      engine: 'adb_flow',
      variables: [
        { key: 'SKU', label: 'Артикул WB (nmId)', defaultValue: '1145510159', required: true },
        { key: 'DWELL_SEC', label: 'Удержание на странице (сек)', defaultValue: '60', required: false },
      ],
      steps: [
        { type: 'launch', packageName: 'com.wildberries.ru' },
        { type: 'sleep', durationMs: 4000, jitterMs: 1500 },
        { type: 'open_url', url: 'https://www.wildberries.ru/catalog/{{SKU}}/detail.aspx', packageName: 'com.wildberries.ru' },
        { type: 'sleep', durationMs: 3500, jitterMs: 1000 },
        { type: 'swipe', x1Percent: 0.85, y1Percent: 0.38, x2Percent: 0.15, y2Percent: 0.38, durationMs: 280 },
        { type: 'sleep', durationMs: 1800, jitterMs: 500 },
        { type: 'swipe', x1Percent: 0.85, y1Percent: 0.38, x2Percent: 0.15, y2Percent: 0.38, durationMs: 280 },
        { type: 'sleep', durationMs: 1800, jitterMs: 500 },
        { type: 'random_scroll', count: 3, direction: 'down', minDelayMs: 900, maxDelayMs: 2200 },
        { type: 'sleep', durationMs: 2500, jitterMs: 800 },
        { type: 'tap', xPercent: 0.90, yPercent: 0.08 },
        { type: 'sleep', durationMs: 2000, jitterMs: 500 },
        { type: 'random_scroll', count: 2, direction: 'up', minDelayMs: 800, maxDelayMs: 1500 },
        { type: 'sleep', durationMs: 1500 },
        { type: 'key', key: 'home' },
      ],
    },
    {
      id: 'instagram_reels_warmup',
      name: '📸 Instagram: Органический скролл Reels',
      category: 'Instagram',
      description: 'Вход в ленту Reels, просмотр видео с органическими паузами и лайками',
      engine: 'adb_flow',
      variables: [
        { key: 'ROUNDS', label: 'Количество роликов', defaultValue: '5', required: false },
      ],
      steps: [
        { type: 'launch', packageName: 'com.instagram.android' },
        { type: 'sleep', durationMs: 4000, jitterMs: 1500 },
        { type: 'tap', xPercent: 0.50, yPercent: 0.95 },
        { type: 'sleep', durationMs: 7000, jitterMs: 3000 },
        { type: 'random_scroll', count: 1, direction: 'down', minDelayMs: 1200, maxDelayMs: 2000 },
        { type: 'sleep', durationMs: 8000, jitterMs: 4000 },
        { type: 'tap', xPercent: 0.92, yPercent: 0.65 },
        { type: 'sleep', durationMs: 2500 },
        { type: 'random_scroll', count: 1, direction: 'down', minDelayMs: 1000, maxDelayMs: 2000 },
        { type: 'sleep', durationMs: 9000, jitterMs: 3000 },
        { type: 'key', key: 'home' },
      ],
    },
    {
      id: 'tiktok_foryou_scroller',
      name: '🎵 TikTok: Скролл ленты For You',
      category: 'TikTok',
      description: 'Просмотр рекомендованных видео в TikTok с органическими паузами и свайпами',
      engine: 'adb_flow',
      variables: [
        { key: 'ROUNDS', label: 'Количество роликов', defaultValue: '4', required: false },
      ],
      steps: [
        { type: 'launch', packageName: 'com.zhiliaoapp.musically' },
        { type: 'sleep', durationMs: 4500, jitterMs: 1500 },
        { type: 'sleep', durationMs: 6000, jitterMs: 3000 },
        { type: 'random_scroll', count: 1, direction: 'down', minDelayMs: 1200, maxDelayMs: 2500 },
        { type: 'sleep', durationMs: 8000, jitterMs: 4000 },
        { type: 'random_scroll', count: 1, direction: 'down', minDelayMs: 1200, maxDelayMs: 2500 },
        { type: 'sleep', durationMs: 7000, jitterMs: 3000 },
        { type: 'key', key: 'home' },
      ],
    },
    {
      id: 'deep_clean_reset',
      name: '🧹 Глубокая очистка сессий и сброс',
      category: 'Система',
      description: 'Сброс кеша и данных приложений (Wildberries, Instagram, TikTok) и возврат на рабочий стол',
      engine: 'adb_flow',
      variables: [],
      steps: [
        { type: 'clear_data', packageName: 'com.wildberries.ru' },
        { type: 'clear_data', packageName: 'com.instagram.android' },
        { type: 'clear_data', packageName: 'com.zhiliaoapp.musically' },
        { type: 'sleep', durationMs: 1000 },
        { type: 'key', key: 'home' },
      ],
    },
    {
      id: 'autox_diagnostics',
      name: '⚡ AutoX.js: Тест службы автоматизации',
      category: 'Auto.js',
      description: 'Проверка работы движка Auto.js / AutoX.js на физической плате через JavaScript',
      engine: 'autojs',
      variables: [],
      jsCode: `// AutoX.js Diagnostics Script\ntoast("KMM Zavod AutoX.js Test Passed!");\nlog("Device automation engine is alive on: " + device.model);\nsleep(1500);\nhome();`,
    },
  ];

  app.get('/scripts/presets', async (_request, reply) => {
    return reply.send({ ok: true, presets: BUILTIN_PRESETS });
  });

  app.get('/scripts', async (request, reply) => {
    const { tenantId } = request.user;
    const redis = getRedis();
    const key = `kmmzavod:scripts:${tenantId}`;
    try {
      const raw = await redis.get(key);
      const scripts = raw ? JSON.parse(raw) : [];
      return reply.send({ ok: true, scripts });
    } catch {
      return reply.send({ ok: true, scripts: [] });
    }
  });

  const SaveScriptBody = z.object({
    id: z.string().optional(),
    name: z.string().min(1).max(200),
    category: z.string().max(100).default('Пользовательские'),
    description: z.string().max(1000).optional(),
    engine: z.enum(['adb_flow', 'autojs']).default('adb_flow'),
    steps: z.array(z.any()).max(MAX_SCRIPT_STEPS).optional(),
    jsCode: z.string().max(MAX_SCRIPT_JS_CODE).optional(),
    variables: z.array(z.object({
      key: z.string(),
      label: z.string(),
      defaultValue: z.string().optional(),
      required: z.boolean().optional(),
    })).optional(),
  });

  app.post('/scripts', async (request, reply) => {
    const { tenantId } = request.user;
    const body = SaveScriptBody.parse(request.body || {});
    const redis = getRedis();
    const key = `kmmzavod:scripts:${tenantId}`;

    let scripts: any[] = [];
    try {
      const raw = await redis.get(key);
      if (raw) scripts = JSON.parse(raw);
    } catch {
      scripts = [];
    }

    const scriptId = body.id || randomUUID();
    const existingIndex = scripts.findIndex((s) => s.id === scriptId);

    const scriptRecord = {
      ...body,
      id: scriptId,
      updatedAt: new Date().toISOString(),
      createdAt: existingIndex >= 0 ? scripts[existingIndex].createdAt : new Date().toISOString(),
    };

    if (existingIndex >= 0) {
      scripts[existingIndex] = scriptRecord;
    } else {
      scripts.unshift(scriptRecord);
    }

    await redis.set(key, JSON.stringify(scripts));
    return reply.send({ ok: true, script: scriptRecord });
  });

  app.delete('/scripts/:id', async (request, reply) => {
    const { tenantId } = request.user;
    const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
    const redis = getRedis();
    const key = `kmmzavod:scripts:${tenantId}`;

    try {
      const raw = await redis.get(key);
      if (raw) {
        let scripts: any[] = JSON.parse(raw);
        scripts = scripts.filter((s) => s.id !== id);
        await redis.set(key, JSON.stringify(scripts));
      }
      return reply.send({ ok: true, deleted: true, id });
    } catch (err: any) {
      return reply.status(500).send({ error: 'DeleteFailed', message: err.message });
    }
  });

  // ── Task Scheduler Endpoints (Stage 4: Autonomous Background Tasks) ───────

  app.get('/schedules', async (request, reply) => {
    const { tenantId } = request.user;
    const schedules = await farmScheduler.listSchedules(tenantId);
    return reply.send({ ok: true, schedules });
  });

  const SaveScheduleBody = z.object({
    id: z.string().optional(),
    name: z.string().min(1).max(200),
    description: z.string().max(1000).optional(),
    isActive: z.boolean().default(true),
    triggerType: z.enum(['interval', 'cron', 'once']).default('interval'),
    intervalMinutes: z.number().int().min(1).optional(),
    cronExpression: z.string().optional(),
    runOnceAt: z.string().optional(),
    jitterMinutes: z.number().int().min(0).max(120).default(10),
    engine: z.enum(['adb_flow', 'autojs']).default('adb_flow'),
    presetId: z.string().optional(),
    steps: z.array(z.any()).max(MAX_SCRIPT_STEPS).optional(),
    jsCode: z.string().max(MAX_SCRIPT_JS_CODE).optional(),
    variables: z.record(z.string()).optional(),
    targetMode: z.enum(['all', 'custom']).default('all'),
    targetDeviceIds: z.array(z.string()).optional(),
  });

  app.post('/schedules', async (request, reply) => {
    const { tenantId } = request.user;
    const body = SaveScheduleBody.parse(request.body || {});
    const record = await farmScheduler.saveSchedule(tenantId, body);
    return reply.send({ ok: true, schedule: record });
  });

  app.delete('/schedules/:id', async (request, reply) => {
    const { tenantId } = request.user;
    const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
    await farmScheduler.deleteSchedule(tenantId, id);
    return reply.send({ ok: true, deleted: true, id });
  });

  app.post('/schedules/:id/toggle', async (request, reply) => {
    const { tenantId } = request.user;
    const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
    const { isActive } = z.object({ isActive: z.boolean() }).parse(request.body || {});
    const updated = await farmScheduler.toggleSchedule(tenantId, id, isActive);
    if (!updated) return reply.status(404).send({ error: 'ScheduleNotFound' });
    return reply.send({ ok: true, schedule: updated });
  });

  app.post('/schedules/:id/run-now', async (request, reply) => {
    const { tenantId } = request.user;
    const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
    const schedules = await farmScheduler.listSchedules(tenantId);
    const schedule = schedules.find((s) => s.id === id);
    if (!schedule) return reply.status(404).send({ error: 'ScheduleNotFound' });

    const log = await farmScheduler.executeSchedule(schedule);
    return reply.send({ ok: log.status !== 'failed', log });
  });

  app.get('/schedules/:id/history', async (request, reply) => {
    const { tenantId } = request.user;
    const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
    const history = await farmScheduler.getScheduleHistory(tenantId, id);
    return reply.send({ ok: true, history });
  });
}


