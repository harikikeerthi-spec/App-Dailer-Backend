# Universal Bulk Auto Dialer Platform

We are **not** building a standalone web app — we are building a **mobile app + central calling API + drop-in SDK** that **any existing website** (e.g., Vidyaloans, CRMs, ERPs, delivery portals) can plug into.

Features built-in:
- **Universal Partner Pairing (6-digit code)** — Any website mints a pairing code via `POST /pairing/create`; agents open our **Flutter mobile app**, enter the 6-digit code, and instantly link their phone to that website's active session.
- **Drop-in Browser SDK** (`/sdk/universal-dialer.js`) — Zero-dependency JS SDK any website can load with one `<script>` tag.
- **Dual-Session Stop + Hard Hangup** — Both the connected partner website tab and our Flutter app must stay connected; if either drops, the backend stops the campaign and triggers a hard hangup (with in-flight race protection).
- **Manual Resume** — Once both reconnect, the website explicitly calls `resumeCampaign(...)` (optionally retrying `interrupted` contacts).
- **India Compliance Ready** — `call_category` (`promotional` / `service` / `transactional` for TRAI `140`/`160` series), DLT Entity ID metadata, IST calling hours, consent proof fields, encrypted phone numbers (AES-256-GCM + deterministic HMAC hash), global + company DND/opt-outs, and audit logs.
- **Pluggable Telephony (`CallingProvider`)** — Runs end-to-end on `MockProvider` (Sandbox Mode) now; drop in Exotel, Tata Tele Smartflo, or Plivo later without changing the core engine or app.

---

## Project Structure

- **`src/`** — Modular NestJS API & realtime Socket.IO engine:
  - `pairing/pairing.controller.ts` — `POST /pairing/create`, `POST /pairing/claim`, `GET /pairing/:code/status` (links any partner website to our Flutter app without exposing partner API keys to browsers).
  - `auth/auth.controller.ts` — Company registration, JWT login/refresh/logout, server-assigned `web`/`mobile` sessions, RBAC users, compliance settings, scoped API keys.
  - `campaigns/campaigns.controller.ts` — Campaigns, CSV/JSON contact import, pre-flight checklist, start, manual resume, stop (hard hangup), dispositions + DND, attempts, reports/CSV export.
  - `calling/` — `CallingProvider` interface, `MockProvider`, and `CallingEngineService`.
  - `sessions/session-lease.service.ts` & `realtime/sessions.gateway.ts` — Dual-session heartbeat leases and live Socket.IO events.
  - `integrations/integrations.controller.ts` — Partner contact batch API (`POST /integrations/contacts`), opt-outs/DND, audit logs.
  - `webhooks/` — Signature-verified incoming provider webhooks + outbound HMAC-signed partner webhooks with exponential backoff retries.
  - `common/` — Crypto (AES-256-GCM, HMAC, `scrypt`), Indian phone normalization, CSV parser, monotonic state machine, auth guards.
- **`sdk/universal-dialer.js`** — Drop-in browser SDK served at `GET /sdk/universal-dialer.js`.
- **`app/`** — **Our Flutter Mobile App** (`pubspec.yaml`, `lib/main.dart`, `lib/api_client.dart`, `lib/calling.dart`) with **Pair Website (6-digit code)** as the primary screen, live partner status, active call simulation, remote hard hangup, wrap-up dispositions, and DND toggle.
- **`examples/partner-site-demo.html`** — Reference integration page (dev-only at `/examples/partner-site-demo.html`, **not** our product UI) showing how a third-party website integrates our SDK.
- **`schema.sql`** — Complete multi-tenant PostgreSQL schema including `pairing_codes`.
- **`test/core.test.js`** — Automated unit tests.

---

## Quick Start (API + SDK)

1. Install dependencies:
   ```bash
   npm install
   ```
2. Copy `.env.example` to `.env` and set `DATABASE_URL`, `JWT_SECRET`, `ENCRYPTION_KEY`, and `PHONE_HMAC_KEY`.
3. Apply schema (or set `AUTO_APPLY_SCHEMA=true`):
   ```bash
   psql "$DATABASE_URL" -f schema.sql
   ```
4. Build, test, and start:
   ```bash
   npm test
   npm start
   ```
- Health check: `GET http://localhost:3000/health`
- Drop-in Partner SDK: `GET http://localhost:3000/sdk/universal-dialer.js`
- Dev-only partner example: `http://localhost:3000/examples/partner-site-demo.html`

---

## Flutter Mobile App

```bash
cd app
flutter pub get
flutter run --dart-define=SERVER=http://<YOUR_LAPTOP_IP>:3000
```

On Android, add `<uses-permission android:name="android.permission.INTERNET"/>` (and `android:usesCleartextTraffic="true"` only for local HTTP testing).

Open the app → stay on **Pair Website** → enter the 6-digit code displayed on the partner website → connected!

---

## How Any Partner Website Integrates (3 Steps)

1. **Partner backend** (server-to-server using `X-API-Key` with `sessions:pair` scope):
   ```http
   POST /pairing/create
   X-API-Key: ud_live_...
   Content-Type: application/json

   {
     "partnerSite": "Vidyaloans",
     "agentEmail": "priya@vidyaloans.com",
     "agentName": "Priya",
     "agentPhone": "+919876543210"
   }
   ```
   Returns `{ code, qrPayload, expiresAt, webAccessToken, webSessionId, agent, company }`.

2. **Partner frontend** loads the SDK and displays `code` (or QR) to the agent:
   ```html
   <script src="https://cdn.socket.io/4.7.5/socket.io.min.js"></script>
   <script src="https://<YOUR_API>/sdk/universal-dialer.js"></script>
   <script>
     const dialer = UniversalDialer.create({
       serverUrl: 'https://<YOUR_API>',
       webAccessToken: '<from partner backend>',
     });
     dialer.on('paired', info => console.log('Flutter app paired!', info));
     dialer.on('sessionStatus', s => console.log(s));
     dialer.on('campaignState', c => console.log(c));
     dialer.on('callUpdate', u => console.log(u));
     dialer.on('hangup', h => console.log('Hard hangup', h));
     dialer.connect();
   </script>
   ```

3. **Agent opens our Flutter app**, enters the 6-digit `code`, and both sessions are paired. Partner site calls `dialer.createCampaign(...)`, `dialer.startCampaign(id)`, `dialer.stopCampaign(id)` (hard hangup), and `dialer.resumeCampaign(id)`. Receive call outcomes server-to-server via `POST /webhooks/endpoints` (HMAC-signed with `X-Dialer-Signature`).

---

## Plugging in a Real Indian Telephony Provider Later

Create `src/calling/<provider>.provider.ts` implementing `CallingProvider` (`initiateCall`, `hangupCall`, `getCallStatus`, `verifyWebhook`, `parseWebhook`) and swap the `CALLING_PROVIDER` binding in `src/app.module.ts`. Nothing in pairing, SDK, dual-session stop, hard hangup, manual resume, or the Flutter app needs to change.
