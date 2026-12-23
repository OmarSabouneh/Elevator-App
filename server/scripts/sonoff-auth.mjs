/**
 * One-time OAuth2 login helper for eWeLink / Sonoff 4CHPROR3.
 * Saves tokens to the database AND prints EWELINK_ACCESS_TOKEN / EWELINK_REFRESH_TOKEN
 * so you can copy them into Render environment variables if needed.
 *
 *   npm run sonoff:auth --prefix server
 */
import http from 'http';
import '../src/loadEnv.js';
import { initDb } from '../src/db/index.js';
import { createSonoffOAuthUrl, exchangeSonoffOAuthCode } from '../src/sonoff.js';

await initDb();

const port = Number(process.env.SONOFF_AUTH_PORT || 3456);
const redirectUrl = process.env.EWELINK_REDIRECT_URL || `http://localhost:${port}/callback`;

const { url } = await createSonoffOAuthUrl(redirectUrl);

console.log('\n1. Make sure your eWeLink Developer app Redirect URL includes:');
console.log(`   ${redirectUrl}`);
console.log('\n2. Open this URL in your browser and sign in with your eWeLink account:\n');
console.log(`   ${url}\n`);
console.log(`Waiting for OAuth callback on ${redirectUrl} …`);

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url || '/', `http://localhost:${port}`);
  if (reqUrl.pathname !== new URL(redirectUrl).pathname) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }

  const code = reqUrl.searchParams.get('code') || '';
  const region = reqUrl.searchParams.get('region') || undefined;
  const state = reqUrl.searchParams.get('state') || '';

  try {
    const result = await exchangeSonoffOAuthCode({ code, region, state, redirectUrl });
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<h2>✅ Sonoff / eWeLink authorized!</h2><p>You can close this tab and return to your terminal.</p>');

    console.log('\n✅ Authorization succeeded! Tokens saved to database.');
    console.log('Region:', result.region);
    console.log('\nIf deploying to Render without sharing this local DB, add these env vars:');
    console.log(`EWELINK_REGION=${result.region}`);
    console.log(`EWELINK_ACCESS_TOKEN=${result.accessToken}`);
    console.log(`EWELINK_REFRESH_TOKEN=${result.refreshToken}\n`);

    server.close();
    process.exit(0);
  } catch (err) {
    res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<h2>❌ Authorization failed</h2><pre>${err.message}</pre>`);
    console.error('OAuth failed:', err.message);
  }
});

server.listen(port);
