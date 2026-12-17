// Local operator tool. No AWS SDK or server dependency install required.
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const id = /^[1-9]\d{0,14}$/;
const quota = /^(?:--chats|--audio-minutes) (?:[1-9]\d{0,6}|default)$/;

// The command to run on the server, or null for anything not listed here.
export function adminCommand([action, ...args]) {
  if (action === 'status') return args.length ? null : 'systemctl is-active openhelp openhelp-proxy';
  const target = ['revoke', 'limits'].includes(action) ? args.shift() : undefined;
  const quotas = [];
  while (args.length) quotas.push(args.splice(0, 2).join(' '));
  const valid = quotas.every(text => quota.test(text)) && {
    invite: true,
    revoke: id.test(target) && !quotas.length,
    limits: id.test(target) && quotas.length > 0,
  }[action];
  if (!valid) return null;
  return ['sudo -n -u openhelp env OPENHELP_DB=/var/lib/openhelp/openhelp.db',
    '/usr/bin/node-24 /opt/openhelp/admin.mjs', action, target, ...quotas].filter(Boolean).join(' ');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const command = adminCommand(process.argv.slice(2));
  if (!command) {
    console.error(`Usage: node pilot-admin.mjs status | revoke <numeric-id>
  | invite [--chats <n>] [--audio-minutes <n>]
  | limits <numeric-id> [--chats <n|default>] [--audio-minutes <n|default>]`);
    process.exit(2);
  }
  if (process.argv[2] === 'invite' && !process.stdout.isTTY) {
    console.error('Run invite in a private, unrecorded terminal without output redirection.');
    process.exit(2);
  }

  const options = ['--region', 'us-east-1', '--no-cli-pager'];
  const instance = execFileSync('aws', ['cloudformation', 'describe-stacks', ...options,
    '--stack-name', 'openhelp-pilot', '--output', 'text',
    '--query', "Stacks[0].Outputs[?OutputKey=='InstanceId'].OutputValue | [0]"],
    { encoding: 'utf8' }).trim();
  if (!/^i-[0-9a-f]{17}$/.test(instance)) throw Error('Pilot instance not found');

  execFileSync('aws', ['ssm', 'start-session', ...options, '--target', instance,
    '--document-name', 'AWS-StartInteractiveCommand',
    '--parameters', JSON.stringify({ command: [command] })], { stdio: 'inherit' });
}
