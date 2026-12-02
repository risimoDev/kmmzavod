import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseInstagramPhoneExport, parsePhoneAccountExport, parseTikTokPhoneExport } from '../src/lib/farm-account-import';

const clientId = '12345678-0000-4000-8000-000000000001';
const prefix = ['@example.owner', 'password:with-colon', 'owner@outlook.com', 'mail-secret', 'test-token!*', clientId].join('|');
const expected = {
  accountName: 'example.owner', username: 'example.owner', password: 'password:with-colon',
  email: 'owner@outlook.com', emailOAuthRefreshToken: 'test-token!*', emailOAuthClientId: clientId,
};

test('Instagram imports a permanent Base32 key from both export formats', () => {
  const seed = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  const spacedSeed = 'gezd gnbv gy3t qojq gezd gnbv gy3t qojq';
  const credentials = { accountName: 'example.owner', username: 'example.owner', password: 'demo:pass', twoFactorSeed: seed };
  // The trailing cookie column is carried through for the board's cookie jar.
  assert.deepEqual(parsePhoneAccountExport(`"@example.owner:demo:pass:${spacedSeed}|device-data|cookie"`), { ...credentials, cookie: 'cookie' });
  assert.deepEqual(parseInstagramPhoneExport(`"@example.owner;demo:pass;${spacedSeed};sessionid=unused"`), { ...credentials, cookie: 'sessionid=unused' });
  assert.equal(parsePhoneAccountExport('example.owner:demo:123456|device-data|cookie'), null);
  assert.equal(parseInstagramPhoneExport('example.owner;demo;AAAAAAAAAAAAAAAAAB;cookie'), null);
});

test('accepts TikTok exports with cookies alone or with an additional email before the cookies', () => {
  assert.deepEqual(parseTikTokPhoneExport(`${prefix}|sessionid=demo`, true), { ...expected, cookie: 'sessionid=demo' });
  assert.deepEqual(parseTikTokPhoneExport(`"${prefix}|other@example.com|cookie=value|opaque-part"`, true), { ...expected, cookie: 'cookie=value|opaque-part' });
});

test('a mailbox token requires a matching export shape and a client ID', () => {
  assert.equal(parseTikTokPhoneExport(`${prefix}|other@example.com`, true), null);
  assert.equal(parseTikTokPhoneExport(`${prefix.replace(clientId, 'invalid')}|cookie=value`, true), null);
  assert.equal(parseTikTokPhoneExport(`${prefix.replace('test-token!*', '')}|cookie=value`, true), null);
});

test('manual or password import only returns fields for that mode', () => {
  const account = parseTikTokPhoneExport(`${prefix}|other@example.com|cookie=value`, false);
  assert.deepEqual(account, {
    accountName: expected.accountName, username: expected.username, password: expected.password,
    email: expected.email, emailPassword: 'mail-secret', cookie: 'cookie=value',
  });
});
