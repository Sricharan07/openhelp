import { openLedger } from './ledger.mjs';

process.umask(0o077);
const [, , command, value] = process.argv;
const ledger = openLedger();
try {
  if (command === 'invite') {
    const { id, key } = ledger.issue();
    console.log('Invite ID:', id);
    console.log(key);
  } else if (command === 'revoke' && /^[1-9]\d*$/.test(value)) {
    if (!ledger.revoke(Number(value))) throw Error('Unknown invite');
    console.log('Revoked invite', value);
  } else {
    throw Error('Use npm run invite or npm run revoke -- <numeric-id>');
  }
} finally {
  ledger.close();
}
