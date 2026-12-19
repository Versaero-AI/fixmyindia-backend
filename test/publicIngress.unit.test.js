'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

test('public IP ingress serves ACME HTTP-01 challenges without exposing the API over HTTP', () => {
  const http = read('deploy/nginx/fixmyindia-ip-http.conf.template');
  assert.match(http, /listen 80 default_server/);
  assert.match(http, /\.well-known\/acme-challenge/);
  assert.match(http, /root \/var\/www\/letsencrypt/);
  assert.match(http, /location \/\s*\{\s*return 404;/);
  assert.doesNotMatch(http, /proxy_pass/);
});

test('public HTTPS ingress proxies REST and WebSockets only to loopback backends', () => {
  const https = read('deploy/nginx/fixmyindia-ip-https.conf.template');
  assert.match(https, /listen 443 ssl/);
  assert.match(https, /ssl_protocols TLSv1\.2 TLSv1\.3/);
  assert.match(https, /ssl_certificate\s+\/etc\/letsencrypt\/live\/FIXMYINDIA_PUBLIC_IP\/fullchain\.pem/);
  assert.match(https, /proxy_pass http:\/\/127\.0\.0\.1:4000/);
  assert.match(https, /location \/ws\//);
  assert.match(https, /proxy_pass http:\/\/127\.0\.0\.1:4001/);
  assert.match(https, /proxy_set_header X-Forwarded-For \$remote_addr;/);
  assert.doesNotMatch(https, /proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;/);
  assert.match(https, /proxy_set_header Upgrade \$http_upgrade;/);
  assert.match(https, /proxy_set_header Connection "upgrade";/);
});

test('deployment guide documents IP certificate short lifetime and renewal requirement', () => {
  const guide = read('deploy/PUBLIC_HTTPS_IP_DEPLOYMENT.md');
  assert.match(guide, /160 hours/);
  assert.match(guide, /--ip-address/);
  assert.match(guide, /--preferred-profile shortlived/);
  assert.match(guide, /renewal/i);
});

test('IP certificate renewal runs regularly and reloads Nginx after renewal', () => {
  const script = read('deploy/scripts/renew-ip-certificates.sh');
  const cron = read('deploy/cron/fixmyindia-certbot-renew');
  assert.match(script, /\$CERTBOT_BIN\" renew --quiet --deploy-hook/);
  assert.match(script, /systemctl reload nginx/);
  assert.ok(cron.includes('17 */6 * * * root /usr/local/sbin/renew-ip-certificates.sh'));
});
