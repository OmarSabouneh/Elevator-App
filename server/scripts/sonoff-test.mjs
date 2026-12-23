/**
 * Pulse configured Sonoff 4CHPROR3 channel ON then OFF.
 *   npm run sonoff:test --prefix server
 */
import '../src/loadEnv.js';
import { initDb } from '../src/db/index.js';
import {
  setSonoffBreaker,
  getSonoffChannel,
  getSonoffDeviceId,
  waitForSonoffSwitchOn,
} from '../src/sonoff.js';

await initDb();

const ms = Number(process.env.ELEVATOR_PULSE_MS || 60000);
const { channel, outlet } = getSonoffChannel();
const deviceId = getSonoffDeviceId();

console.log(`Testing Sonoff device "${deviceId}" Channel ${channel} (outlet ${outlet})`);
console.log('Turning channel ON…');
try {
  await setSonoffBreaker(true);
  const verified = await waitForSonoffSwitchOn(15000, 1000);
  console.log(verified ? 'Verified channel is ON.' : 'Warning: ON command sent, but status did not confirm ON within 15s.');
} catch (err) {
  console.error('ON failed:', err.message);
  process.exit(1);
}

console.log(`Waiting ${ms}ms…`);
await new Promise((r) => setTimeout(r, ms));

console.log('Turning channel OFF…');
try {
  await setSonoffBreaker(false);
} catch (err) {
  console.error('OFF failed:', err.message);
  process.exit(1);
}
console.log('Done.');
