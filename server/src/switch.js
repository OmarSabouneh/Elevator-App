/**
 * Controls the breaker/relay that enables elevator access.
 * SWITCH_TYPE: mock | http | shelly | tuya | sonoff (or ewelink)
 *
 * Breaker state (indefinite mode, isOn) is persisted to the database
 * so it survives server restarts (e.g. Render free-tier spin-down).
 */

import { queryOne, execute } from './db/index.js';

const SWITCH_TYPE = process.env.SWITCH_TYPE || 'mock';
const PULSE_MS = Number(process.env.ELEVATOR_PULSE_MS || 60000);
const VERIFY_TIMEOUT_MS = Number(process.env.ELEVATOR_VERIFY_TIMEOUT_MS || 15000);

let offTimer = null;
let indefiniteTimer = null;
let indefiniteMode = false;
let indefiniteUntil = null;
let isOn = false;
let activeUntil = null;

export function getPulseMs() {
  return PULSE_MS;
}

function clearIndefiniteTimer() {
  if (indefiniteTimer) {
    clearTimeout(indefiniteTimer);
    indefiniteTimer = null;
  }
}

function scheduleIndefiniteTurnOff(delayMs) {
  clearIndefiniteTimer();
  indefiniteTimer = setTimeout(async () => {
    indefiniteTimer = null;
    indefiniteMode = false;
    indefiniteUntil = null;
    try {
      await turnSwitchOff();
    } catch (err) {
      console.error('[switch] timed indefinite auto-off failed:', err.message);
      await persistState();
    }
  }, delayMs);
}

async function persistState() {
  try {
    const untilIso = indefiniteUntil ? new Date(indefiniteUntil).toISOString() : null;
    await execute(
      'UPDATE switch_state SET indefinite = ?, is_on = ?, indefinite_until = ? WHERE id = 1',
      [indefiniteMode ? 1 : 0, isOn ? 1 : 0, untilIso]
    );
  } catch (err) {
    console.error('[switch] failed to persist state:', err.message);
  }
}

export async function restoreSwitchState() {
  try {
    const row = await queryOne('SELECT indefinite, is_on, indefinite_until FROM switch_state WHERE id = 1');
    if (!row) return;

    const wasIndefinite = Boolean(row.indefinite);
    const wasOn = Boolean(row.is_on);
    const parsedUntil = row.indefinite_until ? new Date(row.indefinite_until).getTime() : null;
    const validUntil = parsedUntil && Number.isFinite(parsedUntil) ? parsedUntil : null;

    if (wasIndefinite && validUntil !== null) {
      const remainingMs = validUntil - Date.now();
      if (remainingMs > 0) {
        indefiniteMode = true;
        indefiniteUntil = validUntil;
        scheduleIndefiniteTurnOff(remainingMs);
        console.log(`[switch] restoring timed indefinite mode ON (${Math.ceil(remainingMs / 60000)}m remaining)`);
        try {
          await turnSwitchOn();
        } catch (err) {
          console.error('[switch] failed to restore timed breaker ON:', err.message);
        }
      } else {
        console.log('[switch] timed indefinite mode expired while offline; turning breaker OFF');
        indefiniteMode = false;
        indefiniteUntil = null;
        try {
          await turnSwitchOff();
        } catch (err) {
          console.error('[switch] failed to turn off expired timed breaker:', err.message);
          await persistState();
        }
      }
      return;
    }

    indefiniteMode = wasIndefinite;
    indefiniteUntil = null;

    if (wasIndefinite) {
      console.log('[switch] restoring indefinite mode ON from persisted state');
      try {
        await turnSwitchOn();
      } catch (err) {
        console.error('[switch] failed to restore breaker ON:', err.message);
      }
    } else if (wasOn) {
      console.log('[switch] clearing orphaned ON state (timer was lost on restart)');
      try {
        await turnSwitchOff();
      } catch (err) {
        console.error('[switch] failed to turn off orphaned breaker:', err.message);
      }
      await persistState();
    }
  } catch (err) {
    console.error('[switch] failed to restore state:', err.message);
  }
}

async function fetchSwitch(url, method = 'GET') {
  const res = await fetch(url, { method, signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`Switch request failed: ${res.status}`);
  return res;
}

export async function turnSwitchOn() {
  switch (SWITCH_TYPE) {
    case 'mock':
      console.log('[switch] MOCK ON');
      isOn = true;
      await persistState();
      return { ok: true, mode: 'mock' };
    case 'http': {
      const url = process.env.SWITCH_ON_URL;
      if (!url) throw new Error('SWITCH_ON_URL not configured');
      await fetchSwitch(url);
      isOn = true;
      await persistState();
      return { ok: true, mode: 'http' };
    }
    case 'shelly': {
      const host = process.env.SHELLY_HOST;
      const relayId = process.env.SHELLY_RELAY_ID || '0';
      if (!host) throw new Error('SHELLY_HOST not configured');
      await fetchSwitch(`${host.replace(/\/$/, '')}/relay/${relayId}?turn=on`);
      isOn = true;
      await persistState();
      return { ok: true, mode: 'shelly' };
    }
    case 'tuya': {
      const { setTuyaBreaker } = await import('./tuya.js');
      await setTuyaBreaker(true);
      isOn = true;
      await persistState();
      return { ok: true, mode: 'tuya' };
    }
    case 'sonoff':
    case 'ewelink': {
      const { setSonoffBreaker } = await import('./sonoff.js');
      await setSonoffBreaker(true);
      isOn = true;
      await persistState();
      return { ok: true, mode: SWITCH_TYPE };
    }
    default:
      throw new Error(`Unknown SWITCH_TYPE: ${SWITCH_TYPE}`);
  }
}

export async function turnSwitchOff() {
  activeUntil = null;
  switch (SWITCH_TYPE) {
    case 'mock':
      console.log('[switch] MOCK OFF');
      isOn = false;
      await persistState();
      return { ok: true, mode: 'mock' };
    case 'http': {
      const url = process.env.SWITCH_OFF_URL;
      if (!url) throw new Error('SWITCH_OFF_URL not configured');
      await fetchSwitch(url);
      isOn = false;
      await persistState();
      return { ok: true, mode: 'http' };
    }
    case 'shelly': {
      const host = process.env.SHELLY_HOST;
      const relayId = process.env.SHELLY_RELAY_ID || '0';
      if (!host) throw new Error('SHELLY_HOST not configured');
      await fetchSwitch(`${host.replace(/\/$/, '')}/relay/${relayId}?turn=off`);
      isOn = false;
      await persistState();
      return { ok: true, mode: 'shelly' };
    }
    case 'tuya': {
      const { setTuyaBreaker } = await import('./tuya.js');
      await setTuyaBreaker(false);
      isOn = false;
      await persistState();
      return { ok: true, mode: 'tuya' };
    }
    case 'sonoff':
    case 'ewelink': {
      const { setSonoffBreaker } = await import('./sonoff.js');
      await setSonoffBreaker(false);
      isOn = false;
      await persistState();
      return { ok: true, mode: SWITCH_TYPE };
    }
    default:
      throw new Error(`Unknown SWITCH_TYPE: ${SWITCH_TYPE}`);
  }
}

async function verifyBreakerIsOn() {
  switch (SWITCH_TYPE) {
    case 'tuya': {
      const { waitForTuyaSwitchOn } = await import('./tuya.js');
      return waitForTuyaSwitchOn(VERIFY_TIMEOUT_MS);
    }
    case 'sonoff':
    case 'ewelink': {
      const { waitForSonoffSwitchOn } = await import('./sonoff.js');
      return waitForSonoffSwitchOn(VERIFY_TIMEOUT_MS);
    }
    case 'mock':
      return true;
    default:
      return true;
  }
}

function scheduleTurnOff(delayMs) {
  if (indefiniteMode) {
    return;
  }
  if (offTimer) clearTimeout(offTimer);
  offTimer = setTimeout(async () => {
    offTimer = null;
    try {
      activeUntil = null;
      await turnSwitchOff();
    } catch (err) {
      console.error('[switch] auto off failed:', err.message);
    }
  }, delayMs);
}

/**
 * Turn breaker on, verify it responded, return immediately with timer end.
 * Turns off automatically after ELEVATOR_PULSE_MS (background).
 */
export async function enableElevatorAccess() {
  await turnSwitchOn();

  const verified = await verifyBreakerIsOn();
  if (!verified) {
    try {
      await turnSwitchOff();
    } catch {
      /* ignore */
    }
    throw new Error(`Breaker did not turn on. Check that the device is online (${SWITCH_TYPE}).`);
  }

  const pulseMs = PULSE_MS;
  if (!indefiniteMode) {
    activeUntil = Date.now() + pulseMs;
    scheduleTurnOff(pulseMs);
  } else {
    activeUntil = null;
  }

  return {
    pulseMs,
    activeUntil,
    indefinite: indefiniteMode,
    indefiniteUntil: getIndefiniteUntil(),
    verified: true,
  };
}

/** @deprecated Use enableElevatorAccess — blocks for full pulse duration */
export async function pulseElevatorAccess() {
  const result = await enableElevatorAccess();
  await new Promise((r) => setTimeout(r, result.pulseMs));
  return { pulseMs: result.pulseMs };
}

export async function setIndefiniteMode(on, durationMinutes = null) {
  const enable = Boolean(on);
  clearIndefiniteTimer();
  activeUntil = null;

  if (enable) {
    if (offTimer) {
      clearTimeout(offTimer);
      offTimer = null;
    }
    indefiniteMode = true;

    if (durationMinutes !== null && durationMinutes !== undefined && durationMinutes !== '') {
      const mins = Number(durationMinutes);
      if (!Number.isFinite(mins) || mins <= 0 || mins > 24 * 60) {
        throw new Error('Timer duration must be between 1 minute and 24 hours');
      }
      const delayMs = Math.round(mins * 60 * 1000);
      indefiniteUntil = Date.now() + delayMs;
      scheduleIndefiniteTurnOff(delayMs);
    } else {
      indefiniteUntil = null;
    }
  } else {
    indefiniteMode = false;
    indefiniteUntil = null;
  }

  await persistState();
  return indefiniteMode;
}

export function isIndefiniteMode() {
  return indefiniteMode;
}

export function getIndefiniteUntil() {
  return indefiniteMode ? indefiniteUntil : null;
}

export function getSwitchState() {
  return {
    isOn,
    indefinite: indefiniteMode,
    indefiniteUntil: indefiniteMode ? indefiniteUntil : null,
    activeUntil,
  };
}

let mockSwitchOnline = true;

export function setMockSwitchOnline(isOnline) {
  mockSwitchOnline = Boolean(isOnline);
  return mockSwitchOnline;
}

export function getSwitchType() {
  return SWITCH_TYPE;
}

export async function checkSwitchAvailability() {
  switch (SWITCH_TYPE) {
    case 'tuya': {
      try {
        const { checkTuyaDeviceOnline } = await import('./tuya.js');
        const info = await checkTuyaDeviceOnline();
        return {
          online: info.online,
          switchType: 'tuya',
          deviceId: info.deviceId,
          deviceName: info.name,
          ip: info.ip,
          lastReported: info.updateTime ? new Date(info.updateTime * 1000).toISOString() : null,
          checkedAt: new Date().toISOString(),
        };
      } catch (err) {
        return {
          online: false,
          switchType: 'tuya',
          error: err.message,
          checkedAt: new Date().toISOString(),
        };
      }
    }
    case 'sonoff':
    case 'ewelink': {
      try {
        const { checkSonoffDeviceOnline } = await import('./sonoff.js');
        const info = await checkSonoffDeviceOnline();
        return {
          online: info.online,
          switchType: SWITCH_TYPE,
          deviceId: info.deviceId,
          deviceName: info.name,
          productModel: info.productModel,
          channel: info.channel,
          channelOn: info.channelOn,
          checkedAt: new Date().toISOString(),
        };
      } catch (err) {
        return {
          online: false,
          switchType: SWITCH_TYPE,
          error: err.message,
          checkedAt: new Date().toISOString(),
        };
      }
    }
    case 'shelly': {
      const host = process.env.SHELLY_HOST;
      if (!host) {
        return {
          online: false,
          switchType: 'shelly',
          error: 'SHELLY_HOST not configured',
          checkedAt: new Date().toISOString(),
        };
      }
      try {
        const res = await fetch(`${host.replace(/\/$/, '')}/status`, { signal: AbortSignal.timeout(6000) });
        return {
          online: res.ok,
          switchType: 'shelly',
          status: res.status,
          checkedAt: new Date().toISOString(),
        };
      } catch (err) {
        return {
          online: false,
          switchType: 'shelly',
          error: err.message,
          checkedAt: new Date().toISOString(),
        };
      }
    }
    case 'http': {
      const url = process.env.SWITCH_ON_URL;
      if (!url) {
        return {
          online: false,
          switchType: 'http',
          error: 'SWITCH_ON_URL not configured',
          checkedAt: new Date().toISOString(),
        };
      }
      try {
        const res = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(6000) });
        return {
          online: res.ok,
          switchType: 'http',
          status: res.status,
          checkedAt: new Date().toISOString(),
        };
      } catch (err) {
        return {
          online: false,
          switchType: 'http',
          error: err.message,
          checkedAt: new Date().toISOString(),
        };
      }
    }
    case 'mock': {
      const isOnline = mockSwitchOnline !== undefined ? mockSwitchOnline : (process.env.MOCK_SWITCH_ONLINE !== 'false');
      return {
        online: isOnline,
        switchType: 'mock',
        checkedAt: new Date().toISOString(),
      };
    }
    default:
      return {
        online: false,
        switchType: SWITCH_TYPE,
        error: `Unknown SWITCH_TYPE: ${SWITCH_TYPE}`,
        checkedAt: new Date().toISOString(),
      };
  }
}

