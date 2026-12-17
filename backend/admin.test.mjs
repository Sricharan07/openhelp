import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openLedger } from './ledger.mjs';
import { adminCommand } from './pilot-admin.mjs';

test('an operator can set, change and clear the quotas of one invite', t => {
  const dir = mkdtempSync(join(tmpdir(), 'openhelp admin '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const OPENHELP_DB = join(dir, 'openhelp.db');
  const script = fileURLToPath(new URL('admin.mjs', import.meta.url));
  const options = { env: { ...process.env, OPENHELP_DB }, encoding: 'utf8' };
  const admin = (...args) => execFileSync(process.execPath, [script, ...args], options);
  const limits = id => {
    const ledger = openLedger(OPENHELP_DB, {});
    try {
      const { ai, transcription } = ledger.usage(id).quota;
      return [ai.limit, transcription.limit && transcription.limit / 60];
    } finally { ledger.close(); }
  };

  assert.match(admin('invite'), /Invite ID: 1\nopenhelp_sk_/);
  assert.deepEqual(limits(1), [null, null], 'no quota unless one is set');
  admin('invite', '--chats', '600', '--audio-minutes', '500');
  assert.deepEqual(limits(2), [600, 500]);
  assert.match(admin('limits', '1', '--chats', '900'), /invite 1: 900 chats and unlimited audio minutes/);
  assert.deepEqual(limits(1), [900, null]);
  admin('limits', '1', '--chats', 'default', '--audio-minutes', '240');
  assert.deepEqual(limits(1), [null, 240]);

  for (const args of [['limits', '1'], ['limits', '9', '--chats', '5'], ['limits', '1', '--chats', '0'],
    ['limits', '1', '--chats', 'lots'], ['limits', '1', '--chat', '5'], ['limits', 'x', '--chats', '5'],
    ['revoke', '1', '--chats', '5'], ['revoke', '1', '2'], ['unknown']]) {
    assert.notEqual(spawnSync(process.execPath, [script, ...args], options).status, 0, args.join(' '));
  }
  assert.deepEqual(limits(1), [null, 240], 'a rejected command changes nothing');
});

test('the remote helper passes only recognised, shell-safe commands to the server', () => {
  const remote = 'sudo -n -u openhelp env OPENHELP_DB=/var/lib/openhelp/openhelp.db /usr/bin/node-24 /opt/openhelp/admin.mjs ';
  assert.equal(adminCommand(['status']), 'systemctl is-active openhelp openhelp-proxy');
  assert.equal(adminCommand(['invite']), remote + 'invite');
  assert.equal(adminCommand(['invite', '--chats', '600']), remote + 'invite --chats 600');
  assert.equal(adminCommand(['revoke', '3']), remote + 'revoke 3');
  assert.equal(adminCommand(['limits', '3', '--audio-minutes', '500', '--chats', 'default']),
    remote + 'limits 3 --audio-minutes 500 --chats default');
  for (const args of [[], ['status', '1'], ['status', '--chats', '1'], ['revoke'], ['revoke', '0'], ['revoke', '1', '--chats', '5'],
    ['limits', '3'], ['limits', '--chats', '5'], ['limits', '3', '--chats'], ['limits', '3', '--chats', '5;reboot'],
    ['limits', '3; reboot', '--chats', '5'], ['invite', '1'], ['invite', '--chats', '$(id)'], ['invite', '--other', '5']]) {
    assert.equal(adminCommand(args), null, args.join(' '));
  }
});
