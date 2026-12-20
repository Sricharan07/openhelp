// Render a self-contained CloudFormation template. No keys, database, .env
// or node_modules are read from the working directory or sent to AWS.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

const service = `[Unit]
Description=OpenHelp private gateway
After=network-online.target
Wants=network-online.target

[Service]
User=openhelp
Group=openhelp
WorkingDirectory=/opt/openhelp
Environment=AWS_REGION=us-east-1
Environment=OPENHELP_DB=/var/lib/openhelp/openhelp.db
EnvironmentFile=-/etc/openhelp.env
ExecStart=/usr/bin/node-24 /opt/openhelp/server.mjs
StateDirectory=openhelp
StateDirectoryMode=0700
UMask=0077
Restart=on-failure
RestartSec=5
LimitCORE=0
MemoryMax=512M
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ProtectKernelTunables=true
ProtectControlGroups=true
RestrictSUIDSGID=true

[Install]
WantedBy=multi-user.target
`;

const proxy = `[Unit]
Description=OpenHelp TLS proxy
After=network-online.target openhelp.service
Wants=network-online.target openhelp.service

[Service]
User=openhelp-proxy
Group=openhelp-proxy
StateDirectory=openhelp-proxy
StateDirectoryMode=0700
Environment=HOME=/var/lib/openhelp-proxy
ExecStart=/usr/local/bin/caddy run --config /etc/openhelp/Caddyfile --adapter caddyfile
Restart=on-failure
RestartSec=5
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
LimitCORE=0
MemoryMax=192M
IPAddressDeny=169.254.169.254

[Install]
WantedBy=multi-user.target
`;

const downloadsFiles = [
  'index.html', 'assets/site.css', 'assets/site.js', 'assets/brain.js',
  'assets/brain.webp', 'assets/brain-poses.webp', 'assets/sky.webp', 'assets/calls.webp',
  'assets/desktop-bar.png', 'assets/desktop-bar-wide.png',
  'assets/GeistPixel-Circle.woff2', 'assets/GeistMono-Regular.woff2', 'assets/geist-license.txt',
  'assets/icon_128x128.png', 'assets/InterVariable.woff2', 'assets/LICENSE.txt', 'assets/lucide-license.txt',
];

// Only the pilot opts into a downloads page. Serve exact paths, not the
// entire directory (cfn-init may keep backups beside updated files).
const downloadsRoute = `  @downloads path / ${downloadsFiles.map(name => '/' + name).join(' ')}
  handle @downloads {
    root * /srv/openhelp
    header {
      Content-Security-Policy "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
      X-Content-Type-Options nosniff
      Referrer-Policy no-referrer
      Cache-Control no-cache
    }
    encode gzip
    file_server
  }
`;

const caddyfile = (includeDownloads) => `{
  admin off
  auto_https disable_redirects
  log {
    output discard
  }
  servers {
    protocols h1 h2
    timeouts {
      read_header 10s
      idle 60s
    }
  }
}
\${Hostname} {
  tls {
    issuer acme {
      disable_http_challenge
    }
  }
  request_body {
    max_size 4MiB
  }
${includeDownloads ? downloadsRoute : ''}  handle {
    reverse_proxy 127.0.0.1:8787
  }
}
`;

const bootstrap = `#!/bin/bash
set -eu
dnf install -y aws-cfn-bootstrap
trap '/opt/aws/bin/cfn-signal -e $? --stack \${AWS::StackName} --resource Gateway --region \${AWS::Region}' EXIT
dnf install -y nodejs24 nodejs24-npm
useradd --system --home-dir /var/lib/openhelp --shell /sbin/nologin openhelp
useradd --system --home-dir /var/lib/openhelp-proxy --shell /sbin/nologin openhelp-proxy
/opt/aws/bin/cfn-init --stack \${AWS::StackName} --resource Gateway --region \${AWS::Region}
cd /opt/openhelp
gzip -d ./*.gz
npm-24 ci --omit=dev --ignore-scripts --no-audit --no-fund
curl --retry 3 -fsSL -o caddy.tgz https://github.com/caddyserver/caddy/releases/download/v2.11.9/caddy_2.11.9_linux_arm64.tar.gz
echo '5e377cff994fc9362a6fcf695c53f226cfca3a3ef85bd3a3687cf252d6310165  caddy.tgz' | sha256sum -c -
tar xzf caddy.tgz -C /usr/local/bin caddy
/usr/local/bin/caddy adapt --config /etc/openhelp/Caddyfile --adapter caddyfile >/dev/null
systemctl daemon-reload
systemctl enable --now amazon-ssm-agent openhelp
curl -fsS --retry 12 --retry-delay 2 --retry-connrefused http://127.0.0.1:8787/healthz
`;

export function template(downloadsRef) {
  if (downloadsRef !== undefined && !/^[a-f0-9]{40}$/.test(downloadsRef)) {
    throw Error('Downloads must be pinned to an OpenHelp commit');
  }
  const files = {
    '/etc/systemd/system/openhelp.service': { content: service },
    '/etc/systemd/system/openhelp-proxy.service': { content: proxy },
    '/etc/openhelp/Caddyfile': { content: { 'Fn::Sub': caddyfile(!!downloadsRef) } },
  };
  if (downloadsRef) {
    for (const name of downloadsFiles) {
      files['/srv/openhelp/' + name] = {
        source: 'https://raw.githubusercontent.com/Sricharan07/openhelp/' + downloadsRef + '/downloads/' + name,
        mode: '000644',
      };
    }
  }
  for (const name of ['server.mjs', 'ledger.mjs', 'admin.mjs', 'providers.mjs', 'package.json', 'package-lock.json']) {
    files['/opt/openhelp/' + name + '.gz'] = {
      encoding: 'base64', content: gzipSync(readFileSync(new URL(name, import.meta.url))).toString('base64'),
    };
  }
  const tags = [{ Key: 'Name', Value: 'openhelp-pilot' }];
  return {
    AWSTemplateFormatVersion: '2010-09-09',
    Description: 'OpenHelp private pilot (us-east-1). No ingress until HTTPS is explicitly enabled.',
    Parameters: {
      Vpc: { Type: 'AWS::EC2::VPC::Id' },
      Subnet: { Type: 'AWS::EC2::Subnet::Id' },
      Image: { Type: 'AWS::EC2::Image::Id' },
      Hostname: { Type: 'String', AllowedPattern: '[a-z0-9-]+([.][a-z0-9-]+){2,}', MaxLength: 253 },
      ExposeHttps: { Type: 'String', AllowedValues: ['yes', 'no'], Default: 'no' },
    },
    Conditions: { Publish: { 'Fn::Equals': [{ Ref: 'ExposeHttps' }, 'yes'] } },
    Resources: {
      Https: {
        Type: 'AWS::EC2::SecurityGroupIngress', Condition: 'Publish',
        Properties: {
          GroupId: { 'Fn::GetAtt': ['Firewall', 'GroupId'] },
          IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIp: '0.0.0.0/0',
        },
      },
      Address: {
        Type: 'AWS::EC2::EIP',
        Properties: { Domain: 'vpc', InstanceId: { Ref: 'Gateway' }, Tags: tags },
      },
      Firewall: {
        Type: 'AWS::EC2::SecurityGroup',
        Properties: {
          GroupDescription: 'OpenHelp - Session Manager administration, optional HTTPS',
          VpcId: { Ref: 'Vpc' }, Tags: tags,
          SecurityGroupEgress: [80, 443].map(port => ({
            IpProtocol: 'tcp', FromPort: port, ToPort: port, CidrIp: '0.0.0.0/0',
          })),
        },
      },
      Role: {
        Type: 'AWS::IAM::Role',
        Properties: {
          Tags: tags,
          AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [{
            Effect: 'Allow', Principal: { Service: 'ec2.amazonaws.com' }, Action: 'sts:AssumeRole',
          }] },
          Policies: [{
            PolicyName: 'OpenHelpPilot',
            PolicyDocument: { Version: '2012-10-17', Statement: [
              { Effect: 'Allow', Action: ['ssm:UpdateInstanceInformation',
                'ssmmessages:CreateControlChannel', 'ssmmessages:OpenControlChannel',
                'ssmmessages:CreateDataChannel', 'ssmmessages:OpenDataChannel'], Resource: '*' },
              { Effect: 'Allow', Action: 'ssm:GetParameter',
                Resource: ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'ELEVENLABS_API_KEY'].map(name => ({
                  'Fn::Sub': 'arn:aws:ssm:us-east-1:${AWS::AccountId}:parameter/openhelp/pilot/' + name,
                })) },
            ] },
          }],
        },
      },
      Profile: { Type: 'AWS::IAM::InstanceProfile', Properties: { Roles: [{ Ref: 'Role' }] } },
      Gateway: {
        Type: 'AWS::EC2::Instance',
        Metadata: { 'AWS::CloudFormation::Init': { config: { files } } },
        CreationPolicy: { ResourceSignal: { Timeout: 'PT12M', Count: 1 } },
        Properties: {
          Tags: tags, InstanceType: 't4g.micro', ImageId: { Ref: 'Image' },
          IamInstanceProfile: { Ref: 'Profile' },
          CreditSpecification: { CPUCredits: 'standard' },
          MetadataOptions: { HttpTokens: 'required', HttpPutResponseHopLimit: 1 },
          NetworkInterfaces: [{
            DeviceIndex: '0', AssociatePublicIpAddress: true, DeleteOnTermination: true,
            SubnetId: { Ref: 'Subnet' }, GroupSet: [{ Ref: 'Firewall' }],
          }],
          BlockDeviceMappings: [{
            DeviceName: '/dev/xvda',
            Ebs: { VolumeSize: 12, VolumeType: 'gp3', Encrypted: true, DeleteOnTermination: true },
          }],
          UserData: { 'Fn::Base64': { 'Fn::Sub': bootstrap } },
        },
      },
    },
    Outputs: { InstanceId: { Value: { Ref: 'Gateway' } }, IPv4: { Value: { Ref: 'Address' } } },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const data = JSON.stringify(template(process.env.OPENHELP_DOWNLOADS_REF));
  if (Buffer.byteLength(data) > 51200) throw Error('Template exceeds CloudFormation inline limit');
  process.stdout.write(data);
}
