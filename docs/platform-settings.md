# Platform settings

The platform settings API gives the `admin` role runtime control over KYC policy, provider credentials and future media capabilities. Settings are stored in PostgreSQL and read dynamically; changing them does not require an API restart or mobile release.

## Endpoints

- `GET /platform/config` — public, safe capability snapshot for mobile clients. Never includes provider credentials.
- `GET /admin/platform-settings` — admin-only settings view. Returns a masked Cashfree Client ID and whether a secret is configured.
- `GET /admin/provider-usage` — admin-only rolling 30-day Cashfree usage and estimated spend summary.
- `PATCH /admin/platform-settings` — admin-only settings update. Every change is written to the privileged audit log.

## Supported PATCH fields

```json
{
  "kycEnabled": true,
  "cashfreeEnabled": true,
  "integrationsEnabled": true,
  "cashfreeCostPaise": 200,
  "cashfreeClientId": "new-client-id",
  "cashfreeClientSecret": "new-client-secret",
  "cashfreeBaseUrl": "https://sandbox.cashfree.com",
  "videoUploadsEnabled": false,
  "liveStreamingEnabled": false
}
```

All fields are optional. `cashfreeBaseUrl` accepts only the Cashfree sandbox or production host. The secret is write-only and is never returned by either settings endpoint.

## Security and behaviour

- Cashfree Client Secret is encrypted with AES-256-GCM before database storage.
- Set `PLATFORM_CONFIG_ENCRYPTION_KEY` to a stable random value of at least 32 characters. If omitted, `JWT_SECRET` is used as a compatibility fallback. Do not rotate either key without planning credential re-encryption.
- Only active users with the `admin` role can read or change admin settings.
- All updates are recorded in `ModerationAction` with before/after metadata. Secret contents are never written to audit rows.
- Disabling KYC removes the KYC gate from KYC-protected actions but retains all existing KYC records. New KYC submissions are paused.
- `integrationsEnabled=false` is the emergency kill switch for paid provider integrations. It currently blocks Cashfree and is the master gate for future providers.
- Cashfree usage events store only provider, operation, status and configured estimated cost. No document number, OCR output or user identity is stored in the usage ledger. Estimated spend is not a provider invoice.
- Video upload and live-stream switches are capability flags only. Media storage, transcoding, streaming, moderation and billing services remain unimplemented until their later feature packs are enabled.
- Existing `CASHFREE_CLIENT_ID` and `CASHFREE_CLIENT_SECRET` environment values remain fallback credentials during migration.

## Initial defaults

| Setting | Default |
|---|---:|
| KYC enabled | Yes |
| Cashfree enabled | Yes |
| Video uploads | No |
| Live streaming | No |

The default KYC policy preserves current launch behaviour. The super admin can disable it when the platform needs to reduce onboarding costs or temporarily pause provider usage.
