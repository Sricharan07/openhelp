import { parseArgs } from 'node:util';
import { openLedger } from './ledger.mjs';

process.umask(0o077);
const usage = `Usage:
  npm run invite -- [--chats <n>] [--audio-minutes <n>]
  npm run limits -- <numeric-id> [--chats <n|default>] [--audio-minutes <n|default>]
  npm run revoke -- <numeric-id>`;

const text = { type: 'string' };
const { positionals: [command, value, ...extra], values: quotas } = parseArgs({
  allowPositionals: true, options: { chats: text, 'audio-minutes': text },
});
const limits = { chats: quotas.chats, audioMinutes: quotas['audio-minutes'] };
for (const name of Object.keys(limits)) if (limits[name] === 'default') limits[name] = null;
const changes = Object.keys(quotas).length;
const id = /^[1-9]\d*$/.test(value) ? Number(value) : undefined;

const ledger = openLedger();
try {
  if (command === 'invite' && value === undefined) {
    const { id, key } = ledger.issue(limits);
    console.log('Invite ID:', id);
    console.log(key);
  } else if (command === 'limits' && id && changes && !extra.length) {
    if (!ledger.setLimits(id, limits)) throw Error('Unknown invite');
    const { ai, transcription } = ledger.usage(id).quota;
    const minutes = transcription.remaining === null ? null : Math.floor(transcription.remaining / 60);
    console.log('Updated invite ' + id + ': ' + (ai.remaining ?? 'unlimited') + ' chats and ' +
      (minutes ?? 'unlimited') + ' audio minutes left this month');
  } else if (command === 'revoke' && id && !changes && !extra.length) {
    if (!ledger.revoke(id)) throw Error('Unknown invite');
    console.log('Revoked invite', id);
  } else {
    throw Error(usage);
  }
} finally {
  ledger.close();
}
