import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseTikTokPhoneExport } from '../src/lib/farm-account-import';

const clientId = '12345678-0000-4000-8000-000000000001';
const prefix = ['@example.owner', 'password:with-colon', 'owner@outlook.com', 'mail-secret', 'test-token!*', clientId].join('|');
const expected = {
  accountName: 'example.owner', username: 'example.owner', password: 'password:with-colon',
  email: 'owner@outlook.com', emailOAuthRefreshToken: 'test-token!*', emailOAuthClientId: clientId,
};

test('accepts TikTok exports with cookies alone or with an additional email before the cookies', () => {
  assert.deepEqual(parseTikTokPhoneExport(`${prefix}|sessionid=demo`, true), expected);
  assert.deepEqual(parseTikTokPhoneExport(`"${prefix}|other@example.com|cookie=value|opaque-part"`, true), expected);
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
    email: expected.email, emailPassword: 'mail-secret',
  });
});
