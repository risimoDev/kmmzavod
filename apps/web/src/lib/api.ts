/**
 * User-facing API client.
 * Handles auth tokens, refresh flow, and typed endpoints.
 */

const BASE = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3000';

// ── Token management ─────────────────────────────────────────────────────────

export function getAccessToken(): string {
  if (typeof window === 'undefined') return '';
  return localStorage.getItem('access_token') ?? '';
}

function getLegacyRefreshToken(): string {
  if (typeof window === 'undefined') return '';
  return localStorage.getItem('refresh_token') ?? '';
}

function setTokens(access: string) {
  localStorage.setItem('access_token', access);
  localStorage.removeItem('refresh_token');
  const isSecure = typeof window !== 'undefined' && window.location.protocol === 'https:';
  document.cookie = `kmm_session=1; path=/; max-age=2592000; SameSite=Lax${isSecure ? '; Secure' : ''}`;
  document.cookie = 'access_token=; path=/; max-age=0';
}

export function clearTokens() {
  localStorage.removeItem('access_token');
  localStorage.removeItem('refresh_token');
  localStorage.removeItem('user');
  localStorage.removeItem('tenant');
  // Clear auth cookies
  document.cookie = 'access_token=; path=/; max-age=0';
  document.cookie = 'kmm_session=; path=/; max-age=0';
  // Remove the refresh_token cookie that an earlier build wrote for a short time.
  document.cookie = 'refresh_token=; path=/; max-age=0';
}

export function getStoredUser(): AuthUser | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = localStorage.getItem('user');
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function getStoredTenant(): AuthTenant | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = localStorage.getItem('tenant');
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

// ── Fetch wrapper with auto-refresh ──────────────────────────────────────────

function authHeaders(init: RequestInit, isFormData: boolean): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${getAccessToken()}`,
    ...(init.headers as Record<string, string> ?? {}),
  };
  if (init.body && !isFormData) headers['Content-Type'] = 'application/json';
  return headers;
}

async function toError(res: Response): Promise<Error> {
  const body = await res.json().catch(() => ({}));
  const msg = (body as any).message || (body as any).error || (body as any).detail;
  return new Error(typeof msg === 'string' ? msg : (msg ? JSON.stringify(msg) : `HTTP ${res.status}`));
}

/**
 * Authenticated fetch against the API (path relative to BASE) with 401 → refresh → retry.
 * Exported so admin-api and pages share the same single-flight refresh flow.
 */
export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const isFormData = typeof FormData !== 'undefined' && init.body instanceof FormData;
  const sentToken = getAccessToken();

  let res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: authHeaders(init, isFormData),
  });

  // Token expired — try refresh. If another request already rotated the tokens while
  // this one was in flight, just retry with the new access token.
  if (res.status === 401 && (sentToken || getLegacyRefreshToken())) {
    // refreshTokens() throws on network/5xx — tokens are kept and the request just fails
    const refreshed = getAccessToken() !== sentToken || await refreshTokens();
    if (!refreshed) {
      // The refresh was rejected (401/403) — the session is gone
      clearTokens();
      if (typeof window !== 'undefined') {
        window.location.href = '/login';
      }
      throw new Error('Session expired');
    }
    res = await fetch(`${BASE}${path}`, {
      ...init,
      headers: authHeaders(init, isFormData),
    });
  }

  if (!res.ok) throw await toError(res);

  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

/**
 * Single-flight: refresh tokens are rotated on use, so parallel 401s must share one
 * refresh call — a second call with the same (now revoked) token would fail and log out.
 */
let refreshInFlight: Promise<boolean> | null = null;

export function refreshTokens(): Promise<boolean> {
  if (!refreshInFlight) {
    const accessBefore = getAccessToken();
    const refresh = () => getAccessToken() !== accessBefore ? Promise.resolve(Boolean(getAccessToken())) : doRefreshTokens();
    refreshInFlight = (typeof navigator !== 'undefined' && navigator.locks
      ? Promise.resolve(navigator.locks.request('kmm-session-refresh', refresh))
      : refresh()).finally(() => {
      refreshInFlight = null;
    });
  }
  return refreshInFlight;
}

/**
 * true  — tokens refreshed;
 * false — the server rejected the refresh token (401/403): the session is gone;
 * throws — network error / 5xx (e.g. API restarting): the session may still be valid, keep tokens.
 */
async function doRefreshTokens(): Promise<boolean> {
  let res: Response;
  try {
    res = await fetch(`${BASE}/api/v1/auth/refresh`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json', 'x-session-mode': 'cookie' },
      body: JSON.stringify({ refreshToken: getLegacyRefreshToken() || undefined }),
    });
  } catch {
    throw new Error('Network error while refreshing session');
  }
  if (res.status === 401 || res.status === 403) return false;
  if (!res.ok) throw new Error(`Session refresh failed (HTTP ${res.status})`);
  const data = await res.json().catch(() => null);
  if (!data?.accessToken) throw new Error('Session refresh returned an invalid response');
  setTokens(data.accessToken);
  return true;
}

// ── Types ─────────────────────────────────────────────────────────────────────

export interface AuthUser {
  id: string;
  email: string;
  role: string;
  platformRole?: string;
  displayName?: string;
}

export interface AuthTenant {
  id: string;
  slug: string;
  plan?: string;
}

export interface Video {
  id: string;
  title: string;
  status: string;
  thumbnailUrl: string | null;
  durationSec: number | null;
  creditsUsed: number;
  createdAt: string;
  completedAt: string | null;
}

export interface VideoDetail extends Video {
  description: string | null;
  outputUrl: string | null;
  error: string | null;
  metadata: Record<string, unknown>;
  variants: VideoVariant[];
  publishJobs: PublishJob[];
  job: {
    id: string;
    status: string;
    error: string | null;
    scenes: Array<{
      id: string;
      sceneIndex: number;
      type: string;
      status: string;
      durationSec: number | null;
      avatarDone: boolean;
      clipDone: boolean;
      imageDone: boolean;
      error: string | null;
    }>;
    events: Array<{
      id: number;
      stage: string;
      status: string;
      message: string | null;
      createdAt: string;
    }>;
  } | null;
}

export interface VideoVariant {
  id: string;
  preset: string;
  status: string;
  outputUrl: string | null;
  previewUrl: string | null;  // presigned URL for playback (expires 1h, set by API)
  durationSec: number | null;
  fileSizeMb: number | null;
  selectedAt: string | null;
}

export interface PublishJob {
  id: string;
  platform: string;
  status: string;
  publishedAt: string | null;
  externalPostId: string | null;
  error: string | null;
  scheduledAt: string | null;
  socialAccountId: string;
}

export interface PublishReadiness {
  canPublish: boolean;
  blockers: string[];
  warnings: string[];
}

export interface SocialAccount {
  id: string;
  platform: string;
  accountName: string;
  isActive: boolean;
  expiresAt: string | null;
  proxyUrl: string | null;
  createdAt: string;
  authMethod?: string;
  warmupStatus?: string;
  healthScore?: number;
  readiness?: PublishReadiness;
  _count?: { publishJobs: number };
}

export interface Project {
  id: string;
  name: string;
  description: string | null;
  settings: Record<string, unknown>;
  isArchived: boolean;
  createdAt: string;
  _count: { videos: number; assets: number };
}

export interface ProjectDetail extends Project {
  videos: Array<{ id: string; title: string; status: string; createdAt: string }>;
  assets: Array<{ id: string; type: string; filename: string; url: string }>;
}

export interface Pagination {
  page: number;
  limit: number;
  total: number;
  pages: number;
}

export interface DashboardStats {
  videosTotal: number;
  videosThisWeek: number;
  activeJobs: number;
  creditsUsed: number;
  creditsTotal: number;
  storageUsedBytes: number;
  storageLimitBytes: number;
}

// ── Auth API ──────────────────────────────────────────────────────────────────

export const authApi = {
  login: async (email: string, password: string) => {
    const res = await fetch(`${BASE}/api/v1/auth/login`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json', 'x-session-mode': 'cookie' },
      body: JSON.stringify({ email, password }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error((body as any).message ?? 'Login failed');
    }
    const data = await res.json();
    setTokens(data.accessToken);
    localStorage.setItem('user', JSON.stringify(data.user));
    localStorage.setItem('tenant', JSON.stringify(data.tenant));
    return data as { user: AuthUser; tenant: AuthTenant; accessToken: string };
  },

  register: async (email: string, password: string, tenantName: string, displayName?: string) => {
    const res = await fetch(`${BASE}/api/v1/auth/register`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json', 'x-session-mode': 'cookie' },
      body: JSON.stringify({ email, password, tenantName, displayName }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error((body as any).message ?? 'Registration failed');
    }
    const data = await res.json();
    setTokens(data.accessToken);
    localStorage.setItem('user', JSON.stringify(data.user));
    localStorage.setItem('tenant', JSON.stringify(data.tenant));
    return data as { user: AuthUser; tenant: AuthTenant; accessToken: string };
  },

  logout: async () => {
    try {
      await apiFetch('/api/v1/auth/logout', {
        method: 'POST',
        credentials: 'include',
        headers: { 'x-session-mode': 'cookie' },
        body: JSON.stringify({ refreshToken: getLegacyRefreshToken() || undefined }),
      });
    } catch {}
    clearTokens();
  },
};

// ── Videos API ────────────────────────────────────────────────────────────────

export const videosApi = {
  list: (params: { status?: string; projectId?: string; page?: number; limit?: number } = {}) => {
    const q = new URLSearchParams();
    if (params.status) q.set('status', params.status);
    if (params.projectId) q.set('projectId', params.projectId);
    if (params.page) q.set('page', String(params.page));
    if (params.limit) q.set('limit', String(params.limit));
    return apiFetch<{ data: Video[]; pagination: Pagination }>(`/api/v1/videos?${q}`);
  },

  get: (id: string) => apiFetch<VideoDetail>(`/api/v1/videos/${id}`),

  dashboardStats: <T = unknown>() => apiFetch<T>('/api/v1/videos/dashboard/stats'),

  /**
   * Sets the httpOnly `sse_token` cookie used by EventSource (which can't send headers).
   * credentials:'include' so the cookie is stored when API and web are on different origins.
   */
  issueSseToken: () =>
    apiFetch<{ ok: boolean }>('/api/v1/auth/sse-token', { method: 'POST', credentials: 'include' }),

  avatars: () =>
    apiFetch<{
      avatars: Array<{
        avatar_id: string;
        avatar_name: string;
        preview_image_url: string | null;
        gender: string | null;
      }>;
    }>('/api/v1/videos/avatars'),

  voices: (params: { language?: string; gender?: string; limit?: number; token?: string } = {}) => {
    const q = new URLSearchParams();
    if (params.language) q.set('language', params.language);
    if (params.gender) q.set('gender', params.gender);
    if (params.limit) q.set('limit', String(params.limit));
    if (params.token) q.set('token', params.token);
    return apiFetch<{
      data: Array<{
        voice_id: string;
        name: string;
        gender: string | null;
        language: string | null;
        preview_audio_url: string | null;
        support_locale: boolean;
      }>;
      has_more: boolean;
      next_token: string | null;
    }>(`/api/v1/videos/voices?${q}`);
  },

  create: (body: {
    title: string;
    scriptPrompt?: string;
    projectId?: string;
    productId?: string;
    description?: string;
    avatarId?: string;
    voiceId?: string;
    durationSec?: number;
    settings?: { resolution?: string; fps?: number; language?: string; bgm_enabled?: boolean; video_format?: string; [key: string]: unknown };
    audioTrack?: { storage_key: string; volume: number };
  }) =>
    apiFetch<{ video: { id: string; title: string; status: string; createdAt: string }; jobId: string }>(
      '/api/v1/videos',
      { method: 'POST', body: JSON.stringify(body) }
    ),

  delete: (id: string) =>
    apiFetch<void>(`/api/v1/videos/${id}`, { method: 'DELETE' }),

  downloadUrl: (id: string) =>
    apiFetch<{ url: string; expiresIn: number }>(`/api/v1/videos/${id}/download`),

  variantStreamUrl: (videoId: string, variantId: string) =>
    apiFetch<{ url: string; expiresIn: number }>(`/api/v1/videos/${videoId}/variants/${variantId}/stream`),

  selectVariant: (id: string, variantId: string) =>
    apiFetch<void>(`/api/v1/videos/${id}/select-variant`, {
      method: 'PATCH',
      body: JSON.stringify({ variantId }),
    }),

  publish: (id: string, body: { socialAccountId: string; platform: string; scheduledAt?: string }) =>
    apiFetch<PublishJob>(`/api/v1/videos/${id}/publish`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
};

// ── Social Accounts API ───────────────────────────────────────────────────────

export const socialAccountsApi = {
  list: () => apiFetch<{ data: SocialAccount[] }>('/api/v1/social-accounts').then(r => r.data),

  create: (body: {
    platform: string;
    accessToken: string;
    refreshToken?: string;
    expiresAt?: string;
    accountName: string;
    igUserId?: string;
    proxyUrl?: string;
  }) =>
    apiFetch<SocialAccount>('/api/v1/social-accounts', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  delete: (id: string) =>
    apiFetch<{ success: boolean }>(`/api/v1/social-accounts/${id}`, { method: 'DELETE' }),

  /** Provider OAuth URL (signed state bound to the current user); navigate the browser to it. */
  authorizeUrl: (platform: string) =>
    apiFetch<{ url: string }>(`/api/v1/social/${platform}/authorize-url`, { method: 'POST' })
      .then(r => r.url),
};

// ── Account Farm Types ────────────────────────────────────────────────────────

export interface AccountGroup {
  id: string;
  tenantId: string;
  name: string;
  niche: string;
  timezone: string;
  maxPostsPerDay: number;
  staggerMinutes: number;
  bgmPool: string[];
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
  _count?: { accounts: number };
}

export interface Proxy {
  id: string;
  host: string;
  port: number;
  type: string;
  country: string | null;
  city: string | null;
  username: string | null;
  isActive: boolean;
  assignedAccounts: number;
  maxAccounts: number;
  healthCheckAt: string | null;
  failCount: number;
  lastError: string | null;
  createdAt: string;
  _count?: { accounts: number };
}

export interface DeviceCredentialsInfo {
  username?: string;
  hasPassword?: boolean;
  email?: string;
  hasEmailPassword?: boolean;
  hasTwoFactorSeed?: boolean;
  hasEmailOAuth?: boolean;
  imapHost?: string;
  imapPort?: number;
  loginStatus?: 'logged_in' | 'needs_login' | 'logging_in' | 'login_failed';
  lastLoginAt?: string;
  lastLoginError?: string;
}

export interface FarmSocialAccount {
  id: string;
  platform: string;
  accountName: string;
  authMethod?: string;
  deviceId?: string | null;
  isActive: boolean;
  healthScore: number;
  warmupStatus: string;
  warmupCount?: number;
  warmupStartedAt?: string | null;
  lastWarmupAt?: string | null;
  warmupEnabled?: boolean;
  profileFilledAt?: string | null;
  dailyPostCount: number;
  lastPostAt: string | null;
  shadowBanDetected: boolean;
  niche: string | null;
  language: string;
  accountGroupId: string | null;
  proxyId: string | null;
  createdAt: string;
  readiness?: PublishReadiness;
  accountGroup?: { name: string; enforceWarmup?: boolean } | null;
  proxy?: { host: string; port: number; type: string } | null;
  deviceCredentials?: DeviceCredentialsInfo | null;
  deviceAuthRequired?: boolean;
}

export interface FarmMetrics {
  accounts: {
    total: number;
    active: number;
    shadowBanned: number;
    lowHealth: number;
    postsToday: number;
    healthByPlatform: Array<{ platform: string; avgHealth: number; count: number }>;
  };
  proxies: {
    total: number;
    active: number;
    failed: number;
  };
}

// ── Account Farm API ──────────────────────────────────────────────────────────

export const accountFarmApi = {
  // Account groups
  listGroups: () => apiFetch<AccountGroup[]>('/api/v1/farm/account-groups'),

  createGroup: (body: {
    name: string;
    niche: string;
    timezone?: string;
    maxPostsPerDay?: number;
    staggerMinutes?: number;
    bgmPool?: string[];
  }) => apiFetch<AccountGroup>('/api/v1/farm/account-groups', { method: 'POST', body: JSON.stringify(body) }),

  updateGroup: (id: string, body: Partial<{
    name: string;
    niche: string;
    timezone: string;
    maxPostsPerDay: number;
    staggerMinutes: number;
    bgmPool: string[];
    isActive: boolean;
  }>) => apiFetch<{ updated: number }>(`/api/v1/farm/account-groups/${id}`, { method: 'PUT', body: JSON.stringify(body) }),

  deleteGroup: (id: string) =>
    apiFetch<void>(`/api/v1/farm/account-groups/${id}`, { method: 'DELETE' }),

  // Proxies
  listProxies: (params: { isActive?: boolean; country?: string } = {}) => {
    const q = new URLSearchParams();
    if (params.isActive !== undefined) q.set('isActive', String(params.isActive));
    if (params.country) q.set('country', params.country);
    return apiFetch<Proxy[]>(`/api/v1/farm/proxies?${q}`);
  },

  bulkImportProxies: (proxies: Array<{
    host: string;
    port: number;
    type: 'http' | 'https' | 'socks5' | 'residential' | 'mobile';
    country?: string;
    city?: string;
    username?: string;
    password?: string;
    maxAccounts?: number;
  }>) => apiFetch<{ imported: number }>('/api/v1/farm/proxies/bulk', { method: 'POST', body: JSON.stringify({ proxies }) }),

  healthCheckProxy: (id: string) =>
    apiFetch<{ id: string; ok: boolean }>(`/api/v1/farm/proxies/${id}/health-check`, { method: 'POST' }),

  // Auto-assign proxies to accounts without one (1 account per platform per proxy)
  autoAssignProxies: () =>
    apiFetch<{ assigned: number; remaining: number; note?: string }>(
      '/api/v1/farm/proxies/auto-assign', { method: 'POST' }),

  // Social accounts
  listAccounts: (params: { platform?: string; accountGroupId?: string; isActive?: boolean; page?: number; limit?: number } = {}) => {
    const q = new URLSearchParams();
    if (params.platform) q.set('platform', params.platform);
    if (params.accountGroupId) q.set('accountGroupId', params.accountGroupId);
    if (params.isActive !== undefined) q.set('isActive', String(params.isActive));
    if (params.page) q.set('page', String(params.page));
    if (params.limit) q.set('limit', String(params.limit));
    return apiFetch<{ accounts: FarmSocialAccount[]; total: number; page: number; limit: number }>(`/api/v1/farm/social-accounts?${q}`);
  },

  setAccountWarmup: (id: string, enabled: boolean) =>
    apiFetch<{ updated: boolean; warmupEnabled: boolean }>(`/api/v1/farm/social-accounts/${id}/warmup`, {
      method: 'PATCH', body: JSON.stringify({ enabled }),
    }),

  bulkAccountWarmup: (platform: 'tiktok' | 'instagram', enabled: boolean) =>
    apiFetch<{ updated: number; warmupEnabled: boolean }>('/api/v1/farm/warmup/bulk', {
      method: 'POST', body: JSON.stringify({ platform, enabled }),
    }),

  bulkAccountAnalytics: (platform: 'tiktok' | 'instagram', enabled: boolean) =>
    apiFetch<{ updated: number; analyticsEnabled: boolean }>('/api/v1/farm/analytics/bulk', {
      method: 'POST', body: JSON.stringify({ platform, enabled }),
    }),

  runAccountWarmup: (id: string) =>
    apiFetch<{ ok: boolean; detail?: string; stats?: { videosWatched: number; likesGiven: number } }>(
      `/api/v1/farm/social-accounts/${id}/warmup`, { method: 'POST' }),

  bulkImportAccounts: (body: {
    accounts: Array<{
      platform: 'tiktok' | 'instagram' | 'youtube_shorts' | 'postbridge';
      accountName: string;
      authMethod?: 'official' | 'private' | 'device';
      accessToken?: string;
      refreshToken?: string;
      expiresAt?: string;
      igUserId?: string;
      // Private-path credentials
      username?: string;
      password?: string;
      sessionId?: string;
      cookie?: string;
      techData?: string;
      twoFactorSeed?: string;
      email?: string;
      emailPassword?: string;
      emailOAuthRefreshToken?: string;
      emailOAuthClientId?: string;
      // Device-path: id of the phone as known to ADB (serial)
      deviceId?: string;
      accountGroupId?: string;
      niche?: string;
      language?: string;
    }>;
    autoAssign?: boolean;
  }) => apiFetch<{ imported: number; results: Array<{ accountName: string; status: string; error?: string; note?: string }> }>(
    '/api/v1/farm/social-accounts/bulk',
    { method: 'POST', body: JSON.stringify(body) }
  ),

  setAccountCredentials: (id: string, body: {
    authMethod: 'official' | 'private' | 'device';
    username?: string;
    password?: string;
    sessionId?: string;
    accessToken?: string;
    deviceId?: string;
    email?: string;
    emailPassword?: string;
    twoFactorSeed?: string;
    emailOAuthRefreshToken?: string;
    emailOAuthClientId?: string;
    imapHost?: string;
    imapPort?: number;
  }) => apiFetch<{ updated: boolean; authMethod: string }>(
    `/api/v1/farm/social-accounts/${id}/credentials`,
    { method: 'PUT', body: JSON.stringify(body) }
  ),

  deviceLogin: (id: string) => apiFetch<{
    ok: boolean;
    deviceId: string;
    platform: string;
    alreadyLoggedIn?: boolean;
    detail: string;
    error?: string;
  }>(`/api/v1/farm/social-accounts/${id}/device-login`, { method: 'POST' }),

  /** Store bought-account cookies on the account (they are pushed to the board on login/publish). */
  setAccountCookies: (id: string, cookieNormalized: Record<string, string>) =>
    apiFetch<{ updated: boolean; account: { platform: string; deviceId: string } }>(
      `/api/v1/farm/social-accounts/${id}/cookies`,
      { method: 'POST', body: JSON.stringify({ cookieNormalized }) },
    ),

  testEmail: (id: string) => apiFetch<{
    ok: boolean;
    messageCount?: number;
    error?: string;
  }>(`/api/v1/farm/social-accounts/${id}/test-email`, { method: 'POST' }),

  submitCode: (id: string, code: string) => apiFetch<{
    ok: boolean;
    detail: string;
    error?: string;
  }>(`/api/v1/farm/social-accounts/${id}/submit-code`, {
    method: 'POST',
    body: JSON.stringify({ code }),
  }),

  resetDaily: (timezone?: string) => {
    const q = new URLSearchParams();
    if (timezone) q.set('timezone', timezone);
    return apiFetch<{ reset: number }>(`/api/v1/farm/social-accounts/reset-daily?${q}`, { method: 'POST' });
  },

  // Metrics
  metrics: () => apiFetch<FarmMetrics>('/api/v1/farm/metrics'),

  // Publishing diagnostics — "why can't I publish" chain check
  diagnostics: () => apiFetch<PublishDiagnostics>('/api/v1/farm/diagnostics'),

  // Physical phone farm devices (motherboard rack)
  listDevices: () => apiFetch<{ ok: boolean; total: number; devices: FarmDevice[]; error?: string }>('/api/v1/farm/devices'),

  /** Agent verifies the proxy from the farm PC first; a dead / wrong-password proxy is rejected with a clear error. */
  setDeviceProxy: (deviceId: string, body: Partial<DeviceProxyInput> & { proxyId?: string; activate?: boolean }) =>
    apiFetch<{ ok: boolean; check?: DeviceIpCheck; upstream?: ProxyTestResult; proxyId?: string; linkedAccounts?: number; syncError?: string }>(
      `/api/v1/farm/devices/${deviceId}/proxy`,
      { method: 'POST', body: JSON.stringify(body) },
    ),

  /** Check a proxy from the farm PC without touching any phone. */
  testFarmProxy: (body: Partial<DeviceProxyInput> & { proxyId?: string; deviceId?: string }) =>
    apiFetch<ProxyTestResult>('/api/v1/farm/devices/proxy/test', { method: 'POST', body: JSON.stringify(body) }),

  clearDeviceProxy: (deviceId: string) =>
    apiFetch<{ ok: boolean }>(`/api/v1/farm/devices/${deviceId}/clear-proxy`, { method: 'POST' }),

  checkDeviceIp: (deviceId: string) =>
    apiFetch<DeviceIpCheck>(`/api/v1/farm/devices/${deviceId}/check-ip`, { method: 'POST' }),

  rotateDeviceProxyIp: (deviceId: string, body?: { rotateUrl?: string; cooldownMs?: number }) =>
    apiFetch<{
      ok: boolean;
      deviceId: string;
      rotateUrl: string;
      statusCode?: number;
      rotateResponse?: string;
      check: DeviceIpCheck;
      error?: string;
    }>(`/api/v1/farm/devices/${deviceId}/rotate-ip`, { method: 'POST', body: JSON.stringify(body || {}) }),

  restartDeviceNetwork: (body: {
    deviceId?: string;
    mode?: 'ethernet' | 'wifi' | 'all';
    targetDeviceIds?: string[];
  }) =>
    apiFetch<{
      ok: boolean;
      total: number;
      successful: number;
      failed: number;
      results: Array<{
        deviceId: string;
        mode: string;
        ok: boolean;
        log: string;
      }>;
    }>('/api/v1/farm/devices/network/restart', { method: 'POST', body: JSON.stringify(body) }),

  batchSetDeviceProxies: (assignments: Array<{
    deviceId: string;
    host: string;
    port: number;
    username?: string;
    password?: string;
    type?: 'http' | 'https' | 'socks5' | 'residential' | 'mobile';
    rotateUrl?: string;
  }>) =>
    apiFetch<{
      ok: boolean;
      total: number;
      successful: number;
      failed: number;
      results: Array<{
        deviceId: string;
        ok: boolean;
        saved?: boolean;
        error?: string;
        syncError?: string;
        upstream?: { ip?: string; protocol?: 'http' | 'socks5' };
      }>;
    }>('/api/v1/farm/devices/proxy/batch-set', { method: 'POST', body: JSON.stringify({ assignments }) }),

  batchCheckDeviceIps: (deviceIds: string[]) =>
    apiFetch<{
      ok: boolean;
      count: number;
      results: Array<{ deviceId: string } & DeviceIpCheck>;
    }>('/api/v1/farm/devices/proxy/batch-check-ip', { method: 'POST', body: JSON.stringify({ deviceIds }) }),

  getProxyMode: () => apiFetch<ProxyModeState>('/api/v1/farm/devices/proxy/mode'),

  setProxyMode: (mode: 'shared_sequential' | 'private_parallel', inactivePolicy?: 'direct' | 'block') =>
    apiFetch<ProxyModeState>('/api/v1/farm/devices/proxy/mode', {
      method: 'POST',
      body: JSON.stringify({ mode, inactivePolicy }),
    }),

  getTrafficConfig: () =>
    apiFetch<{ ok: boolean; trafficSaver: 'block_media' | 'direct_media' | 'off'; trafficStandby: boolean }>(
      '/api/v1/farm/devices/proxy/traffic'
    ),

  setTrafficConfig: (trafficSaver?: 'block_media' | 'direct_media' | 'off', trafficStandby?: boolean) =>
    apiFetch<{ ok: boolean; trafficSaver: 'block_media' | 'direct_media' | 'off'; trafficStandby: boolean }>(
      '/api/v1/farm/devices/proxy/traffic',
      {
        method: 'POST',
        body: JSON.stringify({ trafficSaver, trafficStandby }),
      }
    ),

  optimizeDataSaver: (deviceId?: string) =>
    apiFetch<{ ok: boolean; total?: number; successful?: number }>(
      '/api/v1/farm/devices/proxy/optimize-data-saver',
      {
        method: 'POST',
        body: JSON.stringify({ deviceId }),
      }
    ),

  switchActiveProxyDevice: (deviceId: string, force?: boolean) =>
    apiFetch<{ ok: boolean; activeDeviceId: string; previousDeviceId?: string }>(
      '/api/v1/farm/devices/proxy/switch-active',
      { method: 'POST', body: JSON.stringify({ deviceId, force }) }
    ),

  viewTarget: (deviceId: string, body: ViewTargetParams) =>
    apiFetch<ViewTargetResponse>(`/api/v1/farm/devices/${deviceId}/view-target`, { method: 'POST', body: JSON.stringify(body) }),

  wbWarmup: (deviceId: string, body: WbWarmupParams) =>
    apiFetch<WbWarmupResponse>(`/api/v1/farm/devices/${deviceId}/wb-warmup`, { method: 'POST', body: JSON.stringify(body) }),

  rebootDevice: (deviceId: string) =>
    apiFetch<{ ok: boolean; message?: string }>(`/api/v1/farm/devices/${deviceId}/reboot`, { method: 'POST' }),

  wakeDevice: (deviceId: string) =>
    apiFetch<{ ok: boolean; message?: string }>(`/api/v1/farm/devices/${deviceId}/wake`, { method: 'POST' }),

  assignDeviceAccount: (deviceId: string, socialAccountId: string) =>
    apiFetch<{ ok: boolean; deviceId: string; socialAccountId: string }>(`/api/v1/farm/devices/${deviceId}/assign-account`, {
      method: 'POST',
      body: JSON.stringify({ socialAccountId }),
    }),

  unassignDeviceAccount: (deviceId: string, opts?: { socialAccountId?: string; platform?: string; all?: boolean }) =>
    apiFetch<{ ok: boolean; deviceId: string; unassignedCount: number }>(`/api/v1/farm/devices/${deviceId}/unassign-account`, {
      method: 'POST',
      body: JSON.stringify(opts || {}),
    }),

  screenshotDevice: (deviceId: string) =>
    apiFetch<{ ok: boolean; data?: any; error?: string }>(`/api/v1/farm/devices/${deviceId}/screenshot`, { method: 'POST' }),

  /** Live remote view frame as a binary Blob (no base64) + full device resolution. */
  async screenFrameDevice(deviceId: string, signal?: AbortSignal): Promise<{ blob: Blob; width: number; height: number }> {
    const url = `${BASE}/api/v1/farm/devices/${encodeURIComponent(deviceId)}/frame`;
    const get = () => fetch(url, { headers: { Authorization: `Bearer ${getAccessToken()}` }, signal, cache: 'no-store' });
    let res = await get();
    if (res.status === 401 && getAccessToken() && (await refreshTokens())) res = await get();
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error((body as any).error || (body as any).message || `HTTP ${res.status}`);
    }
    return {
      blob: await res.blob(),
      width: Number(res.headers.get('x-screen-width')) || 0,
      height: Number(res.headers.get('x-screen-height')) || 0,
    };
  },

  healDevice: (deviceId: string) =>
    apiFetch<{ ok: boolean; message?: string; error?: string }>(`/api/v1/farm/devices/${deviceId}/heal`, { method: 'POST' }),

  getDeviceHealth: (deviceId: string) =>
    apiFetch<BoardHealthInfo>(`/api/v1/farm/devices/${deviceId}/health`),

  optimizeFarm: (deviceIds?: string[]) =>
    apiFetch<{ ok: boolean; total?: number; results?: Array<{ deviceId: string; ok: boolean; message: string }> }>(
      '/api/v1/farm/devices/optimize-all',
      { method: 'POST', body: JSON.stringify({ deviceIds }) }
    ),

  tapDevice: (deviceId: string, body: { x?: number; y?: number; targetX?: number; targetY?: number; xPercent?: number; yPercent?: number; targetDeviceIds?: string[] }) =>
    apiFetch<{ ok: boolean; targetsCount?: number; successful?: number }>(`/api/v1/farm/devices/${deviceId}/tap`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  swipeDevice: (deviceId: string, body: {
    x1?: number; y1?: number; x2?: number; y2?: number;
    x1Percent?: number; y1Percent?: number; x2Percent?: number; y2Percent?: number;
    durationMs?: number; targetDeviceIds?: string[];
  }) =>
    apiFetch<{ ok: boolean; targetsCount?: number; successful?: number }>(`/api/v1/farm/devices/${deviceId}/swipe`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  sendDeviceKey: (deviceId: string, key: 'home' | 'back' | 'recents' | 'power' | 'wake' | 'volup' | 'voldown' | number, targetDeviceIds?: string[]) =>
    apiFetch<{ ok: boolean; targetsCount?: number; successful?: number }>(`/api/v1/farm/devices/${deviceId}/key`, {
      method: 'POST',
      body: JSON.stringify({ key, targetDeviceIds }),
    }),

  sendDeviceText: (deviceId: string, text: string, targetDeviceIds?: string[]) =>
    apiFetch<{ ok: boolean; targetsCount?: number; successful?: number }>(`/api/v1/farm/devices/${deviceId}/text`, {
      method: 'POST',
      body: JSON.stringify({ text, targetDeviceIds }),
    }),

  openDeviceApp: (deviceId: string, packageName: string, targetDeviceIds?: string[]) =>
    apiFetch<{ ok: boolean; targetsCount?: number; successful?: number }>(`/api/v1/farm/devices/${deviceId}/open-app`, {
      method: 'POST',
      body: JSON.stringify({ packageName, targetDeviceIds }),
    }),

  setDeviceOrientation: (deviceId: string, orientation: 0 | 1, targetDeviceIds?: string[]) =>
    apiFetch<{ ok: boolean; targetsCount?: number; successful?: number; orientation?: number }>(
      `/api/v1/farm/devices/${deviceId}/orientation`,
      {
        method: 'POST',
        body: JSON.stringify({ orientation, targetDeviceIds }),
      }
    ),

  acceptDeviceDialog: (deviceId: string, targetDeviceIds?: string[]) =>
    apiFetch<{ ok: boolean; targetsCount?: number; successful?: number }>(
      `/api/v1/farm/devices/${deviceId}/accept-dialog`,
      {
        method: 'POST',
        body: JSON.stringify({ targetDeviceIds }),
      }
    ),

  grantDevicePermissions: (deviceId: string, packageName?: string, targetDeviceIds?: string[]) =>
    apiFetch<{ ok: boolean; targetsCount?: number; successful?: number }>(
      `/api/v1/farm/devices/${deviceId}/grant-permissions`,
      {
        method: 'POST',
        body: JSON.stringify({ packageName, targetDeviceIds }),
      }
    ),

  uploadBoardPhoto: (deviceId: string, file: File) => {
    const form = new FormData();
    form.append('file', file);
    return apiFetch<{ path: string; scanRequested: boolean }>(
      `/api/v1/farm/devices/${encodeURIComponent(deviceId)}/photos`,
      { method: 'POST', body: form }
    );
  },

  uploadApk: (file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    return apiFetch<{ ok: boolean; filename: string; storageKey: string; apkUrl: string }>(
      '/api/v1/farm/apks/upload',
      { method: 'POST', body: fd }
    );
  },

  uploadAndInstallApk: (opts: {
    file: File;
    targetDeviceIds: string[];
    reinstall?: boolean;
    grantPermissions?: boolean;
  }) => {
    const fd = new FormData();
    // Append text fields FIRST so server streaming parser has target metadata immediately
    fd.append('targetDeviceIds', JSON.stringify(opts.targetDeviceIds));
    if (opts.reinstall !== undefined) fd.append('reinstall', String(opts.reinstall));
    if (opts.grantPermissions !== undefined) fd.append('grantPermissions', String(opts.grantPermissions));
    fd.append('file', opts.file);

    const q = new URLSearchParams({
      targetDeviceIds: opts.targetDeviceIds.join(','),
      reinstall: String(opts.reinstall ?? true),
      grantPermissions: String(opts.grantPermissions ?? true),
    });

    return apiFetch<{
      ok: boolean;
      total: number;
      successful: number;
      failed: number;
      apkSizeMb?: number;
      error?: string;
      results: Array<{
        deviceId: string;
        ok: boolean;
        durationMs: number;
        output: string;
        error?: string;
      }>;
    }>(`/api/v1/farm/devices/install-apk-file?${q.toString()}`, {
      method: 'POST',
      body: fd,
    });
  },

  installApk: (body: {
    apkUrl: string;
    targetDeviceIds: string[];
    reinstall?: boolean;
    grantPermissions?: boolean;
  }) =>
    apiFetch<{
      ok: boolean;
      total: number;
      successful: number;
      failed: number;
      apkSizeMb?: number;
      results: Array<{
        deviceId: string;
        ok: boolean;
        durationMs: number;
        output: string;
        error?: string;
      }>;
    }>('/api/v1/farm/devices/install-apk', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  batchAppAction: (body: {
    action: 'uninstall' | 'clear-data' | 'force-stop' | 'launch';
    packageName: string;
    targetDeviceIds: string[];
  }) =>
    apiFetch<{
      ok: boolean;
      action: string;
      packageName: string;
      total: number;
      successful: number;
      failed: number;
      results: Array<{
        deviceId: string;
        ok: boolean;
        output?: string;
        error?: string;
      }>;
    }>('/api/v1/farm/devices/apps/batch-action', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  listDeviceApps: (deviceId: string, thirdPartyOnly = true) =>
    apiFetch<{
      ok: boolean;
      deviceId: string;
      packages: string[];
      count: number;
    }>(`/api/v1/farm/devices/${deviceId}/apps?thirdPartyOnly=${thirdPartyOnly}`),

  listScriptPresets: () =>
    apiFetch<{ ok: boolean; presets: FarmScriptPreset[] }>('/api/v1/farm/scripts/presets'),

  listCustomScripts: () =>
    apiFetch<{ ok: boolean; scripts: CustomFarmScript[] }>('/api/v1/farm/scripts'),

  saveCustomScript: (body: Partial<CustomFarmScript>) =>
    apiFetch<{ ok: boolean; script: CustomFarmScript }>('/api/v1/farm/scripts', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  deleteCustomScript: (id: string) =>
    apiFetch<{ ok: boolean; deleted: boolean; id: string }>(`/api/v1/farm/scripts/${id}`, {
      method: 'DELETE',
    }),

  runFarmScript: (body: {
    engine: 'adb_flow' | 'autojs';
    steps?: FlowStep[];
    jsCode?: string;
    targetDeviceIds: string[];
    variables?: Record<string, string>;
    scriptName?: string;
  }) =>
    apiFetch<RunScriptBatchResult>('/api/v1/farm/devices/scripts/run', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  listSchedules: () =>
    apiFetch<{ ok: boolean; schedules: FarmSchedule[] }>('/api/v1/farm/schedules'),

  saveSchedule: (body: Partial<FarmSchedule>) =>
    apiFetch<{ ok: boolean; schedule: FarmSchedule }>('/api/v1/farm/schedules', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  deleteSchedule: (id: string) =>
    apiFetch<{ ok: boolean; deleted: boolean; id: string }>(`/api/v1/farm/schedules/${id}`, {
      method: 'DELETE',
    }),

  toggleSchedule: (id: string, isActive: boolean) =>
    apiFetch<{ ok: boolean; schedule: FarmSchedule }>(`/api/v1/farm/schedules/${id}/toggle`, {
      method: 'POST',
      body: JSON.stringify({ isActive }),
    }),

  runScheduleNow: (id: string) =>
    apiFetch<{ ok: boolean; log: FarmScheduleRunLog }>(`/api/v1/farm/schedules/${id}/run-now`, {
      method: 'POST',
    }),

  getScheduleHistory: (id: string) =>
    apiFetch<{ ok: boolean; history: FarmScheduleRunLog[] }>(`/api/v1/farm/schedules/${id}/history`),
};

export interface FarmSchedule {
  id: string;
  tenantId: string;
  name: string;
  description?: string;
  isActive: boolean;
  triggerType: 'interval' | 'cron' | 'once';
  intervalMinutes?: number;
  cronExpression?: string;
  runOnceAt?: string;
  jitterMinutes?: number;
  engine: 'adb_flow' | 'autojs';
  presetId?: string;
  steps?: any[];
  jsCode?: string;
  variables?: Record<string, string>;
  targetMode: 'all' | 'custom';
  targetDeviceIds?: string[];
  lastRunAt?: string;
  lastRunStatus?: 'success' | 'failed' | 'partial';
  nextRunAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface FarmScheduleRunLog {
  id: string;
  scheduleId: string;
  scheduleName: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  status: 'success' | 'failed' | 'partial';
  targetsCount: number;
  successful: number;
  failed: number;
  devices: Record<string, { ok: boolean; stepsExecuted: number; totalSteps: number; error?: string }>;
  error?: string;
}

export interface FlowStep {
  type: 'launch' | 'sleep' | 'tap' | 'swipe' | 'random_scroll' | 'text' | 'key' | 'clear_data' | 'stop_app' | 'open_url' | 'shell';
  [key: string]: any;
}

export interface ScriptVariable {
  key: string;
  label: string;
  defaultValue?: string;
  required?: boolean;
}

export interface FarmScriptPreset {
  id: string;
  name: string;
  category: string;
  description: string;
  engine: 'adb_flow' | 'autojs';
  variables: ScriptVariable[];
  steps?: FlowStep[];
  jsCode?: string;
}

export interface CustomFarmScript {
  id: string;
  name: string;
  category: string;
  description?: string;
  engine: 'adb_flow' | 'autojs';
  steps?: FlowStep[];
  jsCode?: string;
  variables?: ScriptVariable[];
  createdAt: string;
  updatedAt: string;
}

export interface RunScriptBatchResult {
  ok: boolean;
  engine: 'adb_flow' | 'autojs';
  targetsCount: number;
  successful: number;
  failed: number;
  devices: Record<string, {
    serial: string;
    ok: boolean;
    stepsExecuted: number;
    totalSteps: number;
    totalDurationMs: number;
    stepLogs: Array<{
      stepIndex: number;
      type: string;
      description: string;
      status: 'success' | 'failed' | 'skipped';
      durationMs: number;
      error?: string;
    }>;
    error?: string;
  }>;
}

export interface BoardHealthInfo {
  deviceId: string;
  online: boolean;
  batteryLevel?: number;
  batteryTemp?: number;
  freeRamMb?: number;
  error?: string;
}

export interface FarmDevice {
  deviceId: string;
  name: string;
  model: string;
  online: boolean;
  apps?: Record<string, boolean>;
  assignedAccount?: {
    id: string;
    accountName: string;
    platform: string;
    healthScore: number;
    warmupStatus: string;
    warmupCount: number;
  } | null;
  assignedAccounts?: Array<{
    id: string;
    accountName: string;
    platform: string;
    healthScore: number;
    warmupStatus: string;
    warmupCount: number;
    followers?: number | null;
  }>;
  /** Proxy applied on the phone (password is never sent to the browser — see hasPassword). */
  proxy?: {
    host: string;
    port: number;
    type?: string;
    username?: string;
    hasPassword?: boolean;
    rotateUrl?: string;
  } | null;
  /** Live routing state from the farm gateway. */
  proxyStatus?: {
    route: DeviceRoute;
    method: 'transparent' | 'system_proxy' | null;
    applyError?: string;
    transparentError?: string;
    gateway?: { activeConnections: number; lastError?: string; bytesDown?: number; bytesUp?: number; totalConnections?: number };
  } | null;
  /** Proxy the assigned account is linked to in the DB. */
  accountProxy?: { id: string; host: string; port: number; type: string } | null;
}

/** proxy = via its proxy · direct = farm's own IP (shared mode, inactive) · block = no traffic · none = not configured */
export type DeviceRoute = 'proxy' | 'direct' | 'block' | 'none';

export interface DeviceProxyInput {
  host: string;
  port: number;
  username?: string;
  /** Empty = keep the password already stored on the farm for the same host/port/user. */
  password?: string;
  /** Optional hint — the farm auto-detects HTTP vs SOCKS5. */
  type?: 'http' | 'https' | 'socks5' | 'residential' | 'mobile';
  rotateUrl?: string;
}

export interface ProxyTestResult {
  ok: boolean;
  upstream?: string;
  protocol?: 'http' | 'socks5';
  ip?: string;
  latencyMs?: number;
  error?: string;
  code?: string;
}

export interface ProxyModeState {
  ok: boolean;
  mode: 'shared_sequential' | 'private_parallel';
  inactivePolicy: 'direct' | 'block';
  trafficSaver?: 'block_media' | 'direct_media' | 'off';
  trafficStandby?: boolean;
  activeDeviceId: string | null;
  busyDeviceId?: string | null;
  hasSharedProxy: boolean;
}

export interface DeviceIpCheck {
  ok: boolean;
  ip?: string;
  country?: string;
  city?: string;
  isp?: string;
  /** Must be proxied but exits via the farm's own IP. */
  leakDetected: boolean;
  /** Exits via the farm's own IP (expected for route direct/none). */
  exposesHostIp?: boolean;
  hostIp?: string;
  route?: DeviceRoute;
  method?: 'transparent' | 'system_proxy';
  error?: string;
}

export interface ViewTargetParams {
  platform: 'instagram' | 'tiktok';
  targetUsername: string;
  watchDurationSeconds?: number;
  scrollCount?: number;
  likeProbability?: number;
  checkIpFirst?: boolean;
}

export interface ViewTargetResponse {
  ok: boolean;
  detail?: string;
  ipCheck?: DeviceIpCheck;
  stats?: {
    platform: string;
    targetUsername: string;
    scrollCount: number;
    baseWatchSeconds: number;
    likesGiven?: number;
  };
}

export interface WbWarmupParams {
  sku: string | number;
  dwellDurationSeconds?: number;
  swipePhotos?: boolean;
  readReviews?: boolean;
  addToFavorites?: boolean;
  checkIpFirst?: boolean;
}

export interface WbWarmupResponse {
  ok: boolean;
  sku: string;
  detail?: string;
  ipCheck?: DeviceIpCheck;
  stats?: {
    dwellSeconds: number;
    photosSwiped: number;
    addedToFavorites: boolean;
  };
}


export interface PublishDiagnostics {
  canPublishNow: boolean;
  publisher: { ok: boolean; reason?: string; url?: string; checkedAt?: string; stale?: boolean };
  checks: Array<{ id: string; ok: boolean; label: string; fix?: string }>;
  accounts: { total: number; ready: number; blockers: Record<string, number> };
  proxies: { total: number; active: number; accountsWithoutProxy: number };
}

export interface ProjectHubDetail {
  project: Project & { _count: { videos: number; assets: number; sourceVideos: number } };
  rawVideos: Array<SourceVideo & { url: string | null }>;
  masterClips: Array<EditClip & { url: string | null; thumbnailUrl: string | null; project: { id: string; name: string; mode: string; aspect: string } }>;
  uniqueVariants: Array<UniqueVariant & { url: string | null; thumbnailUrl: string | null; uniquifyJob: { id: string; status: string; variantCount: number; sourceVideoId: string } }>;
  distributeJobs: Array<DistributeJob & { items: Array<DistributeItem & { socialAccount: { id: string; accountName: string; platform: string; deviceId?: string | null } }> }>;
}

export const projectsApi = {
  list: () => apiFetch<Project[]>('/api/v1/projects'),

  get: (id: string) => apiFetch<ProjectDetail>(`/api/v1/projects/${id}`),

  hub: (id: string) => apiFetch<ProjectHubDetail>(`/api/v1/projects/${id}/hub`),

  uploadSourceVideo: async (projectId: string, file: File): Promise<SourceVideo & { url: string | null }> => {
    const form = new FormData();
    form.append('file', file);
    return apiFetch<SourceVideo & { url: string | null }>(
      `/api/v1/projects/${projectId}/source-videos/upload`,
      { method: 'POST', body: form },
    );
  },

  deleteSourceVideo: (projectId: string, videoId: string) =>
    apiFetch<void>(`/api/v1/projects/${projectId}/source-videos/${videoId}`, { method: 'DELETE' }),

  create: (body: { name: string; description?: string }) =>
    apiFetch<Project>('/api/v1/projects', { method: 'POST', body: JSON.stringify(body) }),

  update: (id: string, body: { name?: string; description?: string }) =>
    apiFetch<Project>(`/api/v1/projects/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),

  delete: (id: string) =>
    apiFetch<void>(`/api/v1/projects/${id}`, { method: 'DELETE' }),
};

// ── Product Types ─────────────────────────────────────────────────────────────

export interface Product {
  id: string;
  name: string;
  description: string | null;
  features: string[];
  targetAudience: string | null;
  brandVoice: string | null;
  category: string | null;
  price: string | null;
  websiteUrl: string | null;
  images: string[];
  isArchived: boolean;
  createdAt: string;
  updatedAt: string;
  _count?: { videos: number };
}

export interface ProductDetail extends Product {
  videos: Array<{
    id: string;
    title: string;
    status: string;
    thumbnailUrl: string | null;
    durationSec: number | null;
    createdAt: string;
  }>;
}

// ── Products API ──────────────────────────────────────────────────────────────

export const productsApi = {
  list: (params: { projectId?: string; page?: number; limit?: number } = {}) => {
    const q = new URLSearchParams();
    if (params.projectId) q.set('projectId', params.projectId);
    if (params.page) q.set('page', String(params.page));
    if (params.limit) q.set('limit', String(params.limit));
    return apiFetch<{ data: Product[]; pagination: Pagination }>(`/api/v1/products?${q}`);
  },

  get: (id: string) => apiFetch<ProductDetail>(`/api/v1/products/${id}`),

  create: (body: {
    name: string;
    description?: string;
    features?: string[];
    targetAudience?: string;
    brandVoice?: string;
    category?: string;
    price?: string;
    websiteUrl?: string;
    images?: string[];
    projectId?: string;
  }) =>
    apiFetch<Product>('/api/v1/products', { method: 'POST', body: JSON.stringify(body) }),

  update: (id: string, body: {
    name?: string;
    description?: string;
    features?: string[];
    targetAudience?: string;
    brandVoice?: string;
    category?: string;
    price?: string;
    websiteUrl?: string;
    images?: string[];
  }) =>
    apiFetch<Product>(`/api/v1/products/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),

  delete: (id: string) =>
    apiFetch<void>(`/api/v1/products/${id}`, { method: 'DELETE' }),

  uploadImage: async (file: File): Promise<{ key: string; url: string }> => {
    const form = new FormData();
    form.append('file', file);
    return apiFetch<{ key: string; url: string }>('/api/v1/products/upload', { method: 'POST', body: form });
  },

  scrapeWb: (url: string) =>
    apiFetch<{
      articleId: string;
      name: string;
      description: string;
      price: string | null;
      brand: string;
      characteristics: string[];
      imageUrls: string[];
      sourceUrl: string;
    }>('/api/v1/products/scrape-wb', { method: 'POST', body: JSON.stringify({ url }) }),
};

// ── Uniquify Types ────────────────────────────────────────────────────────────

export interface SourceVideo {
  id: string;
  title: string;
  description: string | null;
  status: string;
  storageKey: string;
  durationSec: number | null;
  width: number | null;
  height: number | null;
  fps: number | null;
  fileSizeMb: number | null;
  createdAt: string;
}

export interface UniquifyJob {
  id: string;
  sourceVideoId: string;
  status: string;
  variantCount: number;
  completedCount: number;
  failedCount: number;
  creditsUsed: number;
  error: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface UniquifyJobDetail extends UniquifyJob {
  sourceVideo: SourceVideo;
  variants: UniqueVariant[];
}

export interface BgmTrack {
  key: string;
  name: string;
  url: string | null;
}

export interface TtsVoice {
  id: string;
  name: string;
  provider?: 'fish' | 'gptunnel';
  gender?: string;
}

export interface UniqueVariant {
  id: string;
  variantIndex: number;
  status: string;
  outputKey: string | null;
  thumbnailKey: string | null;
  downloadUrl: string | null;
  thumbnailUrl: string | null;
  durationSec: number | null;
  width: number | null;
  height: number | null;
  subtitleStyle: string | null;
  generatedCaption?: string | null;
  generatedHashtags?: string[];
  transforms?: VariantTransforms | null;
  error: string | null;
  createdAt: string;
}

export interface UniquenessDist { visual: number | null; audio: number | null }

/** Per-variant recipe + measured uniqueness (video-processor uniqueness.py). */
export interface VariantTransforms {
  seed?: number;
  recipe?: {
    level?: string; zoom?: number; rotate_deg?: number; mirror?: boolean; hue_deg?: number;
    speed?: number; trim_head?: number; pitch_semitones?: number; frame_layout?: boolean;
    crf?: number; gop?: number; make?: string; model?: string; montage_segments?: number;
  };
  uniqueness?: {
    vs_source?: UniquenessDist | null;
    nearest_sibling?: UniquenessDist | null;
    score?: number | null;
    ok?: boolean;
    reason?: string | null;
  };
}

export interface DistributeJob {
  id: string;
  uniquifyJobId: string;
  status: string;
  staggerMinutes: number;
  captionTemplate: string | null;
  hashtags: string[];
  totalItems: number;
  publishedCount: number;
  failedCount: number;
  error: string | null;
  createdAt: string;
  completedAt: string | null;
  _count?: { items: number };
}

export interface DistributeItem {
  id: string;
  status: string;
  scheduledAt: string | null;
  publishedAt: string | null;
  caption: string | null;
  hashtags: string[];
  error: string | null;
  uniqueVariant: { id: string; variantIndex: number; outputKey: string | null; thumbnailKey: string | null };
  socialAccount: { id: string; platform: string; accountName: string; deviceId?: string | null };
  publishJob: { id: string; status: string; publishedAt: string | null; externalPostId: string | null; error: string | null } | null;
}

export interface DistributeJobDetail extends DistributeJob {
  items: DistributeItem[];
}

// ── Distribute schedules (CRON автопубликация уникализированных вариантов) ───

export interface DistributeSchedule {
  id: string;
  name: string;
  isActive: boolean;
  cronExpression: string;
  timezone: string;
  uniquifyJobId: string | null;
  socialAccountIds: string[];
  accountGroupId: string | null;
  variantsPerAccount: number;
  staggerMinutes: number;
  captionTemplate: string | null;
  hashtags: string[];
  lastRunAt: string | null;
  nextRunAt: string | null;
  totalRuns: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DistributeScheduleInput {
  name?: string;
  cronExpression: string;
  timezone?: string;
  isActive?: boolean;
  uniquifyJobId?: string;
  socialAccountIds?: string[];
  accountGroupId?: string;
  variantsPerAccount?: number;
  staggerMinutes?: number;
  captionTemplate?: string;
  hashtags?: string[];
}

// ── Campaigns (сквозной автопилот) ───────────────────────────────────────────

export type CampaignStatus = 'draft' | 'active' | 'paused' | 'completed' | 'archived';
export type CampaignContentSource = 'uniquify' | 'generate' | 'montage' | 'manual';

export interface Campaign {
  id: string;
  name: string;
  status: CampaignStatus;
  productId: string | null;
  contentSource: CampaignContentSource;
  sourceConfig: Record<string, unknown>;
  bufferDays: number;
  accountGroupId: string | null;
  socialAccountIds: string[];
  platforms: string[];
  postsPerAccountPerDay: number;
  cronExpression: string;
  timezone: string;
  staggerMinutes: number;
  captionTemplate: string | null;
  hashtags: string[];
  minHealth: number;
  dedupPerAccount: boolean;
  respectWarmup: boolean;
  startAt: string | null;
  endAt: string | null;
  lastRunAt: string | null;
  nextRunAt: string | null;
  variantsPublished: number;
  postsPublished: number;
  postsFailed: number;
  lastError: string | null;
  createdAt: string;
  product?: { name: string } | null;
}

export interface CampaignRun {
  id: string;
  kind: string;
  summary: Record<string, unknown>;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface CampaignInput {
  name: string;
  productId?: string;
  contentSource?: CampaignContentSource;
  sourceConfig?: Record<string, unknown>;
  bufferDays?: number;
  accountGroupId?: string;
  socialAccountIds?: string[];
  platforms?: string[];
  postsPerAccountPerDay?: number;
  cronExpression: string;
  timezone?: string;
  staggerMinutes?: number;
  captionTemplate?: string;
  hashtags?: string[];
  minHealth?: number;
  dedupPerAccount?: boolean;
  respectWarmup?: boolean;
  startAt?: string;
  endAt?: string;
}

export interface CampaignDetail {
  campaign: Campaign & { runs: CampaignRun[]; product?: { id: string; name: string } | null };
  distributeJobs: DistributeJob[];
  bufferReady: number;
}

export const campaignsApi = {
  list: () => apiFetch<{ campaigns: Campaign[] }>('/api/v1/campaigns').then(r => r.campaigns),
  get: (id: string) => apiFetch<CampaignDetail>(`/api/v1/campaigns/${id}`),
  create: (body: CampaignInput) =>
    apiFetch<{ campaign: Campaign }>('/api/v1/campaigns', { method: 'POST', body: JSON.stringify(body) }).then(r => r.campaign),
  update: (id: string, body: Partial<CampaignInput>) =>
    apiFetch<{ campaign: Campaign }>(`/api/v1/campaigns/${id}`, { method: 'PATCH', body: JSON.stringify(body) }).then(r => r.campaign),
  activate: (id: string) => apiFetch<{ campaign: Campaign }>(`/api/v1/campaigns/${id}/activate`, { method: 'POST' }).then(r => r.campaign),
  pause: (id: string) => apiFetch<{ campaign: Campaign }>(`/api/v1/campaigns/${id}/pause`, { method: 'POST' }).then(r => r.campaign),
  complete: (id: string) => apiFetch<{ campaign: Campaign }>(`/api/v1/campaigns/${id}/complete`, { method: 'POST' }).then(r => r.campaign),
  runNow: (id: string) => apiFetch<{ queued: boolean }>(`/api/v1/campaigns/${id}/run-now`, { method: 'POST' }),
  remove: (id: string) => apiFetch<void>(`/api/v1/campaigns/${id}`, { method: 'DELETE' }),
};

export const distributeSchedulesApi = {
  list: () =>
    apiFetch<{ schedules: DistributeSchedule[] }>('/api/v1/distribute-schedules').then(r => r.schedules),

  create: (body: DistributeScheduleInput) =>
    apiFetch<{ schedule: DistributeSchedule }>('/api/v1/distribute-schedules', {
      method: 'POST',
      body: JSON.stringify(body),
    }).then(r => r.schedule),

  update: (id: string, body: Partial<DistributeScheduleInput>) =>
    apiFetch<{ schedule: DistributeSchedule }>(`/api/v1/distribute-schedules/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }).then(r => r.schedule),

  remove: (id: string) =>
    apiFetch<void>(`/api/v1/distribute-schedules/${id}`, { method: 'DELETE' }),
};

// ── Uniquify API ──────────────────────────────────────────────────────────────

export const uniquifyApi = {
  upload: async (file: File, body: { title?: string; description?: string; projectId?: string }) => {
    const form = new FormData();
    form.append('file', file);
    if (body.title) form.append('title', body.title);
    if (body.description) form.append('description', body.description);
    if (body.projectId) form.append('projectId', body.projectId);
    return apiFetch<SourceVideo>('/api/v1/uniquify/source-videos/upload', { method: 'POST', body: form });
  },

  confirmUpload: (id: string) =>
    apiFetch<void>(`/api/v1/uniquify/source-videos/${id}/confirm-upload`, { method: 'POST' }),

  listSourceVideos: (params: { page?: number; limit?: number } = {}) => {
    const q = new URLSearchParams();
    if (params.page) q.set('page', String(params.page));
    if (params.limit) q.set('limit', String(params.limit));
    return apiFetch<{ items: SourceVideo[]; pagination: Pagination }>(`/api/v1/uniquify/source-videos?${q}`);
  },

  getSourceVideo: (id: string) =>
    apiFetch<SourceVideo & { downloadUrl: string | null }>(`/api/v1/uniquify/source-videos/${id}`),

  createJob: (body: {
    sourceVideoId: string;
    variantCount: number;
    projectId?: string;
    targetPlatforms?: string[];
    config?: {
      mode?: 'preserve_context' | 'remix_montage';
      stealthLevel?: 'standard' | 'maximum';
      additionalSourceVideoIds?: string[];
      bgmTrackKeys?: string[];
      bgmVolume?: number;
      enableBgm?: boolean;
      voiceId?: string;
      language?: string;
      targetSeconds?: number;
      productInfo?: string;
      enableSubtitles?: boolean;
      aspectRatio?: "9:16" | "1:1" | "16:9" | "4:5";
      fps?: number;
      beatSync?: boolean;
      allowMirror?: boolean;
      frameLayout?: "auto" | "on" | "off";
      ttsProvider?: "fish" | "gptunnel";
    };
  }) =>
    apiFetch<UniquifyJob>('/api/v1/uniquify/uniquify-jobs', { method: 'POST', body: JSON.stringify(body) }),

  // ── Background-music library ─────────────────────────────────────────────
  uploadBgm: async (file: File) => {
    const form = new FormData();
    form.append('file', file);
    return apiFetch<BgmTrack>('/api/v1/uniquify/bgm/upload', { method: 'POST', body: form });
  },

  listBgm: () => apiFetch<{ items: BgmTrack[] }>(`/api/v1/uniquify/bgm`),

  listVoices: () => apiFetch<{ items: TtsVoice[] }>(`/api/v1/uniquify/voices`),

  deleteBgm: (key: string) =>
    apiFetch<void>(`/api/v1/uniquify/bgm?key=${encodeURIComponent(key)}`, { method: 'DELETE' }),

  listJobs: (params: { status?: string; page?: number; limit?: number } = {}) => {
    const q = new URLSearchParams();
    if (params.status) q.set('status', params.status);
    if (params.page) q.set('page', String(params.page));
    if (params.limit) q.set('limit', String(params.limit));
    return apiFetch<{ items: UniquifyJob[]; pagination: Pagination }>(`/api/v1/uniquify/uniquify-jobs?${q}`);
  },

  getJob: (id: string) => apiFetch<UniquifyJobDetail>(`/api/v1/uniquify/uniquify-jobs/${id}`),

  listVariants: (jobId: string, params: { status?: string; page?: number; limit?: number } = {}) => {
    const q = new URLSearchParams();
    if (params.status) q.set('status', params.status);
    if (params.page) q.set('page', String(params.page));
    if (params.limit) q.set('limit', String(params.limit));
    return apiFetch<{ items: UniqueVariant[]; pagination: Pagination }>(`/api/v1/uniquify/uniquify-jobs/${jobId}/variants?${q}`);
  },

  cancelJob: (id: string) =>
    apiFetch<{ status: string }>(`/api/v1/uniquify/uniquify-jobs/${id}/cancel`, { method: 'POST' }),

  retryFailed: (id: string) =>
    apiFetch<{ status: string; retriedCount: number }>(`/api/v1/uniquify/uniquify-jobs/${id}/retry-failed`, { method: 'POST' }),

  createDistribute: (jobId: string, body: {
    socialAccountIds: string[];
    staggerMinutes?: number;
    captionTemplate?: string;
    hashtags?: string[];
    assignments?: Array<{ variantId: string; socialAccountId: string; caption?: string; hashtags?: string[] }>;
  }) =>
    apiFetch<DistributeJob>(`/api/v1/uniquify/uniquify-jobs/${jobId}/distribute`, { method: 'POST', body: JSON.stringify(body) }),

  listDistributes: (jobId: string) =>
    apiFetch<{ items: DistributeJob[] }>(`/api/v1/uniquify/uniquify-jobs/${jobId}/distribute`),

  getDistribute: (id: string) => apiFetch<DistributeJobDetail>(`/api/v1/uniquify/distribute-jobs/${id}`),

  cancelDistribute: (id: string) =>
    apiFetch<{ status: string }>(`/api/v1/uniquify/distribute-jobs/${id}/cancel`, { method: 'POST' }),
};

export interface VideoPreset {
  id: string;
  tenantId: string;
  productId: string;
  name: string;
  status: 'draft' | 'preview' | 'active' | 'paused';
  heygenAvatarId: string;
  heygenVoiceId: string;
  editStyle: string;
  targetDurationSec: number;
  customPrompt: string | null;
  cronExpression: string | null;
  timezone: string;
  autoPublish: boolean;
  publishPlatforms: string[];
  socialAccountIds: string[];
  bgmEnabled: boolean;
  totalRuns: number;
  lastRunAt: string | null;
  nextRunAt: string | null;
  isArchived: boolean;
  createdAt: string;
  updatedAt: string;
  product?: { id: string; name: string };
  previewVideo?: { id: string; status: string; outputUrl: string | null; thumbnailUrl?: string | null };
  _count?: { videos: number };
}

export interface PresetCreateBody {
  productId: string;
  name?: string;
  heygenAvatarId?: string;
  heygenVoiceId?: string;
  editStyle?: string;
  targetDurationSec?: number;
  customPrompt?: string;
  cronExpression?: string;
  timezone?: string;
  autoPublish?: boolean;
  publishPlatforms?: string[];
  socialAccountIds?: string[];
  bgmEnabled?: boolean;
}

export const presetsApi: {
  list: (params?: { productId?: string; status?: string; page?: number; limit?: number }) => Promise<{ presets: VideoPreset[]; total: number; page: number; limit: number }>;
  get: (id: string) => Promise<{ preset: VideoPreset }>;
  create: (body: PresetCreateBody) => Promise<{ preset: VideoPreset }>;
  update: (id: string, body: Partial<PresetCreateBody>) => Promise<{ preset: VideoPreset }>;
  delete: (id: string) => Promise<void>;
  preview: (id: string) => Promise<{ video: any; jobId: string }>;
  activate: (id: string) => Promise<{ preset: VideoPreset }>;
  pause: (id: string) => Promise<{ preset: VideoPreset }>;
} = {
  list: (params?: { productId?: string; status?: string; page?: number; limit?: number }) => {
    const qs = new URLSearchParams();
    if (params?.productId) qs.set('productId', params.productId);
    if (params?.status) qs.set('status', params.status);
    if (params?.page) qs.set('page', String(params.page));
    if (params?.limit) qs.set('limit', String(params.limit));
    const query = qs.toString();
    return apiFetch<{ presets: VideoPreset[]; total: number; page: number; limit: number }>(
      `/api/v1/presets${query ? `?${query}` : ''}`,
    );
  },

  get: (id: string) =>
    apiFetch<{ preset: VideoPreset }>(`/api/v1/presets/${id}`),

  create: (body: PresetCreateBody) =>
    apiFetch<{ preset: VideoPreset }>('/api/v1/presets', { method: 'POST', body: JSON.stringify(body) }),

  update: (id: string, body: Partial<PresetCreateBody>) =>
    apiFetch<{ preset: VideoPreset }>(`/api/v1/presets/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),

  delete: (id: string) =>
    apiFetch<void>(`/api/v1/presets/${id}`, { method: 'DELETE' }),

  preview: (id: string) =>
    apiFetch<{ video: any; jobId: string }>(`/api/v1/presets/${id}/preview`, { method: 'POST' }),

  activate: (id: string) =>
    apiFetch<{ preset: VideoPreset }>(`/api/v1/presets/${id}/activate`, { method: 'POST' }),

  pause: (id: string) =>
    apiFetch<{ preset: VideoPreset }>(`/api/v1/presets/${id}/pause`, { method: 'POST' }),
};

// ── Smart editor (intelligent cutting / montage) ──────────────────────────────

export type EditMode = 'uniquify_source' | 'smart_montage';
export type EditGeometry = 'highlights' | 'mix';
export type EditAspect = '9:16' | '1:1' | '16:9' | '4:5';
export type EditAudioMode = 'keep' | 'replace';
export type EditProjectStatus =
  | 'draft' | 'analyzing' | 'ready' | 'rendering' | 'completed' | 'failed';

/** What the user is making in the editor (drives mode/geometry server-side). */
export type EditProduct = 'uniquify_one' | 'uniquify_multi' | 'smart_montage';
export type EditPace = 'calm' | 'normal' | 'fast';

export interface MontageOptions {
  hook?: 'off' | 'yasumo';
  transition?: 'auto' | 'cut' | 'animated';
  dynamicSubtitles?: boolean;
  expressiveVoice?: boolean;
  nativeStory?: boolean;
}

export interface EditProject {
  id: string;
  name: string;
  mode: EditMode;
  geometry: EditGeometry;
  status: EditProjectStatus;
  aspect: EditAspect;
  fps: number;
  smartCrop: boolean;
  audioMode: EditAudioMode;
  subtitleStyle: string;
  useVision: boolean;
  targetClipCount: number;
  targetClipSeconds: number;
  voiceId?: string;
  error?: string | null;
  workspaceProjectId?: string | null;
  config?: Record<string, unknown> | null;
  createdAt: string;
  _count?: { sources: number; clips: number };
}

export interface EditSource {
  id: string;
  storageKey: string;
  order: number;
  durationSec?: number | null;
  width?: number | null;
  height?: number | null;
  url?: string | null;
  /** Полный SourceAnalysis JSON; здесь типизировано только нужное UI. */
  analysis?: { transcript_error?: string | null } | null;
}

export interface EdlSubtitleLine {
  start: number;
  end: number;
  text: string;
  words?: { start: number; end: number; text: string }[];
}

export interface EditClip {
  id: string;
  projectId?: string;
  title: string;
  order: number;
  included: boolean;
  score: number;
  transcriptSnippet?: string | null;
  thumbnailKey?: string | null;
  thumbnailUrl?: string | null;
  outputKey?: string | null;
  outputUrl?: string | null;
  outputSourceVideoId?: string | null;
  durationSec?: number | null;
  edl?: {
    segments?: { src_idx: number; start: number; end: number; score: number }[];
    subtitles?: EdlSubtitleLine[];
    transitions?: boolean | null;
    warning?: string;
    script?: ClipScriptRecord;
    voiceover?: ClipVoiceRecord;
  };
  voiceoverUrl?: string | null;
}

export interface EditProjectDetail extends EditProject {
  sources: EditSource[];
  clips: EditClip[];
  /** Presigned project-level AI voiceover. */
  voiceoverUrl?: string | null;
}

export interface AiStatus {
  llmProviders: string[];
  openrouter: boolean;
  gptunnel: boolean;
  fishAudio: boolean;
  openrouterModels: string[];
  fishModels: string[];
}

export interface ClipScriptRecord {
  text: string; hook: string; title: string;
  captions: { caption: string; hashtags: string[] }[];
  style: string; provider: string; model: string; at: string;
}

export interface ClipVoiceRecord {
  key: string; text: string; voiceId: string; speed: number; durationSec: number; model: string; at: string;
}

export interface GeneratedVoiceResult {
  storageKey: string;
  audioUrl: string;
  durationSec: number;
  targetSeconds: number;
  diffSec: number;
  words: number;
  wps: number;
  model: string;
  clipId: string | null;
  cleanText: string;
  status: string;
}

export interface EditOutput {
  id: string;
  title: string;
  durationSec?: number | null;
  phash?: string | null;
  sourceVideoId?: string | null;
  url: string | null;
  thumbnailUrl: string | null;
}

export interface FishAudioVoice {
  id: string;
  name: string;
  gender: 'male' | 'female' | 'unknown';
  category: string;
  description: string;
  previewText: string;
}

export interface SubtitlePreset {
  id: string;
  name: string;
  badge?: string;
  description: string;
  highlightColor: string;
  preview: string;
}

export interface GeneratedScriptResult {
  hook: string;
  script: string;
  title: string;
  captions: Array<{ caption: string; hashtags: string[] }>;
  words: number;
  targetWords: number;
  estSeconds: number;
  targetSeconds: number;
  wps: number;
  provider: string;
  model: string;
  notes: string[];
  clipId: string | null;
}

export const editorApi = {
  listProjects: () => apiFetch<{ projects: EditProject[] }>('/api/v1/editor/projects'),

  getProject: (id: string) => apiFetch<EditProjectDetail>(`/api/v1/editor/projects/${id}`),

  createProject: (body: Partial<EditProject> & {
    name: string; product?: EditProduct; variantCount?: number; pace?: EditPace; hookFirst?: boolean;
  }) =>
    apiFetch<EditProject>('/api/v1/editor/projects', {
      method: 'POST', body: JSON.stringify(body),
    }),

  patchProject: (id: string, body: Partial<EditProject> & {
    variantCount?: number; pace?: EditPace; hookFirst?: boolean;
  }) =>
    apiFetch<EditProject>(`/api/v1/editor/projects/${id}`, {
      method: 'PATCH', body: JSON.stringify(body),
    }),

  getVoices: (params?: { query?: string }) => {
    const qs = params?.query ? `?query=${encodeURIComponent(params.query)}` : '';
    return apiFetch<{ voices: FishAudioVoice[]; community: FishAudioVoice[]; configured: boolean }>(`/api/v1/editor/voices${qs}`);
  },

  getPresets: () => apiFetch<{ subtitleStyles: SubtitlePreset[] }>('/api/v1/editor/presets'),

  aiStatus: () => apiFetch<AiStatus>('/api/v1/editor/ai/status'),

  voicePreview: (voiceId: string, speed = 1) =>
    apiFetch<{ audioUrl: string }>('/api/v1/editor/ai/voice-preview', {
      method: 'POST', body: JSON.stringify({ voiceId, speed }),
    }),

  generateScript: (id: string, body: {
    clipId?: string;
    style?: string;
    targetSeconds?: number;
    productName?: string;
    productInfo?: string;
    audience?: string;
    ctaType?: 'article' | 'direct' | 'auto' | 'none';
    directWord?: string;
    mode?: 'generate' | 'fit' | 'rewrite';
    currentScript?: string;
    measuredSeconds?: number;
    voiceId?: string;
    speed?: number;
    captionsCount?: number;
    useSourceTranscript?: boolean;
  }) =>
    apiFetch<GeneratedScriptResult>(`/api/v1/editor/projects/${id}/generate-script`, {
      method: 'POST', body: JSON.stringify(body),
    }),

  generateVoice: (id: string, body: {
    text: string;
    voiceId?: string;
    speed?: number;
    volume?: number;
    clipId?: string;
  }) =>
    apiFetch<GeneratedVoiceResult>(`/api/v1/editor/projects/${id}/generate-voice`, {
      method: 'POST', body: JSON.stringify(body),
    }),

  deleteClipVoice: (id: string, clipId: string) =>
    apiFetch<{ ok: boolean }>(`/api/v1/editor/projects/${id}/clips/${clipId}/voiceover`, { method: 'DELETE' }),

  deleteProjectVoice: (id: string) =>
    apiFetch<{ ok: boolean }>(`/api/v1/editor/projects/${id}/voiceover`, { method: 'DELETE' }),

  uploadSource: async (projectId: string, file: File) => {
    const form = new FormData();
    form.append('file', file);
    return apiFetch<EditSource>(`/api/v1/editor/projects/${projectId}/sources/upload`, { method: 'POST', body: form });
  },

  importSourcesFromWorkspaceVideo: (id: string, sourceVideoIds: string[]) =>
    apiFetch<{ sources: EditSource[] }>(`/api/v1/editor/projects/${id}/sources/from-workspace-video`, {
      method: 'POST',
      body: JSON.stringify({ sourceVideoIds }),
    }),

  analyze: (id: string, opts: { reroll?: boolean } = {}) =>
    apiFetch<{ status: string }>(`/api/v1/editor/projects/${id}/analyze`, {
      method: 'POST', body: JSON.stringify(opts),
    }),

  /** One UniquifyJob per rendered master; returns the created job ids. */
  sendToUniquify: (id: string, body: {
    variantCount: number; stealthLevel?: 'standard' | 'maximum'; clipIds?: string[];
  }) =>
    apiFetch<{ jobs: { clipId: string; uniquifyJobId: string; title: string }[]; totalVariants: number }>(
      `/api/v1/editor/projects/${id}/send-to-uniquify`, { method: 'POST', body: JSON.stringify(body) },
    ),

  updateClip: (id: string, clipId: string, body: {
    included?: boolean; title?: string; order?: number;
    segments?: { src_idx: number; start: number; end: number }[];
    subtitles?: { start: number; end: number; text: string }[];
  }) =>
    apiFetch<EditClip>(`/api/v1/editor/projects/${id}/clips/${clipId}`, {
      method: 'PATCH', body: JSON.stringify(body),
    }),

  createClip: (id: string, body: {
    title?: string;
    segments: { src_idx: number; start: number; end: number }[];
  }) =>
    apiFetch<EditClip>(`/api/v1/editor/projects/${id}/clips`, {
      method: 'POST', body: JSON.stringify(body),
    }),

  deleteClip: (id: string, clipId: string) =>
    apiFetch<void>(`/api/v1/editor/projects/${id}/clips/${clipId}`, {
      method: 'DELETE',
    }),

  splitClip: (id: string, clipId: string, splitAtSec: number) =>
    apiFetch<{ part1: EditClip; part2: EditClip }>(`/api/v1/editor/projects/${id}/clips/${clipId}/split`, {
      method: 'POST', body: JSON.stringify({ splitAtSec }),
    }),

  render: (id: string) =>
    apiFetch<{ status: string }>(`/api/v1/editor/projects/${id}/render`, { method: 'POST' }),

  outputs: (id: string) =>
    apiFetch<{ outputs: EditOutput[] }>(`/api/v1/editor/projects/${id}/outputs`),

  remove: (id: string) =>
    apiFetch<void>(`/api/v1/editor/projects/${id}`, { method: 'DELETE' }),
};

export interface AppNotification {
  id: string;
  tenantId: string;
  userId?: string | null;
  type: 'system' | 'job_failed' | 'billing' | 'credits_low' | 'plan_expiring';
  title: string;
  body: string;
  isRead: boolean;
  actionUrl?: string | null;
  createdAt: string;
  readAt?: string | null;
}

export interface NotificationListResponse {
  items: AppNotification[];
  total: number;
  unreadCount: number;
  page: number;
  limit: number;
  totalPages: number;
}

export const notificationsApi = {
  list: (params?: { unreadOnly?: boolean; page?: number; limit?: number }) => {
    const q = new URLSearchParams();
    if (params?.unreadOnly) q.set('unreadOnly', 'true');
    if (params?.page) q.set('page', String(params.page));
    if (params?.limit) q.set('limit', String(params.limit));
    const qs = q.toString();
    return apiFetch<NotificationListResponse>(`/api/v1/notifications${qs ? `?${qs}` : ''}`);
  },

  unreadCount: () => apiFetch<{ unreadCount: number }>('/api/v1/notifications/unread-count'),

  markRead: (id: string) =>
    apiFetch<AppNotification>(`/api/v1/notifications/${id}/read`, { method: 'PATCH' }),

  markAllRead: () =>
    apiFetch<{ success: boolean }>('/api/v1/notifications/read-all', { method: 'POST' }),
};


// ── Autopilot (новая фабрика: монтаж → уникализация → ферма телефонов) ─────────

export type AutopilotStatus = 'draft' | 'active' | 'paused' | 'error' | 'preparing';
export type AutopilotBatchStatus =
  | 'pending' | 'scripting' | 'analyzing' | 'rendering' | 'uniquifying' | 'ready' | 'failed';

export interface AutopilotInput {
  name: string;
  projectId: string;
  montageMode: 'single' | 'multi';
  sourcesPerMontage: number;
  sourceStrategy: 'fresh_first' | 'pool' | 'fresh_only';
  pace: 'calm' | 'normal' | 'fast';
  targetSeconds: number;
  aspect: '9:16' | '1:1' | '4:5' | '16:9';
  subtitleStyle: string;
  /** Styles rotated at random, one per montage (empty → subtitleStyle only). */
  subtitleStyles: string[];
  smartCrop: boolean;
  montageOptions?: MontageOptions;
  bgmKeys: string[];
  productInfo?: string | null;
  /** WB/Ozon article — always added to the post description ("Артикул: …" + #hashtag). */
  productArticle?: string | null;
  scriptStyles: string[];
  /** New voiceover text every N montages (1 = every montage gets its own text). */
  scriptEvery: number;
  ctaType: 'article' | 'direct' | 'auto';
  directWord?: string | null;
  voiceIds: string[];
  voiceSpeed: number;
  uniquifyMode: 'preserve_context';
  stealthLevel: 'standard' | 'maximum';
  variantsPerMontage?: number | null;
  accountGroupId?: string | null;
  socialAccountIds: string[];
  platforms: string[];
  publishTimes: string[];
  timezone: string;
  jitterMinutes: number;
  staggerMinutes: number;
  minHealth: number;
  captionTemplate?: string | null;
  hashtags: string[];
  bufferWindows: number;
  maxParallelBatches: number;
}

export interface Autopilot extends Omit<AutopilotInput, 'voiceSpeed' | 'montageOptions'> {
  id: string;
  tenantId: string;
  status: AutopilotStatus;
  voiceSpeed: number | string;
  montageOptions?: MontageOptions | null;
  nextWindowAt: string | null;
  lastWindowAt: string | null;
  lastTickAt: string | null;
  preparationReport?: {
    checkedAt: string | null;
    agentReachable: boolean | null;
    accounts: Array<{ id: string; accountName: string; platform: string; deviceId: string | null; blockers: string[] }>;
  } | null;
  consecutiveFailures: number;
  lastError: string | null;
  montagesProduced: number;
  variantsProduced: number;
  postsScheduled: number;
  createdAt: string;
  updatedAt: string;
  project?: { id?: string; name: string };
  inFlight?: number;
  readyVariants?: number;
}

export interface AutopilotAccount {
  id: string;
  platform: string;
  accountName: string;
  deviceId: string | null;
  group: string | null;
  ok: boolean;
  blockers: string[];
  proxyUrl?: string | null;
  proxyHost?: string | null;
}

export interface AutopilotBatch {
  id: string;
  status: AutopilotBatchStatus;
  sourceVideoIds: string[];
  script: string | null;
  scriptStyle: string | null;
  caption: string | null;
  voiceId: string | null;
  voiceDuration: string | number | null;
  variantCount: number;
  editProjectId: string | null;
  uniquifyJobId: string | null;
  error: string | null;
  stageStartedAt: string;
  createdAt: string;
  completedAt: string | null;
  uniquify: { id: string; variantCount: number; completedCount: number; failedCount: number } | null;
  thumbnailUrl: string | null;
}

export interface AutopilotRun {
  id: string;
  kind: 'produce' | 'advance' | 'distribute' | 'error' | 'info';
  message: string | null;
  summary: Record<string, unknown>;
  error: string | null;
  createdAt: string;
}

export interface AutopilotPost {
  id: string;
  status: string;
  scheduledAt: string | null;
  publishedAt: string | null;
  error: string | null;
  createdAt: string;
  socialAccount: { accountName: string; platform: string; deviceId: string | null };
  publishJob: { status: string; externalPostId: string | null; error: string | null; needsReview: boolean } | null;
  canRetry: boolean;
  verifyingAutomatically?: boolean;
  uniqueVariant: { id: string; variantIndex: number; thumbnailKey: string | null; uniquifyJobId: string };
  thumbnailUrl: string | null;
}

export interface AutopilotDetail {
  autopilot: Autopilot & { project: { id: string; name: string } };
  batches: AutopilotBatch[];
  runs: AutopilotRun[];
  accounts: AutopilotAccount[];
  sources: { total: number; fresh: number };
  readyVariants: number;
  posts: AutopilotPost[];
  aiKeys: { openrouter: boolean; fishAudio: boolean };
  farmProxy?: {
    configured: boolean | null;
    mode?: 'shared_sequential' | 'private_parallel';
    trafficSaver?: string;
    activeDeviceId?: string | null;
  };
  liveProgress?: AutopilotLiveProgress;
}

export interface AutopilotLiveProgress {
  totalPosts: number;
  scheduledCount: number;
  publishingCount: number;
  publishedCount: number;
  failedCount: number;
  verificationPendingCount?: number;
  cycleTotal?: number;
  isPublishing: boolean;
  activeItem: {
    id: string;
    accountName: string;
    platform: string;
    deviceId: string | null;
  } | null;
  activeBatch: {
    id: string;
    status: string;
  } | null;
  activeDeviceId: string | null;
  currentAction?: string | null;
  liveAction?: {
    deviceId?: string;
    accountName?: string;
    platform?: string;
    step?: string;
    detail?: string;
    percent?: number;
    stage?: string;
    updatedAt?: number;
  } | null;
}

export interface AutopilotMeta {
  projects: { id: string; name: string; description: string | null; sourceCount: number }[];
  groups: { id: string; name: string }[];
  voices: FishAudioVoice[];
  /** Tenant voice library: hand-typed Fish Audio ids. */
  customVoices: TenantVoice[];
  aiKeys: { openrouter: boolean; fishAudio: boolean };
}

export interface TenantVoice {
  voiceId: string;
  name: string;
  gender: 'male' | 'female' | 'unknown';
}

export interface AutopilotPreview {
  accounts: AutopilotAccount[];
  eligible: number;
  sources: { total: number; fresh: number };
  postsPerDay: number;
  windowError: string | null;
  warnings: string[];
}

export const autopilotApi = {
  meta: () => apiFetch<AutopilotMeta>('/api/v1/autopilots/meta'),
  preview: (body: Partial<AutopilotInput>) =>
    apiFetch<AutopilotPreview>('/api/v1/autopilots/preview', { method: 'POST', body: JSON.stringify(body) }),
  list: () => apiFetch<{ autopilots: Autopilot[] }>('/api/v1/autopilots').then((r) => r.autopilots),
  get: (id: string) => apiFetch<AutopilotDetail>(`/api/v1/autopilots/${id}`),
  create: (body: AutopilotInput) =>
    apiFetch<{ autopilot: Autopilot; warnings: string[] }>('/api/v1/autopilots', { method: 'POST', body: JSON.stringify(body) }),
  update: (id: string, body: Partial<AutopilotInput>) =>
    apiFetch<{ autopilot: Autopilot; warnings: string[] }>(`/api/v1/autopilots/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  activate: (id: string) =>
    apiFetch<{ autopilot: Autopilot; warnings: string[] }>(`/api/v1/autopilots/${id}/activate`, { method: 'POST' }),
  prepare: (id: string) =>
    apiFetch<{ ok: boolean; message: string }>(`/api/v1/autopilots/${id}/prepare`, { method: 'POST' }),
  pause: (id: string) => apiFetch<{ autopilot: Autopilot }>(`/api/v1/autopilots/${id}/pause`, { method: 'POST' }),
  produceNow: (id: string) =>
    apiFetch<{ ok: boolean; message: string }>(`/api/v1/autopilots/${id}/produce-now`, { method: 'POST' }),
  publishNow: (id: string) =>
    apiFetch<{ ok: boolean; message: string }>(`/api/v1/autopilots/${id}/publish-now`, { method: 'POST' }),
  retryFailed: (id: string) =>
    apiFetch<{ ok: boolean; retriedCount: number; message: string }>(`/api/v1/autopilots/${id}/retry-failed`, { method: 'POST' }),
  retryPost: (autopilotId: string, distributeItemId: string) =>
    apiFetch<{ ok: boolean; message: string }>(`/api/v1/autopilots/${autopilotId}/posts/${distributeItemId}/retry`, { method: 'POST' }),
  remove: (id: string) => apiFetch<void>(`/api/v1/autopilots/${id}`, { method: 'DELETE' }),
  /** Add / rename a voice in the tenant library (id is checked against Fish Audio). */
  saveVoice: (body: { voiceId: string; name?: string; gender?: TenantVoice['gender'] }) =>
    apiFetch<{ voice: TenantVoice; warning?: string }>('/api/v1/autopilots/voices', { method: 'POST', body: JSON.stringify(body) }),
  deleteVoice: (voiceId: string) =>
    apiFetch<void>(`/api/v1/autopilots/voices/${encodeURIComponent(voiceId)}`, { method: 'DELETE' }),
};
