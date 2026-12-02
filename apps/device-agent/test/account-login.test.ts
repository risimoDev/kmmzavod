import assert from 'node:assert/strict';
import { after, before, mock, test } from 'node:test';
import pino from 'pino';
import { authenticatorCode } from '../src/totp';
import type { AdbClient } from '../src/adb-client';
import type { PackageResolver } from '../src/package-resolver';
import type { UiEl, UiScreen } from '../src/ui-automation';

const element = (text: string, cls = 'android.widget.Button'): UiEl => ({
  text, cls, desc: '', pkg: 'test.app', resId: '', parent: null, enabled: true, focused: false,
  clickable: cls === 'android.widget.Button', bounds: [10, 20, 190, 60],
});
const screen = (...els: UiEl[]): UiScreen => ({ pkg: 'test.app', els, xml: '' });

/**
 * tsx module namespaces expose getters with `configurable: false`, so `t.mock.method` cannot
 * patch them. `mock.module` (installed once, before the first import) swaps the whole module;
 * every test then only reassigns the implementation through these indirections.
 */
type PollResult = { ok: boolean; code?: string; error?: string };
let pollImpl: (...args: any[]) => Promise<PollResult> = async () => ({ ok: false, error: 'poll not expected' });
let pollCalls = 0;
let advisorImpl: (...args: any[]) => Promise<string> = async () => '{}';
let advisorCalls = 0;
const poll = { mock: { callCount: () => pollCalls } };
const advised = { mock: { callCount: () => advisorCalls } };
let api: typeof import('../src/account-login.ts');
let suggest: typeof import('../src/ai-account-login.ts').suggestLoginAction;

before(async () => {
  mock.module('../src/imap-client.ts', {
    namedExports: {
      ...require('../src/imap-client.ts'),
      pollVerificationCode: (...args: any[]) => { pollCalls++; return pollImpl(...args); },
    },
  });
  mock.module('../src/ai-autopilot.ts', {
    namedExports: {
      ...require('../src/ai-autopilot.ts'),
      queryClaudeHubVision: (...args: any[]) => { advisorCalls++; return advisorImpl(...args); },
    },
  });
  api = await import('../src/account-login.ts');
  suggest = (await import('../src/ai-account-login.ts')).suggestLoginAction;
});

after(() => mock.restoreAll());

test('TOTP matches RFC 6238 vectors with six digits', () => {
  const seed = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  assert.equal(authenticatorCode(seed, 59_000), '287082');
  assert.equal(authenticatorCode(seed.toLowerCase(), 1_111_111_109_000), '081804');
  assert.throws(() => authenticatorCode('123456', 59_000), /Неверный ключ/);
});

test('only a confirmed login screen triggers recovery', async () => {
  const { confirmedLoggedOut } = api;
  const login = element('Log in');
  const signup = element('Sign up');
  assert.equal(confirmedLoggedOut(screen(login, signup)), true);
  assert.equal(confirmedLoggedOut(screen(login, element('Password', 'android.widget.EditText'))), true);
  assert.equal(confirmedLoggedOut(screen(login)), false);
  assert.equal(confirmedLoggedOut(screen(login, signup, element('No internet connection'))), false);
  assert.equal(confirmedLoggedOut(screen(login, signup, element('Account suspended'))), false);
});

test('the login advisor cannot select actions outside the locally allowed list', async (t) => {
  advisorImpl = async () => '{"action":"tap_coord","x":100,"y":200}';
  const action = await suggest({ platform: 'tiktok', phase: 'login', actions: ['identifier'], apiKey: 'test-key' },
    pino({ level: 'silent' }));
  assert.equal(action, undefined);
});

test('TikTok settings only targets Reset settings', async () => {
  const { findTikTokResetSettings } = api;
  const settings = element('Settings', 'android.widget.TextView');
  const reset = element('Reset settings');
  const hardwareBan = element('Removing a hardware ban');
  assert.equal(findTikTokResetSettings(screen(settings, hardwareBan, reset)), reset);
  assert.equal(findTikTokResetSettings(screen(settings, hardwareBan)), undefined);
  assert.equal(findTikTokResetSettings(screen(reset)), undefined);
});

test('Outlook only uses explicitly supplied Microsoft mailbox OAuth credentials', async () => {
  const { mailboxConfig } = api;
  const req = { platform: 'tiktok' as const, deviceId: 'board', username: 'demo', email: 'owner@outlook.com', emailPassword: 'password' };
  assert.equal(mailboxConfig(req), undefined);
  assert.deepEqual(mailboxConfig({ ...req, emailOAuthRefreshToken: 'demo', emailOAuthClientId: 'demo-id' }), {
    email: 'owner@outlook.com', host: 'outlook.office365.com', port: 993, oauthRefreshToken: 'demo', oauthClientId: 'demo-id',
  });
  assert.equal(mailboxConfig({ ...req, email: 'owner@mail.ru' })?.password, 'password');
});

test('TikTok checks a visible or partially masked destination before polling the mailbox', async () => {
  const { tiktokChallengeMatchesMailbox } = api;
  const primary = 'owner@outlook.com';
  assert.equal(tiktokChallengeMatchesMailbox('Code sent to OWNER@outlook.com', primary), true);
  assert.equal(tiktokChallengeMatchesMailbox('Check your email\now***r@outlook.com', primary), true);
  assert.equal(tiktokChallengeMatchesMailbox('Code sent to someone@outlook.com', primary), false);
  assert.equal(tiktokChallengeMatchesMailbox('Code sent to ow•••r@elsewhere.example', primary), false);
  assert.equal(tiktokChallengeMatchesMailbox('Check your email', primary), true);
  assert.equal(tiktokChallengeMatchesMailbox('Check your email\nContact support at help@example.com', primary), true);
});

for (const scenario of [
  'instagram', 'instagram-claudehub-2fa', 'instagram-pending', 'instagram-other-handle', 'instagram-invalid-key',
  'instagram-captcha', 'tiktok', 'tiktok-other-mailbox', 'tiktok-claudehub',
] as const) {
  test(`${scenario} uses only the configured verification method`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: scenario === 'instagram-claudehub-2fa' ? 45_000 : 40_000 });
    const isTikTok = scenario.startsWith('tiktok');
    const platform = isTikTok ? 'tiktok' : 'instagram';
    const otherMailbox = scenario === 'tiktok-other-mailbox';
    const advisorForLogin = scenario === 'tiktok-claudehub';
    const advisorForVerification = scenario === 'instagram-claudehub-2fa';
    const pending = scenario === 'instagram-pending' || scenario === 'instagram-other-handle';
    const pkg = isTikTok ? 'com.zhiliaoapp.musically' : 'com.instagram.android';
    const seed = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
    pollCalls = 0;
    pollImpl = async (cfg: import('../src/imap-client').ImapConfig, opts?: { receivedAfter?: Date }) => {
      console.log('POLL CALLED');
      assert.equal(cfg.email, 'owner@outlook.com');
      assert.equal(cfg.host, 'outlook.office365.com');
      assert.equal(cfg.oauthRefreshToken, 'test-mailbox-token');
      assert.ok((opts?.receivedAfter?.getTime() ?? 0) >= 40_000);
      return { ok: true, code: '654321' };
    };
    advisorCalls = 0;
    advisorImpl = async (request: any) => {
      const action = advisorForVerification ? 'verification_options' : 'identifier';
      assert.deepEqual(JSON.parse(request.userPrompt), { app: platform, phase: advisorForVerification ? 'verification' : 'login', actions: [action] });
      assert.equal(request.base64Image, undefined);
      return JSON.stringify({ action });
    };

    const node = (text: string, position: number, cls = 'Button', enabled = true, masked = false) =>
      `<node package="${pkg}" text="${text}" class="android.widget.${cls}" clickable="${enabled && cls !== 'TextView'}" enabled="${enabled}" password="${masked}" bounds="[0,${position}][100,${position + 20}]" />`;
    const xml = (children: string) =>
      `<?xml version="1.0"?><hierarchy><node package="${pkg}" bounds="[0,0][1080,2400]">${children}</node></hierarchy>`;
    const challenge = isTikTok
      ? `Code was sent to ${otherMailbox ? 'ow***r@elsewhere.example' : 'ow***r@outlook.com'}`
      : advisorForVerification ? 'Введите 6‑значный код' : 'Check your authentication app';
    let state = 0;
    const typed: string[] = [];
    const screens = [
      ...(isTikTok ? [() => xml(
        node('Log in', 40, 'TextView') + node(advisorForLogin ? 'Account' : 'Email or username', 90, 'EditText') +
        node('Continue', 290, 'Button', typed.includes('owner')),
      )] : []),
      () => xml(node('Log in', 40, 'TextView') + (isTikTok ? '' : node('Username', 90, 'EditText')) +
        node('Password', 130, 'EditText') + node('Log in', 170)),
      ...(advisorForVerification ? [
        () => xml(node('Введите код из СМС', 40, 'TextView') + node('Код', 130, 'EditText') + node('Ещё варианты', 250)),
        () => xml(node('Выберите способ подтверждения', 40, 'TextView') + node('Приложение-аутентификатор (рекомендуется)', 250)),
        () => xml(node('Выберите способ подтверждения', 40, 'TextView') + node('Приложение-аутентификатор (рекомендуется)', 250) + node('Далее', 290)),
      ] : []),
      () => xml(node(challenge, 90, 'TextView') + node(isTikTok ? 'Security code' : '', 130, 'EditText', true, pending) +
        (pending ? node(scenario === 'instagram-other-handle' ? '@someone_else' : '@owner', 250, 'TextView') : '') +
        (scenario === 'instagram-captcha' ? node('CAPTCHA', 260, 'TextView') : '') + node(isTikTok ? 'Confirm' : 'Verify', 210)),
      () => xml(node(isTikTok ? '@owner' : 'owner', 90, 'TextView') + node('Edit profile', 150)),
    ];
    const expectedTap = [...(isTikTok ? [300] : []), 180, ...(advisorForVerification ? [260, 260, 300] : []), 220];
    if (pending) state = 1;
    const adb = {
      wakeUp: async () => {},
      shell: async () => '',
      openApp: async () => {},
      getScreenSize: async () => ({ width: 1080, height: 2400 }),
      fastShell: async (_id: string, command: string) => command.includes('uiautomator dump') ? screens[state]() : '',
      tap: async (_id: string, _x: number, y: number) => {
        if (y === expectedTap[state]) state++;
      },
      inputText: async (_id: string, text: string, sensitive: boolean) => {
        assert.equal(sensitive, true);
        typed.push(text);
      },
    } as unknown as AdbClient;
    const resolver = { resolve: async () => ({ installed: true, packageName: pkg }) } as unknown as PackageResolver;
    const secondFactor = isTikTok
      ? { email: 'owner@outlook.com', emailOAuthRefreshToken: 'test-mailbox-token', emailOAuthClientId: 'test-client-id' }
      : { twoFactorSeed: scenario === 'instagram-invalid-key' ? '123456' : seed };
    const runLogin = api.runDeviceAccountLogin;
    const login = runLogin({
      deviceId: 'board', platform, username: 'owner', password: 'test-password', ...secondFactor,
      claudehubApiKey: advisorForLogin || advisorForVerification ? 'test-key' : undefined,
    }, adb, resolver, pino({ level: 'silent' }));
    let finished = false;
    void login.then(() => { finished = true; }, (err) => { finished = true; console.log('login rejected:', err); });
    for (let i = 0; i < 400 && !finished; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      t.mock.timers.runAll();
    }
    assert.equal(finished, true);
    const outcome = await login;
    const stopped = otherMailbox || scenario === 'instagram-other-handle' || scenario === 'instagram-invalid-key' || scenario === 'instagram-captcha';
    assert.equal(outcome.ok, !stopped, outcome.detail);
    assert.equal(advised.mock.callCount(), advisorForLogin || advisorForVerification ? 1 : 0);
    assert.equal(poll.mock.callCount(), isTikTok && !otherMailbox ? 1 : 0);
    if (otherMailbox) assert.match(outcome.detail, /другую почту/);
    if (scenario === 'instagram-invalid-key') assert.match(outcome.detail, /корректный ключ Base32/);
    const expectedInput = pending ? [] : ['owner', 'test-password'];
    if (!stopped) expectedInput.push(isTikTok ? '654321' : authenticatorCode(seed, advisorForVerification ? 60_000 : 59_000));
    assert.deepEqual(typed, expectedInput);
  });
}
