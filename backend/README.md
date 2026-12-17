# OpenHelp pilot gateway

Optional, single-instance backend for the desktop client. It implements
`POST /v1/chat` (JSON and SSE), `/v1/transcribe` (WebSocket), `GET /v1/usage`
and `POST /v1/pro/verify`. There is no signup, web app, calendar proxy, trial,
search, relay or billing system. An administrator creates a separate invite for
each person. Never send provider credentials to a desktop user.

## Providers and privacy

- Default chat: Claude Haiku 5.5 via Anthropic's Messages API, not Bedrock, with
  thinking off so the first words come quickly. A reply can use up to 8,192 tokens.
- Fast chat (`fast_mode: true`): OpenAI GPT-5.4 mini, Responses API, store off.
  The request is not retried with another provider.
- Live mono PCM16 audio: ElevenLabs Scribe v2 Realtime. Both microphone and
  system audio contribute to usage. Automatic language detection is supported.
  The app also sends up to 50 names and terms from the active documents, so they
  are spelled correctly, and the pause length that ends a sentence.
- Provider calls are metered separately from hosting. Put the following three
  standard **SecureString** parameters in AWS Systems Manager Parameter Store
  in **us-east-1**, using the default AWS-managed key. Use dedicated provider
  keys with restricted permissions and spend limits. The server reads them
  on demand, so rotation takes effect on new requests without a restart.

```text
/openhelp/pilot/ANTHROPIC_API_KEY
/openhelp/pilot/OPENAI_API_KEY
/openhelp/pilot/ELEVENLABS_API_KEY
```

The gateway stores invite hashes, IDs, creation/revocation state and monthly
counts in SQLite. It does not write meeting content or raw invite keys to
its database. The configured providers still receive content and their data
policies apply. Check provider logging settings and obtain permission to use
the assistant, capture audio and send meeting content before starting.
A successful health check verifies the gateway only, not external accounts.

## Test locally

Use Node 24 and run these commands inside `backend/`:

```sh
npm ci --ignore-scripts
npm test
npm run invite
npm start
```

Tests use fake providers and an in-memory ledger. Actual requests use the
AWS SDK credential chain for us-east-1. The server only binds to
`127.0.0.1:8787`. Use `OPENHELP_API_URL=http://127.0.0.1:8787` for a local
desktop build. Revoke a local key with `npm run revoke -- 1` (replace the ID).

## Host on AWS

This is an example for a small, trusted group, not a multi-tenant service.
Set `VPC`, `SUBNET` and `HOST` to a VPC ID, its internet-routed public subnet
ID and an unused subdomain you control. Review `stack.mjs` before deploying.
The stack creates billable resources: one t4g.micro with standard CPU credits,
an encrypted 12 GiB gp3 root volume, one Elastic IP and a scoped role.
There is no SSH key, SSH port, load balancer or public database.

```sh
export AWS_DEFAULT_REGION=us-east-1
AMI=$(aws ssm get-parameter --name /aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64 --query Parameter.Value --output text)
node stack.mjs | aws cloudformation create-stack --stack-name openhelp-pilot \
  --template-body file:///dev/stdin --capabilities CAPABILITY_IAM --parameters \
  "ParameterKey=Vpc,ParameterValue=$VPC" "ParameterKey=Subnet,ParameterValue=$SUBNET" \
  "ParameterKey=Image,ParameterValue=$AMI" "ParameterKey=Hostname,ParameterValue=$HOST"
aws cloudformation wait stack-create-complete --stack-name openhelp-pilot
aws cloudformation describe-stacks --stack-name openhelp-pilot --query 'Stacks[0].Outputs'
```

Initially the firewall permits **no inbound connections**. Using the
`InstanceId` output as `INSTANCE`, open an AWS Session Manager session:
`aws ssm start-session --target "$INSTANCE"`. On the instance check
`curl -fsS http://127.0.0.1:8787/healthz`. It should return `{"ok":true}`.

The pilot website is opt-in. To serve the static downloads page on the same
origin, set `OPENHELP_DOWNLOADS_REF` to a full public OpenHelp Git commit
containing `downloads/` when rendering the stack. The template pins the page
to that revision. Only publish a page once its referenced GitHub release
assets exist. For metadata-only updates, reapply the instance metadata with
`sudo /opt/aws/bin/cfn-init --stack openhelp-pilot --resource Gateway --region us-east-1`,
verify the installed site files and Caddy config, and restart
`openhelp-proxy`. This does not require redeploying the API or its database.

### Enable HTTPS

1. Create a DNS-only A record for the exact new subdomain pointing to the
   stack's IPv4 output. Do not change the apex, proxy the record or add an
   AAAA record. Verify that DNS resolves to that IP.
2. Allow only TCP 443 using the existing template. Run locally:

```sh
aws cloudformation update-stack --stack-name openhelp-pilot --use-previous-template \
  --capabilities CAPABILITY_IAM --parameters \
  ParameterKey=Vpc,UsePreviousValue=true ParameterKey=Subnet,UsePreviousValue=true \
  ParameterKey=Image,UsePreviousValue=true ParameterKey=Hostname,UsePreviousValue=true \
  ParameterKey=ExposeHttps,ParameterValue=yes
aws cloudformation wait stack-update-complete --stack-name openhelp-pilot
```

3. In Session Manager run `sudo systemctl enable --now openhelp-proxy`.
   Caddy requests a certificate on 443. Verify from outside the instance:
   `curl -fsS "https://$HOST/healthz"`. A request to `/v1/usage` without an
   invite must return 401. Test with synthetic data before inviting anyone.

### Invite and revoke

From a private, non-recorded terminal on your **local computer**, run inside
`backend/` with the AWS CLI and Session Manager plugin installed:

```sh
node pilot-admin.mjs status
node pilot-admin.mjs invite
```

Run `node pilot-admin.mjs revoke 1` separately to disable ID 1. The helper
targets the `openhelp-pilot` stack in us-east-1. Do not use invite if your
Session Manager configuration records shell output.

Or run these commands in a private Session Manager shell **on the instance**:

```sh
sudo -u openhelp env OPENHELP_DB=/var/lib/openhelp/openhelp.db node-24 /opt/openhelp/admin.mjs invite
sudo -u openhelp env OPENHELP_DB=/var/lib/openhelp/openhelp.db node-24 /opt/openhelp/admin.mjs revoke 1
```

The first command displays the ID and secret once. The second is a separate
example that disables ID 1. Keep the ID for revocation. Share each secret only
with its intended recipient through a private channel. Set the desktop
process's `OPENHELP_API_URL` to the HTTPS origin (no path), e.g.
`OPENHELP_API_URL=https://pilot.example.org npm start` from the desktop repo
root. In Settings, enter the `openhelp_sk_` invite under Provider Keys and
select the managed chat and audio options.

### Quotas

There is no usage cap by default. The invite is the access control, so anyone
holding one can spend without limit: revoke an invite that leaks, and set a
billing alert with the model and audio providers.

Quotas are optional and reset monthly (UTC). They count requests, not dollars,
and failed requests can count too. Give one invite its own quotas at creation
or later. Changes apply to its next request without a restart, and `default`
removes them:

```sh
node pilot-admin.mjs invite --chats 600 --audio-minutes 600
node pilot-admin.mjs limits 1 --chats 600 --audio-minutes default
```

Locally, use `npm run invite -- --chats 600` and `npm run limits -- 1 --chats 600`.
To cap everyone set `INVITE_CHATS` and `INVITE_AUDIO_MINUTES` (each invite) or
`TOTAL_CHATS` and `TOTAL_AUDIO_MINUTES` (all invites together) in
`/etc/openhelp.env` and restart `openhelp`. The totals also cap invites that
have their own quotas.

One answered question uses about two requests: the answer, and usually an
automatic update of the live-session memory. Adding a resume and a job
description uses about four. Each live channel counts 15 seconds at startup
and every 15 seconds thereafter, and an interview has two channels, so an hour
of interview uses about 120 audio minutes.

### Which requests go first

The app labels requests nobody is waiting for with `purpose`: `background`
(session memory) or `extraction` (resume and job description parsing, meeting
notes). Unlabelled requests are answers.

- An invite can have four chats in flight, the server eight. When either is
  full, an answer stops the oldest background request; the app retries or skips
  that work. Answers are never stopped, and background work never stops anything.
- If a chat quota is set, background work stops at 80% of it. The rest is kept
  for answers.
- Every reply is limited to 8,192 output tokens and 120 seconds. Extraction
  always uses the default model.

### Operations

Use `sudo systemctl status openhelp openhelp-proxy` via Session Manager.
CloudFormation installs the app on first boot, not on each source edit.
Keep the OS, Caddy and Node dependencies patched. The ledger is on the
instance's root disk with no automatic backups. Before replacing the instance,
back up the ledger securely or plan to reissue invites. To disable ingress
repeat the update with `ExposeHttps,ParameterValue=no`. To retire the pilot,
remove its DNS record **before** releasing the IP, then delete the
`openhelp-pilot` CloudFormation stack (destroys the ledger). Revoke the
dedicated provider keys and remove the three parameters separately.
