import crypto from 'crypto';
import eWeLink from 'ewelink-api-next';
import { queryOne, execute } from './db/index.js';

const SETTINGS_TOKEN_KEY = 'ewelink_tokens';
const SETTINGS_OAUTH_STATE_KEY = 'ewelink_oauth_state';
const AUTH_ERROR_CODES = new Set([401, 402, 403]);
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

let client = null;
let authPromise = null;
let refreshPromise = null;
let pendingOAuthState = null;

/** Return configured eWeLink region (eu | us | cn | as). */
export function getSonoffRegion() {
  return (process.env.EWELINK_REGION || 'eu').toLowerCase();
}

/** Return 1-based channel (1-4) and 0-based eWeLink outlet index (0-3). */
export function getSonoffChannel() {
  const raw = process.env.SONOFF_CHANNEL ?? '1';
  const channel = Number(raw);
  if (!Number.isInteger(channel) || channel < 1 || channel > 4) {
    throw new Error(`Invalid SONOFF_CHANNEL="${raw}". Must be an integer between 1 and 4.`);
  }
  return { channel, outlet: channel - 1 };
}

/** Return configured Sonoff device ID. */
export function getSonoffDeviceId() {
  const deviceId = process.env.EWELINK_DEVICE_ID;
  if (!deviceId) {
    throw new Error('EWELINK_DEVICE_ID must be set in server/.env');
  }
  return deviceId.trim();
}

function getAppCredentials() {
  const appId = process.env.EWELINK_APP_ID;
  const appSecret = process.env.EWELINK_APP_SECRET;
  if (!appId || !appSecret) {
    throw new Error('EWELINK_APP_ID and EWELINK_APP_SECRET must be set in server/.env');
  }
  return { appId: appId.trim(), appSecret: appSecret.trim() };
}

function getOrCreateClient(regionOverride) {
  const { appId, appSecret } = getAppCredentials();
  const region = (regionOverride || getSonoffRegion()).toLowerCase();
  if (!client) {
    client = new eWeLink.WebAPI({ appId, appSecret, region });
  } else {
    client.setAuthConfigs(appId, appSecret);
    if (regionOverride && client.region !== region) {
      client.region = region;
      client.setUrl(region);
    }
  }
  return client;
}

async function readSetting(key) {
  try {
    const row = await queryOne('SELECT value FROM system_settings WHERE key = ?', [key]);
    return row?.value ? JSON.parse(row.value) : null;
  } catch {
    return null;
  }
}

async function writeSetting(key, value) {
  try {
    const json = JSON.stringify(value);
    const existing = await queryOne('SELECT key FROM system_settings WHERE key = ?', [key]);
    if (existing) {
      await execute('UPDATE system_settings SET value = ? WHERE key = ?', [json, key]);
    } else {
      await execute('INSERT INTO system_settings (key, value) VALUES (?, ?)', [key, json]);
    }
  } catch {
    // Database may be uninitialized when running standalone CLI scripts.
  }
}

async function loadSavedTokens() {
  const saved = await readSetting(SETTINGS_TOKEN_KEY);
  const envAt = process.env.EWELINK_ACCESS_TOKEN || '';
  const envRt = process.env.EWELINK_REFRESH_TOKEN || '';
  return {
    at: saved?.at || envAt,
    rt: saved?.rt || envRt,
    region: saved?.region || getSonoffRegion(),
    userApiKey: saved?.userApiKey || '',
  };
}

async function persistTokens({ at, rt, region, userApiKey }) {
  await writeSetting(SETTINGS_TOKEN_KEY, {
    at: at || '',
    rt: rt || '',
    region: region || getSonoffRegion(),
    userApiKey: userApiKey || '',
    updatedAt: new Date().toISOString(),
  });
}

function applyTokensToClient(apiClient, tokens) {
  if (tokens.region) {
    apiClient.region = tokens.region;
    apiClient.setUrl(tokens.region);
  }
  if (tokens.at) apiClient.at = tokens.at;
  if (tokens.rt) apiClient.rt = tokens.rt;
  if (tokens.userApiKey) apiClient.userApiKey = tokens.userApiKey;
}

function isAuthErrorResponse(res) {
  if (!res) return false;
  return AUTH_ERROR_CODES.has(Number(res.error)) || AUTH_ERROR_CODES.has(Number(res.status));
}

function assertSuccess(res, actionLabel) {
  if (!res || Number(res.error) !== 0) {
    const code = res?.error !== undefined ? ` (code ${res.error})` : '';
    const msg = res?.msg || res?.message || JSON.stringify(res);
    throw new Error(`eWeLink ${actionLabel} failed${code}: ${msg}`);
  }
  return res;
}

async function loginWithPassword(apiClient) {
  const account = process.env.EWELINK_ACCOUNT?.trim();
  const password = process.env.EWELINK_PASSWORD;
  if (!account || !password) {
    return false;
  }

  const areaCode = process.env.EWELINK_AREA_CODE || '+961';
  let res = await apiClient.user.login({
    account,
    password,
    areaCode,
    lang: 'en',
  });

  // Error 10004 means the account lives in another eWeLink data center.
  if (Number(res?.error) === 10004 && res?.data?.region) {
    const targetRegion = String(res.data.region).toLowerCase();
    apiClient.region = targetRegion;
    apiClient.setUrl(targetRegion);
    res = await apiClient.user.login({
      account,
      password,
      areaCode,
      lang: 'en',
    });
  }

  if (Number(res?.error) !== 0) {
    const msg = res?.msg || res?.message || `error ${res?.error}`;
    throw new Error(
      `eWeLink login failed (${msg}). If your eWeLink developer app uses OAuth2 instead of password login, authorize via OAuth (npm run sonoff:auth --prefix server or /api/admin/sonoff/auth-url).`
    );
  }

  const tokens = {
    at: res.data?.at || apiClient.at,
    rt: res.data?.rt || apiClient.rt,
    region: res.data?.region || apiClient.region || getSonoffRegion(),
    userApiKey: res.data?.user?.apikey || apiClient.userApiKey,
  };
  applyTokensToClient(apiClient, tokens);
  await persistTokens(tokens);
  return true;
}

async function refreshSession(apiClient) {
  if (refreshPromise) return refreshPromise;
  refreshPromise = (async () => {
    const rt = apiClient.rt || (await loadSavedTokens()).rt;
    if (rt) {
      const res = await apiClient.user.refreshToken({ rt });
      if (Number(res?.error) === 0 && res?.data?.at) {
        const tokens = {
          at: res.data.at,
          rt: res.data.rt || rt,
          region: apiClient.region || getSonoffRegion(),
          userApiKey: res.data?.user?.apikey || apiClient.userApiKey,
        };
        applyTokensToClient(apiClient, tokens);
        await persistTokens(tokens);
        return true;
      }
    }
    return loginWithPassword(apiClient);
  })().finally(() => {
    refreshPromise = null;
  });
  return refreshPromise;
}

async function ensureAuthenticated(forceRelogin = false) {
  if (authPromise) return authPromise;
  authPromise = (async () => {
    const apiClient = getOrCreateClient();
    if (!forceRelogin && apiClient.at) {
      return apiClient;
    }

    if (!forceRelogin) {
      const saved = await loadSavedTokens();
      if (saved.at) {
        applyTokensToClient(apiClient, saved);
        return apiClient;
      }
      if (saved.rt) {
        applyTokensToClient(apiClient, saved);
        const refreshed = await refreshSession(apiClient);
        if (refreshed) return apiClient;
      }
    }

    const loggedIn = await loginWithPassword(apiClient);
    if (loggedIn) {
      return apiClient;
    }

    throw new Error(
      'Sonoff/eWeLink is not authenticated. Set EWELINK_ACCOUNT & EWELINK_PASSWORD, or authorize via OAuth2 (/api/admin/sonoff/auth-url or npm run sonoff:auth --prefix server).'
    );
  })().finally(() => {
    authPromise = null;
  });
  return authPromise;
}

async function withAuthRetry(operation) {
  const apiClient = await ensureAuthenticated(false);
  let res;
  try {
    res = await operation(apiClient);
  } catch (err) {
    if (Number(err?.response?.status) === 401) {
      const refreshed = await refreshSession(apiClient);
      if (refreshed) {
        return operation(apiClient);
      }
    }
    throw err;
  }

  if (isAuthErrorResponse(res)) {
    const refreshed = await refreshSession(apiClient);
    if (refreshed) {
      return operation(apiClient);
    }
  }
  return res;
}

/** Turn the configured channel (default 1, outlet 0) on or off on the Sonoff 4CHPROR3. */
export async function setSonoffBreaker(on) {
  const deviceId = getSonoffDeviceId();
  const { outlet } = getSonoffChannel();
  const targetState = on ? 'on' : 'off';

  const res = await withAuthRetry((apiClient) =>
    apiClient.device.setThingStatus({
      type: 1,
      id: deviceId,
      params: {
        switches: [{ switch: targetState, outlet }],
      },
    })
  );

  return assertSuccess(res, `set channel ${outlet + 1} ${targetState}`);
}

/** Read current on/off state of the configured channel. Returns boolean or null. */
export async function getSonoffChannelStatus() {
  const deviceId = getSonoffDeviceId();
  const { outlet } = getSonoffChannel();

  const res = await withAuthRetry((apiClient) =>
    apiClient.device.getThingStatus({
      type: 1,
      id: deviceId,
      params: 'switches',
    })
  );

  assertSuccess(res, 'getThingStatus');
  const switches = res.data?.params?.switches;
  if (!Array.isArray(switches)) return null;
  const match = switches.find((s) => Number(s.outlet) === outlet);
  return match ? match.switch === 'on' : null;
}

/** Poll until the configured Sonoff channel reports ON or timeout expires. */
export async function waitForSonoffSwitchOn(maxWaitMs = 15000, intervalMs = 1000) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    const isChannelOn = await getSonoffChannelStatus();
    if (isChannelOn === true) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
}

async function fetchThingItem(apiClient, deviceId) {
  // itemType 1 = owned device, itemType 2 = shared device
  for (const itemType of [1, 2]) {
    const res = await apiClient.device.getThings({
      thingList: [{ itemType, id: deviceId }],
    });
    if (isAuthErrorResponse(res)) return res;
    if (Number(res?.error) === 0 && res.data?.thingList?.length) {
      return res;
    }
  }
  return { error: 0, data: { thingList: [] } };
}

/** Check whether the configured Sonoff 4CHPROR3 is online in eWeLink Cloud. */
export async function checkSonoffDeviceOnline() {
  const deviceId = getSonoffDeviceId();
  const { channel, outlet } = getSonoffChannel();

  const res = await withAuthRetry((apiClient) => fetchThingItem(apiClient, deviceId));
  assertSuccess(res, 'getThings');

  const entry = res.data?.thingList?.[0];
  const itemData = entry?.itemData;
  if (!itemData) {
    throw new Error(`Device ${deviceId} not found in eWeLink account`);
  }

  const switches = itemData.params?.switches;
  const channelItem = Array.isArray(switches)
    ? switches.find((s) => Number(s.outlet) === outlet)
    : null;

  return {
    deviceId: itemData.deviceid || deviceId,
    online: Boolean(itemData.online),
    name: `${itemData.name || 'Sonoff 4CHPROR3'} (CH${channel})`,
    productModel: itemData.productModel || itemData.extra?.model || '4CHPROR3',
    channel,
    outlet,
    channelOn: channelItem ? channelItem.switch === 'on' : null,
  };
}

/** List all devices in the authenticated eWeLink account (used by CLI inspection). */
export async function fetchSonoffDevices() {
  const things = [];
  let beginIndex = -99999;

  while (true) {
    const res = await withAuthRetry((apiClient) =>
      apiClient.device.getAllThings({ lang: 'en', num: 30, beginIndex })
    );
    assertSuccess(res, 'getAllThings');
    const batch = res.data?.thingList || [];
    things.push(...batch);
    if (batch.length === 0 || things.length >= (res.data?.total || 0)) {
      break;
    }
    beginIndex = batch[batch.length - 1].index;
  }

  return things;
}

/** Generate an eWeLink OAuth2 authorization URL and store CSRF state. */
export async function createSonoffOAuthUrl(redirectUrl) {
  const apiClient = getOrCreateClient();
  const state = crypto.randomBytes(16).toString('hex');
  const stateRecord = { state, redirectUrl, expiresAt: Date.now() + OAUTH_STATE_TTL_MS };
  pendingOAuthState = stateRecord;
  await writeSetting(SETTINGS_OAUTH_STATE_KEY, stateRecord);

  const url = apiClient.oauth.createLoginUrl({
    redirectUrl,
    grantType: 'authorization_code',
    state,
  });

  return { url, state, redirectUrl };
}

/** Exchange an eWeLink OAuth2 authorization code for access + refresh tokens. */
export async function exchangeSonoffOAuthCode({ code, region, state, redirectUrl }) {
  if (!code) {
    throw new Error('Missing OAuth authorization code');
  }

  const stored = pendingOAuthState || (await readSetting(SETTINGS_OAUTH_STATE_KEY));
  if (!stored || stored.state !== state || Date.now() > stored.expiresAt) {
    throw new Error('Invalid or expired OAuth state. Start the Sonoff authorization again.');
  }

  const targetRegion = (region || getSonoffRegion()).toLowerCase();
  const apiClient = getOrCreateClient(targetRegion);
  const effectiveRedirectUrl = redirectUrl || stored.redirectUrl;

  const res = await apiClient.oauth.getToken({
    region: targetRegion,
    redirectUrl: effectiveRedirectUrl,
    code,
    grantType: 'authorization_code',
  });

  assertSuccess(res, 'oauth.getToken');

  const tokens = {
    at: res.data?.accessToken || res.data?.at || '',
    rt: res.data?.refreshToken || res.data?.rt || '',
    region: res.data?.region || targetRegion,
    userApiKey: res.data?.user?.apikey || '',
  };

  if (!tokens.at) {
    throw new Error('eWeLink OAuth did not return an access token');
  }

  applyTokensToClient(apiClient, tokens);
  await persistTokens(tokens);
  pendingOAuthState = null;

  return {
    ok: true,
    region: tokens.region,
    accessToken: tokens.at,
    refreshToken: tokens.rt,
    user: res.data?.user || null,
  };
}
