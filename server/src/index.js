import './loadEnv.js';
import express from 'express';
import bcrypt from 'bcryptjs';
import { createCorsMiddleware } from './cors.js';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import {
  initDb,
  queryOne,
  queryAll,
  execute,
  getDbDriver,
  pingDb,
  getLastPingInfo,
  startDatabaseKeepAlive,
  cleanupOldLogs,
} from './db/index.js';
import {
  signToken,
  authMiddleware,
  adminMiddleware,
  normalizePhone,
  hasActiveAccess,
} from './auth.js';
import {
  enableElevatorAccess,
  getPulseMs,
  turnSwitchOn,
  turnSwitchOff,
  setIndefiniteMode,
  isIndefiniteMode,
  getIndefiniteUntil,
  getSwitchState,
  restoreSwitchState,
  setMockSwitchOnline,
} from './switch.js';
import {
  initNotifications,
  getVapidPublicKey,
  saveSubscription,
  removeSubscription,
  sendTestPushToUser,
  getPushSubscriberCount,
} from './notifications.js';
import {
  startSwitchMonitor,
  runSwitchCheck,
  getSwitchMonitorStatus,
} from './switchMonitor.js';
import {
  createSonoffOAuthUrl,
  exchangeSonoffOAuthCode,
} from './sonoff.js';

const app = express();
const PORT = process.env.PORT || 3001;
const SUBSCRIPTION_DAYS = Number(process.env.SUBSCRIPTION_DAYS || 31);

app.use(createCorsMiddleware());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

async function getUserById(id) {
  return queryOne('SELECT * FROM users WHERE id = ?', [id]);
}

async function logTurnOn(userId, action = 'elevator_call') {
  try {
    const iso = new Date().toISOString();
    await execute('INSERT INTO access_logs (user_id, action, created_at) VALUES (?, ?, ?)', [
      userId,
      action,
      iso,
    ]);
    cleanupOldLogs(60).catch(() => {});
  } catch (err) {
    console.error('[access_logs] failed to record log:', err.message);
  }
}

function publicUser(row) {
  return {
    id: row.id,
    phone: row.phone,
    email: row.email,
    firstName: row.first_name,
    lastName: row.last_name,
    role: row.role,
    accessExpiresAt: row.access_expires_at,
    hasAccess: hasActiveAccess(row),
    createdAt: row.created_at,
  };
}

async function extendAccess(userId, days = SUBSCRIPTION_DAYS) {
  const user = await getUserById(userId);
  const base = user.access_expires_at && new Date(user.access_expires_at) > new Date()
    ? new Date(user.access_expires_at)
    : new Date();
  base.setDate(base.getDate() + days);
  const expires = base.toISOString();
  await execute('UPDATE users SET access_expires_at = ? WHERE id = ?', [expires, userId]);
  return expires;
}

async function ensureAdmin() {
  const phone = process.env.ADMIN_PHONE;
  const password = process.env.ADMIN_PASSWORD;
  if (!phone || !password) return;

  const normalized = normalizePhone(phone);
  const hash = bcrypt.hashSync(password, 10);
  const email = `admin@${normalized.replace(/\D/g, '')}.local`;
  const existing = await queryOne('SELECT id FROM users WHERE phone = ?', [normalized]);

  if (existing) {
    const forever = new Date('9999-12-31T23:59:59Z').toISOString();
    await execute(
      `UPDATE users SET password_hash = ?, role = 'admin', email = ?, first_name = 'Building', last_name = 'Admin', access_expires_at = ? WHERE id = ?`,
      [hash, email, forever, existing.id]
    );
    console.log(`Admin account synced for ${normalized}`);
    return;
  }

  const forever = new Date('9999-12-31T23:59:59Z').toISOString();
  await execute(
    `INSERT INTO users (phone, password_hash, role, email, first_name, last_name, access_expires_at)
     VALUES (?, ?, 'admin', ?, 'Building', 'Admin', ?)`,
    [normalized, hash, email, forever]
  );
  console.log(`Admin user created for ${normalized}`);
}

async function migratePhoneNumbers() {
  const users = await queryAll('SELECT id, phone FROM users');
  for (const u of users) {
    const normalized = normalizePhone(u.phone);
    if (!normalized || normalized === u.phone) continue;
    try {
      await execute('UPDATE users SET phone = ? WHERE id = ?', [normalized, u.id]);
    } catch {
      /* duplicate after normalize */
    }
  }
}

function parsePhoneInput(phone) {
  const normalized = normalizePhone(phone);
  if (!normalized || !/^\+961\d{7,8}$/.test(normalized)) {
    return { error: 'Enter a valid Lebanese mobile number (e.g. 81464733 or +96181464733)' };
  }
  return { normalized };
}

// --- Auth ---

app.post('/api/auth/login', async (req, res) => {
  try {
    const { phone, password } = req.body;
    if (!phone || !password) {
      return res.status(400).json({ error: 'Phone and password required' });
    }

    const parsed = parsePhoneInput(phone);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const { normalized } = parsed;

    const user = await queryOne('SELECT * FROM users WHERE phone = ?', [normalized]);
    if (!user || !bcrypt.compareSync(password, user.password_hash)) {
      return res.status(401).json({ error: 'Invalid phone or password' });
    }

    const token = signToken(user);
    res.json({ token, user: publicUser(user) });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ error: 'Login failed' });
  }
});

app.get('/api/me', authMiddleware, async (req, res) => {
  try {
    const user = await getUserById(req.user.sub);
    if (!user) return res.status(404).json({ error: 'User not found' });
    res.json({ user: publicUser(user) });
  } catch (err) {
    res.status(500).json({ error: 'Request failed' });
  }
});

// --- Elevator / switch ---

app.post('/api/elevator/call', authMiddleware, async (req, res) => {
  const user = await getUserById(req.user.sub);
  if (!hasActiveAccess(user)) {
    return res.status(403).json({
      error: 'No active subscription',
      message: 'Ask the building admin to activate your subscription',
    });
  }

  try {
    const result = await enableElevatorAccess();
    await logTurnOn(user.id, 'elevator_call');
    const indefinite = result.indefinite;
    const minutes = Math.round(result.pulseMs / 60000);
    const durationLabel =
      result.pulseMs % 60000 === 0 && minutes > 0
        ? `${minutes} minute${minutes === 1 ? '' : 's'}`
        : `${Math.round(result.pulseMs / 1000)} seconds`;
    res.json({
      ok: true,
      verified: result.verified,
      message: indefinite
        ? (result.indefiniteUntil ? 'Breaker is on (admin timer active).' : 'Breaker is on indefinitely.')
        : `Breaker is on for ${durationLabel}.`,
      pulseMs: result.pulseMs,
      activeUntil: result.activeUntil,
      indefinite,
      indefiniteUntil: result.indefiniteUntil ?? null,
    });
  } catch (err) {
    console.error('Switch error:', err);
    res.status(500).json({ error: 'Could not reach WiFi switch', detail: err.message });
  }
});

app.post('/api/switch/on', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    await turnSwitchOn();
    await logTurnOn(req.user.sub, 'switch_on');
    res.json({ ok: true, state: 'on' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/switch/off', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    await turnSwitchOff();
    res.json({ ok: true, state: 'off' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/switch/state', authMiddleware, adminMiddleware, (_req, res) => {
  try {
    const state = getSwitchState();
    res.json({ ok: true, state });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/switch/indefinite', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { on, durationMinutes } = req.body;
    const enable = Boolean(on);
    if (enable) {
      let parsedDuration = null;
      if (durationMinutes !== undefined && durationMinutes !== null && durationMinutes !== '') {
        parsedDuration = Number(durationMinutes);
        if (!Number.isFinite(parsedDuration) || parsedDuration <= 0 || parsedDuration > 24 * 60) {
          return res.status(400).json({ error: 'Timer duration must be between 1 and 1440 minutes' });
        }
      }
      await turnSwitchOn();
      await setIndefiniteMode(true, parsedDuration);
      await logTurnOn(req.user.sub, 'switch_indefinite_on');
      const state = getSwitchState();
      res.json({
        ok: true,
        indefinite: true,
        state: 'on',
        indefiniteUntil: state.indefiniteUntil,
        durationMinutes: parsedDuration,
      });
    } else {
      await setIndefiniteMode(false);
      await turnSwitchOff();
      res.json({ ok: true, indefinite: false, state: 'off', indefiniteUntil: null });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Switch Availability & Monitoring ---

app.get('/api/switch/availability', authMiddleware, adminMiddleware, async (_req, res) => {
  try {
    const monitor = getSwitchMonitorStatus();
    const subscriberCount = await getPushSubscriberCount();
    res.json({ ok: true, ...monitor, subscriberCount });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/switch/check-now', authMiddleware, adminMiddleware, async (_req, res) => {
  try {
    const checkResult = await runSwitchCheck(true);
    const subscriberCount = await getPushSubscriberCount();
    res.json({ ok: true, result: checkResult, subscriberCount });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/switch/mock-online', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { online } = req.body;
    setMockSwitchOnline(Boolean(online));
    const checkResult = await runSwitchCheck(true);
    res.json({ ok: true, simulatedOnline: Boolean(online), result: checkResult });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Sonoff / eWeLink OAuth2 (optional if password login is disabled on app) ---

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getSonoffRedirectUrl(req) {
  if (process.env.EWELINK_REDIRECT_URL) {
    return process.env.EWELINK_REDIRECT_URL.trim();
  }
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
  const host = (req.headers['x-forwarded-host'] || req.get('host') || `localhost:${PORT}`).split(',')[0].trim();
  return `${proto}://${host}/api/sonoff/oauth/callback`;
}

app.get('/api/admin/sonoff/auth-url', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const redirectUrl = getSonoffRedirectUrl(req);
    const result = await createSonoffOAuthUrl(redirectUrl);
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/sonoff/oauth/callback', async (req, res) => {
  const { code, region, state } = req.query;
  try {
    const result = await exchangeSonoffOAuthCode({
      code: typeof code === 'string' ? code : '',
      region: typeof region === 'string' ? region : undefined,
      state: typeof state === 'string' ? state : '',
      redirectUrl: getSonoffRedirectUrl(req),
    });
    res.type('html').send(
      `<!DOCTYPE html><html><body style="font-family:system-ui;max-width:520px;margin:3rem auto;padding:1rem">` +
        `<h2>✅ Sonoff / eWeLink Connected</h2>` +
        `<p>Region: <strong>${escapeHtml(result.region)}</strong></p>` +
        `<p>Tokens are saved in the database. You can close this window and test the switch from the Admin Switch page.</p>` +
        `</body></html>`
    );
  } catch (err) {
    res.status(400).type('html').send(
      `<!DOCTYPE html><html><body style="font-family:system-ui;max-width:520px;margin:3rem auto;padding:1rem">` +
        `<h2>❌ Sonoff Authorization Failed</h2>` +
        `<p>${escapeHtml(err.message)}</p>` +
        `</body></html>`
    );
  }
});

// --- Push Notifications ---

app.get('/api/notifications/vapid-public-key', (_req, res) => {
  const key = getVapidPublicKey();
  if (!key) return res.status(503).json({ error: 'Push service not ready yet' });
  res.json({ ok: true, publicKey: key });
});

app.post('/api/notifications/subscribe', authMiddleware, async (req, res) => {
  try {
    const { subscription } = req.body;
    if (!subscription) {
      return res.status(400).json({ error: 'subscription payload is required' });
    }
    const userAgent = req.headers['user-agent'] || '';
    const result = await saveSubscription(req.user.sub, subscription, userAgent);
    res.json({ ok: true, ...result });
  } catch (err) {
    console.error('Subscription error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/notifications/unsubscribe', authMiddleware, async (req, res) => {
  try {
    const { endpoint } = req.body;
    if (!endpoint) return res.status(400).json({ error: 'endpoint is required' });
    await removeSubscription(endpoint);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/notifications/test', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const result = await sendTestPushToUser(req.user.sub);
    res.json({ ok: true, message: 'Test notification sent successfully', ...result });
  } catch (err) {
    console.error('Test push error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/admin/users', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const rows = await queryAll(
      `SELECT * FROM users WHERE role != 'admin' ORDER BY last_name ASC, phone ASC`
    );
    res.json({ users: rows.map(publicUser), subscriptionDays: SUBSCRIPTION_DAYS });
  } catch (err) {
    res.status(500).json({ error: 'Request failed' });
  }
});

app.get('/api/admin/logs', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { from, to, userId, action } = req.query;
    const isPg = getDbDriver() === 'postgres';

    let query = `
      SELECT 
        l.id,
        l.user_id,
        l.action,
        l.created_at,
        u.phone,
        u.first_name,
        u.last_name,
        u.role
      FROM access_logs l
      LEFT JOIN users u ON u.id = l.user_id
      WHERE 1=1
    `;
    const params = [];

    if (action) {
      query += ' AND l.action = ?';
      params.push(action);
    } else {
      query += ` AND l.action IN ('elevator_call', 'switch_on', 'switch_indefinite_on', 'switch_offline', 'switch_online')`;
    }

    if (userId && userId !== 'all') {
      query += ' AND l.user_id = ?';
      params.push(Number(userId));
    }

    if (from) {
      if (isPg) {
        query += ' AND l.created_at >= ?';
      } else {
        query += ' AND datetime(l.created_at) >= datetime(?)';
      }
      params.push(from);
    }

    if (to) {
      if (isPg) {
        query += ' AND l.created_at <= ?';
      } else {
        query += ' AND datetime(l.created_at) <= datetime(?)';
      }
      params.push(to);
    }

    query += ' ORDER BY l.created_at DESC LIMIT 1000';

    const rows = await queryAll(query, params);

    const logs = rows.map((r) => {
      let iso = r.created_at;
      if (r.created_at instanceof Date) {
        iso = r.created_at.toISOString();
      } else if (typeof r.created_at === 'string') {
        if (!r.created_at.includes('T')) {
          iso = new Date(r.created_at.replace(' ', 'T') + 'Z').toISOString();
        } else {
          iso = new Date(r.created_at).toISOString();
        }
      }

      return {
        id: r.id,
        userId: r.user_id,
        action: r.action,
        createdAt: iso,
        user: {
          id: r.user_id,
          phone: r.phone || '',
          firstName: r.first_name || '',
          lastName: r.last_name || '',
          role: r.role || 'user',
        },
      };
    });

    res.json({ logs });
  } catch (err) {
    console.error('Error fetching admin logs:', err);
    res.status(500).json({ error: 'Failed to fetch access logs' });
  }
});

app.post('/api/admin/users', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { phone, password, lastName } = req.body;
    if (!phone || !password || password.length < 6) {
      return res.status(400).json({ error: 'Phone and password (min 6 chars) required' });
    }
    if (!lastName?.trim()) {
      return res.status(400).json({ error: 'Last name is required' });
    }

    const parsed = parsePhoneInput(phone);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const { normalized } = parsed;

    const existing = await queryOne('SELECT id FROM users WHERE phone = ?', [normalized]);
    if (existing) return res.status(409).json({ error: 'Phone number already registered' });

    const hash = bcrypt.hashSync(password, 10);
    const result = await execute(
      `INSERT INTO users (phone, password_hash, last_name)
       VALUES (?, ?, ?)`,
      [normalized, hash, lastName.trim()]
    );

    const user = await getUserById(result.insertId);
    res.status(201).json({ ok: true, user: publicUser(user) });
  } catch (err) {
    console.error('Create user error:', err);
    res.status(500).json({ error: 'Failed to create user' });
  }
});

app.post('/api/admin/users/:id/activate', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const target = await getUserById(Number(req.params.id));
    if (!target || target.role === 'admin') {
      return res.status(404).json({ error: 'User not found' });
    }
    const expires = await extendAccess(target.id, SUBSCRIPTION_DAYS);
    res.json({ ok: true, accessExpiresAt: expires, days: SUBSCRIPTION_DAYS });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/users/:id/permanent', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const target = await getUserById(Number(req.params.id));
    if (!target || target.role === 'admin') {
      return res.status(404).json({ error: 'User not found' });
    }
    const forever = new Date('9999-12-31T23:59:59Z').toISOString();
    await execute('UPDATE users SET access_expires_at = ? WHERE id = ?', [forever, target.id]);
    res.json({ ok: true, accessExpiresAt: forever, permanent: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Make the admin's own subscription permanent
app.post('/api/admin/me/permanent', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const me = await getUserById(req.user.sub);
    if (!me || me.role !== 'admin') return res.status(404).json({ error: 'Admin not found' });
    const forever = new Date('9999-12-31T23:59:59Z').toISOString();
    await execute('UPDATE users SET access_expires_at = ? WHERE id = ?', [forever, me.id]);
    res.json({ ok: true, accessExpiresAt: forever, permanent: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/users/:id/password', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const target = await getUserById(Number(req.params.id));
    if (!target || target.role === 'admin') {
      return res.status(404).json({ error: 'User not found' });
    }
    const { password } = req.body;
    if (!password || password.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }
    const hash = bcrypt.hashSync(password, 10);
    await execute('UPDATE users SET password_hash = ? WHERE id = ?', [hash, target.id]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/admin/users/:id', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const target = await getUserById(Number(req.params.id));
    if (!target || target.role === 'admin') {
      return res.status(404).json({ error: 'User not found' });
    }
    await execute('DELETE FROM access_logs WHERE user_id = ?', [target.id]);
    await execute('DELETE FROM payments WHERE user_id = ?', [target.id]);
    await execute('DELETE FROM users WHERE id = ?', [target.id]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/users/:id/subscription', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const target = await getUserById(Number(req.params.id));
    if (!target || target.role === 'admin') {
      return res.status(404).json({ error: 'User not found' });
    }
    const { days } = req.body;
    if (days === undefined || days === null || isNaN(days)) {
      return res.status(400).json({ error: 'Days is required' });
    }
    const numDays = Number(days);
    if (numDays < 0 || !Number.isInteger(numDays)) {
      return res.status(400).json({ error: 'Days must be a non-negative integer' });
    }

    if (numDays === 0) {
      await execute('UPDATE users SET access_expires_at = NULL WHERE id = ?', [target.id]);
      res.json({ ok: true, accessExpiresAt: null, days: 0 });
    } else {
      const base = new Date();
      base.setDate(base.getDate() + numDays);
      const expires = base.toISOString();
      await execute('UPDATE users SET access_expires_at = ? WHERE id = ?', [expires, target.id]);
      res.json({ ok: true, accessExpiresAt: expires, days: numDays });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/elevator/config', (_req, res) => {
  res.json({
    pulseMs: getPulseMs(),
    indefinite: isIndefiniteMode(),
    indefiniteUntil: getIndefiniteUntil(),
  });
});

app.all(['/api/ping-db', '/api/db/ping'], async (_req, res) => {
  const result = await pingDb();
  res.json({
    ok: result.ok,
    message: result.ok ? 'Database pinged successfully' : 'Database ping failed',
    database: result.driver,
    timestamp: result.timestamp,
    error: result.error || null,
  });
});

app.get('/api/health', (_req, res) => {
  const pingInfo = getLastPingInfo();
  res.json({
    ok: true,
    database: getDbDriver(),
    switchType: process.env.SWITCH_TYPE || 'mock',
    elevatorPulseMs: getPulseMs(),
    tuyaConfigured: Boolean(
      process.env.TUYA_ACCESS_ID && process.env.TUYA_ACCESS_SECRET && process.env.TUYA_DEVICE_ID
    ),
    sonoffConfigured: Boolean(
      process.env.EWELINK_APP_ID && process.env.EWELINK_APP_SECRET && process.env.EWELINK_DEVICE_ID
    ),
    sonoffChannel: Number(process.env.SONOFF_CHANNEL || 1),
    subscriptionDays: SUBSCRIPTION_DAYS,
    lastDbPing: pingInfo.lastPingTime,
    lastDbPingStatus: pingInfo.lastPingStatus,
  });
});

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const clientDist = path.join(__dirname, '..', '..', 'client', 'dist');
const clientUrl = process.env.CLIENT_URL || 'http://localhost:5173';

if (fs.existsSync(path.join(clientDist, 'index.html'))) {
  app.use(express.static(clientDist));
  app.get(/^(?!\/api).*/, (_req, res) => {
    res.sendFile(path.join(clientDist, 'index.html'));
  });
} else {
  app.get('/', (_req, res) => res.redirect(clientUrl));
  app.get(/^(?!\/api).*/, (_req, res) => {
    res.type('html').send(
      `<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${clientUrl}"></head><body><p>Open the app at <a href="${clientUrl}">${clientUrl}</a> (not port ${PORT}).</p></body></html>`
    );
  });
}

async function start() {
  await initDb();
  startDatabaseKeepAlive();
  await initNotifications();
  startSwitchMonitor();
  await ensureAdmin();
  await migratePhoneNumbers();
  await restoreSwitchState();
  await cleanupOldLogs(60);

  app.listen(PORT, () => {
    console.log(`Elevator API running on http://localhost:${PORT}`);
    if (!fs.existsSync(path.join(clientDist, 'index.html'))) {
      console.log(`Web app (dev): ${clientUrl}`);
    }
  });
}

start().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
