/**
 * Inspect eWeLink / Sonoff devices and channels.
 *   npm run sonoff:info --prefix server
 */
import '../src/loadEnv.js';
import { initDb } from '../src/db/index.js';
import { fetchSonoffDevices, getSonoffChannel, getSonoffRegion } from '../src/sonoff.js';

await initDb();

console.log('eWeLink region:', getSonoffRegion());
console.log('Configured EWELINK_DEVICE_ID:', process.env.EWELINK_DEVICE_ID || '(not set yet)');
console.log('Configured SONOFF_CHANNEL:', getSonoffChannel().channel);
console.log('---\n');

try {
  const things = await fetchSonoffDevices();
  const devices = things.filter((t) => t.itemData?.deviceid);

  if (devices.length === 0) {
    console.log('No devices found in this eWeLink account.');
    process.exit(0);
  }

  for (const item of devices) {
    const d = item.itemData;
    console.log(`Name:         ${d.name}`);
    console.log(`Device ID:    ${d.deviceid}`);
    console.log(`Model:        ${d.productModel || d.extra?.model || 'unknown'}`);
    console.log(`Online:       ${Boolean(d.online)}`);
    if (Array.isArray(d.params?.switches)) {
      const channels = d.params.switches
        .map((s) => `CH${Number(s.outlet) + 1}=${s.switch}`)
        .join(', ');
      console.log(`Channels:     ${channels}`);
    } else if (d.params?.switch !== undefined) {
      console.log(`Switch:       ${d.params.switch}`);
    }
    console.log('---');
  }
} catch (err) {
  console.error('Error:', err.message);
  process.exit(1);
}
