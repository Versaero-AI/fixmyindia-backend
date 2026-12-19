# Public HTTPS ingress without a domain

FixMyIndia can serve the public Flutter app over HTTPS using a publicly trusted
certificate issued for the VPS public IP address. A DNS name is not required.

## Architecture

- Nginx is the only public HTTP listener: ports 80 and 443.
- Port 80 is used for ACME HTTP-01 validation and redirects normal requests to
  HTTPS after certificate issuance.
- Nginx terminates TLS 1.2/1.3 and proxies REST traffic to
  `127.0.0.1:4000`, and WebSocket upgrades under `/ws/` to
  `127.0.0.1:4001`.
- Docker publishes the cleartext API and WebSocket ports on host loopback only.
- App processes bind to `0.0.0.0` inside their containers so Docker forwarding
  works. They are not directly reachable from the public network.
- The API and WebSocket services trust exactly one reverse-proxy hop only when
  `TRUST_PROXY_HOPS=1` is configured. Nginx overwrites `X-Forwarded-For`
  with `$remote_addr`.

## Certificate facts

Let's Encrypt publicly issues IP-address certificates. These are short-lived:
160 hours (a little over six days). Certbot 5.4 or newer supports the
`--ip-address` flag with the `shortlived` profile. Renewal must be automated
and tested before the public app is released.

Official references:
- https://letsencrypt.org/2026/01/15/6day-and-ip-general-availability
- https://letsencrypt.org/2026/03/11/shorter-certs-certbot

## One-time VPS setup

Do this on the intended public VPS, not on a developer workstation.

1. Confirm the VPS has a stable public IP and that inbound TCP ports 80 and
   443 are allowed by both the cloud firewall/security group and host firewall.
2. Install Nginx and Certbot 5.4+ using the operating system's supported
   packages or the official Certbot installation instructions.
3. Create the ACME webroot:

   ```sh
   sudo install -d -o www-data -g www-data -m 0755 /var/www/letsencrypt
   ```

4. Install the temporary HTTP-only Nginx site and enable it:

   ```sh
   sudo cp deploy/nginx/fixmyindia-ip-http.conf.template /etc/nginx/sites-available/fixmyindia
   sudo ln -sfn /etc/nginx/sites-available/fixmyindia /etc/nginx/sites-enabled/fixmyindia
   sudo nginx -t && sudo systemctl reload nginx
   ```

5. Issue the IP certificate. Replace the placeholders with the actual public
   IPv4 address and a monitored certificate-expiry contact email:

   ```sh
   sudo certbot certonly --webroot \
     --webroot-path /var/www/letsencrypt \
     --ip-address YOUR_PUBLIC_IPV4 \
     --preferred-profile shortlived \
     --non-interactive --agree-tos \
     --email YOUR_OPERATIONS_EMAIL
   ```

6. Replace the temporary site with the TLS reverse-proxy configuration.
   Substitute the exact certificate IP, then test and reload Nginx:

   ```sh
   sed "s/FIXMYINDIA_PUBLIC_IP/YOUR_PUBLIC_IPV4/g" deploy/nginx/fixmyindia-ip-https.conf.template | sudo tee /etc/nginx/sites-available/fixmyindia >/dev/null
   sudo nginx -t && sudo systemctl reload nginx
   ```

7. Install the repository's renewal script and six-hour cron schedule.
   Certbot renews only when a certificate is due; Nginx reloads only after a
   successful renewal:

   ```sh
   sudo install -m 0750 deploy/scripts/renew-ip-certificates.sh /usr/local/sbin/renew-ip-certificates.sh
   sudo install -m 0644 deploy/cron/fixmyindia-certbot-renew /etc/cron.d/fixmyindia-certbot-renew
   sudo systemctl enable --now cron
   sudo /usr/local/sbin/renew-ip-certificates.sh
   ```

   Verify the cron entry and run a staging/dry-run renewal where supported.
   Do not rely on a human remembering a six-day expiry.
8. Start the production compose stack only after the reverse proxy and
   certificate renewal path are in place.

## Flutter client

Build with the same IP address covered by the certificate:

```sh
flutter build apk --release \
  --dart-define=API_BASE_URL=https://YOUR_PUBLIC_IPV4
```

The mobile app accepts HTTPS URLs only. Android cleartext traffic is disabled,
and iOS App Transport Security remains enabled. Platform TLS certificate-chain
and IP subjectAltName validation stay enabled.

## Post-quantum readiness

TLS 1.3 is enabled at the public ingress. RFC 10024 standardizes hybrid
post-quantum/traditional key agreement groups for TLS 1.3, including
X25519MLKEM768. Actual hybrid negotiation depends on the deployed Nginx/OpenSSL
build and the client's TLS provider. Do not claim post-quantum protection
until the live handshake has been verified with a compatible client and
server. Conventional TLS 1.3 remains the secure baseline.

## Operational cautions

- Do not publish ports 4000 or 4001 to 0.0.0.0 on the VPS host.
- Do not use self-signed certificates for the public citizen app.
- Do not disable certificate validation or accept arbitrary certificates.
- Certificate pinning is intentionally not enabled yet. First establish
  automated IP-certificate renewal and a safe key-rotation plan; brittle leaf
  certificate pins can lock every installed app out when a short-lived
  certificate renews.
- Keep the private key readable only by the TLS service account/root.
- This deployment template does not issue certificates or modify the VPS by
  itself. Apply it only after confirming the target public IP and firewall.
