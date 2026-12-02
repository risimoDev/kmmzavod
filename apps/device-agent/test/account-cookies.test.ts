import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { patchCookieDb, patchPrefsXml } from '../src/account-cookies';

/** Схема близка к реальной таблице cookies Chromium: много NOT NULL с DEFAULT. */
const SCHEMA = `CREATE TABLE cookies(
  creation_utc INTEGER NOT NULL,
  host_key TEXT NOT NULL,
  top_frame_site_key TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  value TEXT NOT NULL DEFAULT '',
  encrypted_value BLOB NOT NULL DEFAULT X'',
  path TEXT NOT NULL DEFAULT '/',
  expires_utc INTEGER NOT NULL,
  is_secure INTEGER NOT NULL DEFAULT 0,
  is_httponly INTEGER NOT NULL DEFAULT 0,
  last_access_utc INTEGER NOT NULL,
  has_expires INTEGER NOT NULL DEFAULT 0,
  is_persistent INTEGER NOT NULL DEFAULT 1,
  priority INTEGER NOT NULL DEFAULT 1,
  samesite INTEGER NOT NULL DEFAULT -1,
  source_scheme INTEGER NOT NULL DEFAULT 0,
  source_port INTEGER NOT NULL DEFAULT -1,
  is_same_party INTEGER NOT NULL DEFAULT 0,
  has_cross_site_ancestor INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(host_key, top_frame_site_key, name, path, source_scheme, source_port),
  UNIQUE(host_key, top_frame_site_key, name, path, source_scheme, source_port)
)`;

function withDb(fn: (file: string) => void) {
  const file = path.join(os.tmpdir(), `kmm-cookie-test-${process.pid}-${Date.now()}.db`);
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  db.close();
  try {
    fn(file);
  } finally {
    fs.rmSync(file, { force: true });
  }
}

test('cookie patch fills unknown NOT NULL columns and keeps plaintext', () => {
  withDb((file) => {
    const applied = patchCookieDb(file, '.instagram.com', { sessionid: '65003380078%3Aabc', csrftoken: 'c1' });
    assert.equal(applied, 2);

    const db = new DatabaseSync(file);
    const rows = db.prepare('SELECT host_key, name, value, path, is_secure, is_persistent, source_port, has_expires FROM cookies ORDER BY name').all() as any[];
    db.close();

    assert.deepEqual(rows.map((r) => r.name), ['csrftoken', 'sessionid']);
    const session = rows[1];
    assert.equal(session.value, '65003380078%3Aabc');
    assert.equal(session.host_key, '.instagram.com');
    assert.equal(session.path, '/');
    assert.equal(session.is_secure, 1);
    assert.equal(session.is_persistent, 1);
    assert.equal(session.has_expires, 1);
    assert.equal(session.source_port, 443);
  });
});

test('re-applying replaces instead of duplicating and drops invalid rows', () => {
  withDb((file) => {
    patchCookieDb(file, '.tiktok.com', { sessionid: 'old' });
    const applied = patchCookieDb(file, '.tiktok.com', {
      sessionid: 'new',
      'sid_guard': 'x',
      'bad name': 'skipped',
      empty: '',
    });
    assert.equal(applied, 2);

    const db = new DatabaseSync(file);
    const rows = db.prepare('SELECT name, value FROM cookies ORDER BY name').all() as any[];
    db.close();
    assert.deepEqual(
      rows.map((r) => `${r.name}=${r.value}`),
      ['sessionid=new', 'sid_guard=x'],
    );
  });
});

test('shared_prefs: only existing keys are replaced and values are XML-escaped', () => {
  const xml = `<?xml version='1.0' encoding='utf-8' standalone='yes' ?>
<map>
    <string name="sessionid">65003380078%3AOLD</string>
    <string name="ds_user_id">1</string>
    <string name="unrelated">keep me</string>
    <string name="csrftoken"></string>
</map>`;

  const patched = patchPrefsXml(xml, { sessionid: '65003380078%3Anew&x', ds_user_id: '42', csrftoken: 'c1', missing: 'nope' });

  assert.equal(patched.changed, 3);
  assert.match(patched.xml, /<string name="sessionid">65003380078%3Anew&amp;x<\/string>/);
  assert.match(patched.xml, /<string name="ds_user_id">42<\/string>/);
  assert.match(patched.xml, /<string name="csrftoken">c1<\/string>/);
  assert.match(patched.xml, /<string name="unrelated">keep me<\/string>/);
  assert.doesNotMatch(patched.xml, /missing/);
});
