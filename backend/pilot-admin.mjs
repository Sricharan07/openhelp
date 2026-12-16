// Local operator tool. No AWS SDK or server dependency install required.
import { execFileSync } from 'node:child_process';

const [action, id, ...extra] = process.argv.slice(2);
const revoke = action === 'revoke' && /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id));
if (extra.length || (!revoke && (id !== undefined || !['invite', 'status'].includes(action)))) {
  console.error('Usage: node pilot-admin.mjs status | invite | revoke <numeric-id>');
  process.exit(2);
}
if (action === 'invite' && !process.stdout.isTTY) {
  console.error('Run invite in a private, unrecorded terminal without output redirection.');
  process.exit(2);
}

const options = ['--region', 'us-east-1', '--no-cli-pager'];
const instance = execFileSync('aws', ['cloudformation', 'describe-stacks', ...options,
  '--stack-name', 'openhelp-pilot', '--output', 'text',
  '--query', "Stacks[0].Outputs[?OutputKey=='InstanceId'].OutputValue | [0]"],
  { encoding: 'utf8' }).trim();
if (!/^i-[0-9a-f]{17}$/.test(instance)) throw Error('Pilot instance not found');

const command = action === 'status'
  ? 'systemctl is-active openhelp openhelp-proxy'
  : 'sudo -n -u openhelp env OPENHELP_DB=/var/lib/openhelp/openhelp.db ' +
    '/usr/bin/node-24 /opt/openhelp/admin.mjs ' + (revoke ? 'revoke ' + id : 'invite');
execFileSync('aws', ['ssm', 'start-session', ...options, '--target', instance,
  '--document-name', 'AWS-StartInteractiveCommand',
  '--parameters', JSON.stringify({ command: [command] })], { stdio: 'inherit' });
