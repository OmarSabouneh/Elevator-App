# Sonoff 4CHPROR3 (eWeLink) — Setup Guide for Elevator App

The server supports **native eWeLink Cloud API v2** control (`SWITCH_TYPE=sonoff`) targeting **1 specific channel** (e.g., Channel 1) of your **Sonoff 4CHPROR3**, leaving Channels 2–4 untouched.

---

## 1. Hardware & eWeLink App Setup (4CHPROR3)

1. **Dry-contact wiring (`COM` / `NO`):**
   - The Sonoff **4CHPROR3** has 4 isolated dry-contact relays (`COM`, `NO`, `NC` per channel).
   - Power the unit via its AC input (`L` / `N`) or `9–23V DC` input, and wire **Channel 1** (`COM1` and `NO1`) across the elevator enable/contactor control circuit.
   - Leave Channels 2, 3, and 4 unwired (or use them independently for other loads).
   - Have a licensed electrician or elevator technician connect the elevator panel wiring.

2. **Relay mode in the eWeLink app:**
   - Open your 4CHPROR3 in the **eWeLink** mobile app → **Device Settings** → **Work Mode** (or **Power-on State / Mode**):
   - Set Channel 1 to **Self-locking** (standard ON/OFF). Do **not** use Interlock unless you want turning on another channel to turn off Channel 1.
   - Keep **Inching** OFF (the server already automatically turns Channel 1 OFF after `ELEVATOR_PULSE_MS`, default 60 seconds, and supports Admin **Indefinite Mode**).
   - Set **Power-on State** to **OFF** so the elevator does not stay unlocked after a building power outage.

---

## 2. Create eWeLink Developer Credentials

1. Sign in to the eWeLink Developer Center: [https://dev.ewelink.cc](https://dev.ewelink.cc) (using your eWeLink account or creating a developer account).
2. Create an application (**AppID** & **AppSecret**).
3. Under your app's OAuth settings, add a **Redirect URL**:
   - For local setup: `http://localhost:3456/callback`
   - *(Optional for Render)*: `https://YOUR-API.onrender.com/api/sonoff/oauth/callback`

---

## 3. Configure `server/.env` (or Render Environment Variables)

```env
SWITCH_TYPE=sonoff
EWELINK_APP_ID=your_app_id
EWELINK_APP_SECRET=your_app_secret
EWELINK_REGION=eu
EWELINK_DEVICE_ID=100xxxxxxx
SONOFF_CHANNEL=1
ELEVATOR_PULSE_MS=60000
```

> **Regions:** `eu` (Europe / Middle East / Africa), `us` (Americas), `as` (Asia), `cn` (China).

### Authenticate with eWeLink (OAuth2 — Recommended)

1. Temporarily leave `EWELINK_DEVICE_ID` blank if you don't know it yet, and run:
   ```bash
   npm run sonoff:auth --prefix server
   ```
2. Open the printed URL in your browser, sign into your **eWeLink** app account, and click **Authorize**.
3. The script saves your tokens to the database **and** prints `EWELINK_ACCESS_TOKEN` and `EWELINK_REFRESH_TOKEN` so you can also paste them into **Render → Environment** (when deploying to production, the server will automatically refresh and persist tokens in Supabase `system_settings`).

*(Alternatively, if your eWeLink developer app has direct password login enabled, you can set `EWELINK_ACCOUNT`, `EWELINK_PASSWORD`, and `EWELINK_AREA_CODE=+961` instead of OAuth2.)*

---

## 4. Find Your Device ID & Test Channel 1

1. List your devices and verify Channel 1–4 states:
   ```bash
   npm run sonoff:info --prefix server
   ```
2. Copy the `Device ID` (e.g. `100xxxxxxx`) into `EWELINK_DEVICE_ID` in `server/.env` (and Render).
3. Test turning **only Channel 1** ON, waiting `ELEVATOR_PULSE_MS`, and turning it OFF:
   ```bash
   npm run sonoff:test --prefix server
   ```
4. Start the server (`npm run dev`) or deploy to Render, then check **Admin → Breaker & Switch** to confirm the device shows **Online**.
