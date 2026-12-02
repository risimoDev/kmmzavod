/**
 * Cookie payload normalization shared by the private publisher and the phone farm.
 *
 * Bought accounts are exported by providers in three shapes: a browser-extension
 * JSON array, a `Cookie:` header line, or a bare `a=b; c=d` string. All of them end
 * up as `{ name: value }` pairs so both the private publisher and the Android
 * cookie-jar writer consume one format.
 */

export type CookieObj = { name: string; value: string; domain?: string; path?: string };

/** Pull the sessionid value out of a raw Cookie header string, if present. */
export function sessionidFromCookie(cookie?: string): string | undefined {
  if (!cookie) return undefined;
  const m = cookie.match(/sessionid=([^;|\s]+)/i);
  if (!m) return undefined;
  try { return decodeURIComponent(m[1]); } catch { return m[1]; }
}

/**
 * Normalize any exported cookie payload into a flat `{ name: value }` map for the
 * phone-farm cookie jar. A `sessionid` is derived from `sid_guard` when absent
 * (TikTok exports frequently omit the raw sessionid).
 */
export function parseCookiePairs(raw?: string): Record<string, string> | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().replace(/^cookie:\s*/i, '');
  if (!trimmed) return undefined;

  const out: Record<string, string> = {};
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    let parsed: unknown;
    try { parsed = JSON.parse(trimmed); } catch { return undefined; }
    const rows = Array.isArray(parsed)
      ? parsed
      : (parsed && typeof parsed === 'object' && Array.isArray((parsed as { cookies?: unknown }).cookies))
        ? (parsed as { cookies: unknown[] }).cookies
        : Object.entries(parsed as Record<string, unknown>).map(([name, value]) => ({ name, value }));
    for (const row of rows) {
      const name = (row as { name?: unknown })?.name;
      const value = (row as { value?: unknown })?.value;
      if (typeof name === 'string' && typeof value === 'string' && name && value) out[name] = value;
    }
  } else {
    for (const part of trimmed.split(';')) {
      const eq = part.indexOf('=');
      if (eq < 1) continue;
      const name = part.slice(0, eq).trim();
      const value = part.slice(eq + 1).trim().replace(/^"|"$/g, '');
      if (name && value) out[name] = value;
    }
  }

  if (!out.sessionid) {
    const guard = out.sid_guard ?? out.sessionid_ss;
    if (guard) {
      try { out.sessionid = decodeURIComponent(guard).split('|')[0] || ''; } catch { out.sessionid = guard.split('|')[0]; }
    }
    if (out.sessionid === '') delete out.sessionid;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * Parse a TikTok cookie payload (JSON array OR `Cookie:` header) into a normalized
 * cookie list + the sessionid, injecting a derived `sessionid` when only `sid_guard`
 * is present (tiktok-uploader authenticates by that cookie).
 */
export function parseTikTokCookies(raw?: string): { cookies?: CookieObj[]; sessionid?: string } {
  if (!raw) return {};
  const trimmed = raw.trim();

  if (trimmed.startsWith('[')) {
    let arr: unknown;
    try { arr = JSON.parse(trimmed); } catch { return {}; }
    if (!Array.isArray(arr)) return {};
    const cookies: CookieObj[] = arr
      .filter((c): c is CookieObj =>
        !!c && typeof (c as CookieObj).name === 'string' && typeof (c as CookieObj).value === 'string')
      .map((c) => ({ name: c.name, value: c.value, domain: c.domain ?? '.tiktok.com', path: c.path ?? '/' }));

    let sessionid = cookies.find((c) => c.name === 'sessionid')?.value;
    if (!sessionid) {
      const guard = cookies.find((c) => c.name === 'sid_guard')?.value;
      if (guard) sessionid = decodeURIComponent(guard).split('|')[0] || undefined;
    }
    if (sessionid && !cookies.some((c) => c.name === 'sessionid')) {
      cookies.push({ name: 'sessionid', value: sessionid, domain: '.tiktok.com', path: '/' });
    }
    return { cookies: cookies.length ? cookies : undefined, sessionid };
  }

  // Header-style string: `sessionid=...; csrftoken=...`
  return { sessionid: sessionidFromCookie(trimmed) };
}
