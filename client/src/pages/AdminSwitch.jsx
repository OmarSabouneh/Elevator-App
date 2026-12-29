import { useState, useEffect, useCallback, useRef } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import AdminNav from '../components/AdminNav';
import {
  isPushSupported,
  getNotificationPermission,
  getExistingSubscription,
  subscribeToPush,
  unsubscribeFromPush,
} from '../pushManager';

const TIMER_OPTIONS = [
  { minutes: 15, shortLabel: '15m', label: '15 min' },
  { minutes: 30, shortLabel: '30m', label: '30 min' },
  { minutes: 60, shortLabel: '1h', label: '1 hr' },
  { minutes: 120, shortLabel: '2h', label: '2 hrs' },
  { minutes: 180, shortLabel: '3h', label: '3 hrs' },
  { minutes: 240, shortLabel: '4h', label: '4 hrs' },
  { minutes: 300, shortLabel: '5h', label: '5 hrs' },
  { minutes: 360, shortLabel: '6h', label: '6 hrs' },
  { minutes: 420, shortLabel: '7h', label: '7 hrs' },
  { minutes: 480, shortLabel: '8h', label: '8 hrs' },
  { minutes: 540, shortLabel: '9h', label: '9 hrs' },
  { minutes: 600, shortLabel: '10h', label: '10 hrs' },
  { minutes: 660, shortLabel: '11h', label: '11 hrs' },
  { minutes: 720, shortLabel: '12h', label: '12 hrs' },
];
const DEFAULT_TIMER_INDEX = 2; // 1 hour
const SAVED_TIMER_MINUTES_KEY = 'elevatorAdminIndefiniteTimerMinutes';

function readSavedTimerIndex() {
  try {
    const saved = localStorage.getItem(SAVED_TIMER_MINUTES_KEY);
    if (saved) {
      const mins = Number(saved);
      const idx = TIMER_OPTIONS.findIndex((opt) => opt.minutes === mins);
      if (idx !== -1) return idx;
    }
  } catch {
    /* ignore storage errors */
  }
  return DEFAULT_TIMER_INDEX;
}

function saveTimerIndex(idx) {
  const opt = TIMER_OPTIONS[idx];
  if (!opt) return;
  try {
    localStorage.setItem(SAVED_TIMER_MINUTES_KEY, String(opt.minutes));
  } catch {
    /* ignore storage errors */
  }
}

function formatRemaining(ms) {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) {
    return `${h}h ${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}

function formatClockTime(timestampMs) {
  return new Date(timestampMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export default function AdminSwitch() {
  const [switchState, setSwitchState] = useState({ isOn: false, indefinite: false, indefiniteUntil: null });
  const [timerMode, setTimerMode] = useState('timed'); // 'timed' | 'unlimited'
  const [timerIndex, setTimerIndex] = useState(readSavedTimerIndex);
  const [now, setNow] = useState(Date.now());
  const hasSyncedModeRef = useRef(false);
  const [togglingSwitch, setTogglingSwitch] = useState(false);
  const [availability, setAvailability] = useState(null);
  const [checkingAvailability, setCheckingAvailability] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [showHelpModal, setShowHelpModal] = useState(false);

  const [pushStatus, setPushStatus] = useState({
    supported: isPushSupported(),
    permission: getNotificationPermission(),
    subscribed: false,
  });
  const [togglingPush, setTogglingPush] = useState(false);
  const [testingPush, setTestingPush] = useState(false);

  const isInsideApp =
    typeof window !== 'undefined' &&
    (Boolean(window.AndroidBridge) || /;\s*wv/i.test(navigator.userAgent || ''));

  function openInBrowser() {
    const targetUrl = window.location.origin + '/admin/switch';
    if (window.AndroidBridge && typeof window.AndroidBridge.openInExternalBrowser === 'function') {
      window.AndroidBridge.openInExternalBrowser(targetUrl);
    } else {
      window.open(targetUrl + '?open_external=true', '_blank');
    }
  }

  const loadSwitchState = useCallback(async () => {
    try {
      const res = await api.switchState();
      if (res && res.state) {
        setSwitchState(res.state);
        if (!hasSyncedModeRef.current) {
          hasSyncedModeRef.current = true;
          if (res.state.indefinite) {
            setTimerMode(res.state.indefiniteUntil ? 'timed' : 'unlimited');
          }
        }
      }
    } catch {
      /* ignore */
    }
  }, []);

  const loadAvailability = useCallback(async () => {
    try {
      const res = await api.switchAvailability();
      if (res && res.ok) {
        setAvailability(res);
      }
    } catch {
      /* ignore */
    }
  }, []);

  const syncPushState = useCallback(async () => {
    if (!isPushSupported()) {
      setPushStatus({
        supported: false,
        permission: 'unsupported',
        subscribed: false,
      });
      return;
    }
    try {
      const sub = await getExistingSubscription();
      setPushStatus({
        supported: true,
        permission: getNotificationPermission(),
        subscribed: Boolean(sub),
      });
    } catch (err) {
      console.warn('Push sync error:', err);
    }
  }, []);

  useEffect(() => {
    loadSwitchState();
    loadAvailability();
    syncPushState();

    const interval = setInterval(() => {
      loadAvailability();
      loadSwitchState();
      syncPushState();
    }, 30000); // 30-sec refresh while admin is on the switch page

    return () => clearInterval(interval);
  }, [loadSwitchState, loadAvailability, syncPushState]);

  useEffect(() => {
    if (!switchState.indefinite || !switchState.indefiniteUntil) return;
    setNow(Date.now());
    const id = setInterval(() => {
      const t = Date.now();
      setNow(t);
      if (t >= switchState.indefiniteUntil) {
        loadSwitchState();
      }
    }, 1000);
    return () => clearInterval(id);
  }, [switchState.indefinite, switchState.indefiniteUntil, loadSwitchState]);

  const selectedTimer = TIMER_OPTIONS[timerIndex] || TIMER_OPTIONS[DEFAULT_TIMER_INDEX];

  function handleSelectTimerIndex(idx) {
    setTimerIndex(idx);
    saveTimerIndex(idx);
  }
  const timedRemainingMs =
    switchState.indefinite && switchState.indefiniteUntil
      ? Math.max(0, switchState.indefiniteUntil - now)
      : 0;

  async function turnIndefiniteOn() {
    setTogglingSwitch(true);
    setError('');
    setSuccess('');
    try {
      const durationMinutes = timerMode === 'timed' ? selectedTimer.minutes : null;
      if (durationMinutes) {
        saveTimerIndex(timerIndex);
      }
      const res = await api.setIndefiniteSwitch(true, durationMinutes);
      if (res && res.indefinite !== undefined) {
        setSwitchState({
          ...switchState,
          indefinite: true,
          indefiniteUntil: res.indefiniteUntil ?? null,
          isOn: res.state === 'on',
        });
        setNow(Date.now());
        setSuccess(
          durationMinutes
            ? `Breaker is ON for ${selectedTimer.label} (turns off at ${formatClockTime(res.indefiniteUntil)}).`
            : 'Breaker is now locked ON indefinitely (no timer).'
        );
      }
    } catch (err) {
      setError(err.message || 'Failed to turn breaker on');
    } finally {
      setTogglingSwitch(false);
    }
  }

  async function turnIndefiniteOff() {
    setTogglingSwitch(true);
    setError('');
    setSuccess('');
    try {
      const res = await api.setIndefiniteSwitch(false);
      if (res && res.indefinite !== undefined) {
        setSwitchState({
          ...switchState,
          indefinite: false,
          indefiniteUntil: null,
          isOn: res.state === 'on',
        });
        setSuccess('Indefinite mode disabled. Breaker is now OFF.');
      }
    } catch (err) {
      setError(err.message || 'Failed to turn breaker off');
    } finally {
      setTogglingSwitch(false);
    }
  }

  async function checkAvailabilityNow() {
    setCheckingAvailability(true);
    setError('');
    setSuccess('');
    try {
      const res = await api.checkSwitchNow();
      if (res && res.result) {
        setAvailability((prev) => ({
          ...prev,
          ...res.result,
          isOnline: res.result.online,
          subscriberCount: res.subscriberCount,
          lastCheckResult: res.result,
        }));
        if (res.result.online) {
          setSuccess('Switch is ONLINE and responding normally!');
        } else {
          setError(`Switch is OFFLINE: ${res.result.error || 'unreachable'}`);
        }
      }
    } catch (err) {
      setError(`Check failed: ${err.message}`);
    } finally {
      setCheckingAvailability(false);
    }
  }

  async function handlePushClick() {
    setError('');
    setSuccess('');

    // If notifications are blocked by the browser or Android settings
    if (pushStatus.permission === 'denied') {
      setShowHelpModal(true);
      return;
    }

    if (!pushStatus.supported) {
      setShowHelpModal(true);
      return;
    }

    setTogglingPush(true);
    try {
      if (pushStatus.subscribed) {
        await unsubscribeFromPush(api);
        setPushStatus((prev) => ({ ...prev, subscribed: false }));
        setSuccess('Push notifications disabled on this device.');
      } else {
        await subscribeToPush(api);
        setPushStatus((prev) => ({ ...prev, permission: 'granted', subscribed: true }));
        setSuccess('Push notifications ENABLED! You will be alerted immediately if the switch goes offline.');
        loadAvailability();
      }
    } catch (err) {
      const currentPerm = getNotificationPermission();
      setPushStatus((prev) => ({ ...prev, permission: currentPerm }));
      if (currentPerm === 'denied') {
        setShowHelpModal(true);
      } else {
        setError(`Notification setup error: ${err.message}`);
      }
    } finally {
      setTogglingPush(false);
    }
  }

  async function sendTestPush() {
    setError('');
    setSuccess('');
    setTestingPush(true);
    try {
      await api.testPushNotification();
      setSuccess('Test push notification sent! Check your notification bar.');
    } catch (err) {
      setError(`Test notification failed: ${err.message}`);
    } finally {
      setTestingPush(false);
    }
  }

  return (
    <>
      <header className="header">
        <div>
          <h1>Breaker & Switch</h1>
          <small>Status, keep-on mode & push alerts</small>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
          <AdminNav current="/admin/switch" />
          <Link to="/" className="link">
            Back
          </Link>
        </div>
      </header>

      {error && <div className="msg-error" style={{ marginTop: '1rem' }} role="alert">{error}</div>}
      {success && <div className="msg-success" style={{ marginTop: '1rem' }} role="status">{success}</div>}

      {/* 1. Indefinite Breaker Control Card */}
      <div className="card" style={{ marginTop: '1rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.75rem', gap: '0.5rem' }}>
          <h2 style={{ color: 'var(--text)', fontSize: '1.05rem', margin: 0, fontWeight: 700 }}>
            ⚡ Indefinite Power (Keep On)
          </h2>
          <span
            className={`status-badge ${switchState.indefinite ? 'online' : 'checking'}`}
            style={{ fontSize: '0.78rem', whiteSpace: 'nowrap' }}
          >
            {switchState.indefinite
              ? switchState.indefiniteUntil
                ? `ON · ${formatRemaining(timedRemainingMs)}`
                : 'LOCKED ON'
              : 'AUTO-OFF TIMER'}
          </span>
        </div>

        <p style={{ color: 'var(--muted)', fontSize: '0.85rem', lineHeight: 1.45, marginBottom: '0.85rem' }}>
          Keep the elevator breaker powered continuously for moving furniture, inspections, or bypass — either with an automatic shutoff timer or without a timer.
        </p>

        {switchState.indefinite && (
          <div className="indefinite-active-banner">
            {switchState.indefiniteUntil ? (
              <>
                ⏱️ <strong>Timer active:</strong> {formatRemaining(timedRemainingMs)} remaining
                {' '}(turns off at <strong>{formatClockTime(switchState.indefiniteUntil)}</strong>)
              </>
            ) : (
              <>
                ∞ <strong>Locked ON indefinitely</strong> — stays on until you turn it off manually.
              </>
            )}
          </div>
        )}

        {/* 2-option mode selector */}
        <div className="mode-toggle-group" role="tablist" aria-label="Indefinite power timer mode">
          <button
            type="button"
            role="tab"
            aria-selected={timerMode === 'timed'}
            className={`mode-toggle-btn${timerMode === 'timed' ? ' active' : ''}`}
            onClick={() => setTimerMode('timed')}
            disabled={togglingSwitch}
          >
            ⏱️ With Timer
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={timerMode === 'unlimited'}
            className={`mode-toggle-btn${timerMode === 'unlimited' ? ' active' : ''}`}
            onClick={() => setTimerMode('unlimited')}
            disabled={togglingSwitch}
          >
            ∞ Without Timer
          </button>
        </div>

        {timerMode === 'timed' ? (
          <div className="timer-slider-box">
            <div className="timer-slider-header">
              <span className="timer-slider-label">Auto-off duration</span>
              <span className="timer-slider-value">{selectedTimer.label}</span>
            </div>
            <input
              type="range"
              min={0}
              max={TIMER_OPTIONS.length - 1}
              step={1}
              value={timerIndex}
              onChange={(e) => handleSelectTimerIndex(Number(e.target.value))}
              className="timer-slider"
              aria-label="Timer duration"
              disabled={togglingSwitch}
            />
            <div className="timer-slider-ticks">
              {TIMER_OPTIONS.map((opt, idx) => (
                <button
                  key={opt.minutes}
                  type="button"
                  className={`timer-tick-btn${idx === timerIndex ? ' active' : ''}`}
                  onClick={() => handleSelectTimerIndex(idx)}
                  disabled={togglingSwitch}
                >
                  {opt.shortLabel}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="timer-unlimited-note">
            No auto-off timer — the breaker will stay ON until you turn it off manually.
          </div>
        )}

        {!switchState.indefinite ? (
          <button
            type="button"
            className="btn-activate"
            onClick={turnIndefiniteOn}
            disabled={togglingSwitch}
            style={{ width: '100%', margin: 0 }}
          >
            {togglingSwitch
              ? 'Updating breaker…'
              : timerMode === 'timed'
              ? `⚡ Turn Breaker ON for ${selectedTimer.label}`
              : '⚡ Turn Breaker ON Indefinitely'}
          </button>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
            <button
              type="button"
              className="btn-activate"
              onClick={turnIndefiniteOn}
              disabled={togglingSwitch}
              style={{ width: '100%', margin: 0 }}
            >
              {togglingSwitch
                ? 'Updating breaker…'
                : timerMode === 'timed'
                ? `⏱️ ${switchState.indefiniteUntil ? 'Set' : 'Switch to'} Timer (${selectedTimer.label})`
                : '∞ Switch to Without Timer (Keep On)'}
            </button>
            <button
              type="button"
              className="btn-ghost-danger"
              onClick={turnIndefiniteOff}
              disabled={togglingSwitch}
              style={{ width: '100%', margin: 0 }}
            >
              {togglingSwitch ? 'Updating breaker…' : '🛑 Turn Breaker Off'}
            </button>
          </div>
        )}
      </div>

      {/* 2. Switch Availability & Live Status Card */}
      <div className="switch-status-card">
        <div className="switch-status-header">
          <div className="switch-status-title">
            <span>📡 Switch Connection Status</span>
          </div>
          <div>
            {checkingAvailability ? (
              <span className="status-badge checking">
                <span className="dot-indicator checking" /> Checking…
              </span>
            ) : availability?.isOnline === true ? (
              <span className="status-badge online">
                <span className="dot-indicator online" /> Online
              </span>
            ) : availability?.isOnline === false ? (
              <span className="status-badge offline">
                <span className="dot-indicator offline" /> Offline
              </span>
            ) : (
              <span className="status-badge checking">
                <span className="dot-indicator checking" /> Monitoring
              </span>
            )}
          </div>
        </div>

        <div className="switch-meta-grid">
          <div className="switch-meta-item">
            <span className="switch-meta-label">Connected Switch</span>
            <span className="switch-meta-value">
              {availability?.lastCheckResult?.deviceName ||
                availability?.lastCheckResult?.switchType?.toUpperCase() ||
                'Tuya Switch'}
            </span>
          </div>
          <div className="switch-meta-item">
            <span className="switch-meta-label">Auto-Check Cadence</span>
            <span className="switch-meta-value">Every {availability?.intervalMinutes || 5} minutes</span>
          </div>
          <div className="switch-meta-item">
            <span className="switch-meta-label">Last Checked</span>
            <span className="switch-meta-value">
              {availability?.lastCheckAt
                ? new Date(availability.lastCheckAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
                : 'Pending initial check'}
            </span>
          </div>
          <div className="switch-meta-item">
            <span className="switch-meta-label">Subscribed Admins</span>
            <span className="switch-meta-value">
              {availability?.subscriberCount !== undefined ? `${availability.subscriberCount} device(s)` : '0 device(s)'}
            </span>
          </div>
        </div>

        {availability?.isOnline === false && (
          <div className="msg-error" style={{ margin: '0.75rem 0' }}>
            ⚠️ <strong>ALERT: Switch is OFFLINE!</strong> {availability?.lastCheckResult?.error || 'Device is not reachable via WiFi.'}
          </div>
        )}

        <div className="switch-actions-row">
          <button
            type="button"
            className="btn-activate"
            onClick={checkAvailabilityNow}
            disabled={checkingAvailability}
            style={{ width: '100%', margin: 0 }}
          >
            {checkingAvailability ? 'Checking status…' : '🔄 Check Switch Availability Now'}
          </button>
        </div>
      </div>

      {/* 3. Push Notifications Card */}
      <div className="switch-status-card">
        <div className="switch-status-header">
          <div className="switch-status-title">
            <span>🔔 Admin Push Notifications</span>
          </div>
          <span className="push-status-text">
            {pushStatus.subscribed
              ? '✅ ACTIVE'
              : pushStatus.permission === 'denied'
              ? '🚫 DISABLED'
              : 'OFF'}
          </span>
        </div>

        <p style={{ color: 'var(--muted)', fontSize: '0.85rem', lineHeight: 1.45, marginBottom: '0.85rem' }}>
          When the switch is unreachable during a 5-minute check, an instant push notification is dispatched to all registered admin devices.
        </p>

        <div className="switch-actions-row" style={{ marginTop: 0 }}>
          {isInsideApp && !pushStatus.subscribed ? (
            <button
              type="button"
              className="btn-activate"
              onClick={openInBrowser}
              style={{ width: '100%', margin: 0 }}
            >
              📲 Set Up App Notifications (Open in Chrome)
            </button>
          ) : (
            <button
              type="button"
              className={
                pushStatus.subscribed
                  ? 'btn-ghost-danger'
                  : pushStatus.permission === 'denied'
                  ? 'btn-primary'
                  : 'btn-activate'
              }
              onClick={handlePushClick}
              disabled={togglingPush}
              style={{ width: 'auto', flex: 1.2, margin: 0 }}
            >
              {togglingPush
                ? 'Saving…'
                : pushStatus.subscribed
                ? 'Disable Push Alerts'
                : pushStatus.permission === 'denied'
                ? '⚠️ Enable (Blocked in Settings)'
                : '🔔 Enable Push Notifications'}
            </button>
          )}

          {pushStatus.subscribed && (
            <button
              type="button"
              className="btn-activate"
              onClick={sendTestPush}
              disabled={testingPush}
              style={{ width: 'auto', flex: 1, margin: 0 }}
            >
              {testingPush ? 'Sending…' : '📨 Send Test Push'}
            </button>
          )}
        </div>

        {isInsideApp && !pushStatus.subscribed && (
          <div
            style={{
              background: 'rgba(59, 130, 246, 0.12)',
              border: '1px solid rgba(59, 130, 246, 0.35)',
              borderRadius: 8,
              padding: '0.75rem',
              marginTop: '0.75rem',
              fontSize: '0.82rem',
              color: '#93c5fd',
              lineHeight: 1.45,
            }}
          >
            <strong>🔔 To receive notifications from the Elevator App (not Chrome):</strong>
            <ol style={{ paddingLeft: '1.25rem', margin: '0.35rem 0 0 0' }}>
              <li>Tap <strong>"Set Up App Notifications"</strong> above to open in Chrome.</li>
              <li>Tap Chrome's <strong>three dots (⋮)</strong> menu → <strong>"Install app"</strong> (or "Add to Home screen").</li>
              <li>Open the newly installed <strong>Elevator Access</strong> app from your home screen.</li>
              <li>Tap <strong>Enable Push Notifications</strong> inside the app.</li>
            </ol>
            <span style={{ fontSize: '0.78rem', opacity: 0.9 }}>
              This installs the app as an official Android WebAPK so notifications display the Elevator App icon and name.
            </span>
          </div>
        )}

        {pushStatus.permission === 'denied' && (
          <div
            style={{
              background: 'rgba(239, 68, 68, 0.12)',
              border: '1px solid rgba(239, 68, 68, 0.35)',
              borderRadius: 8,
              padding: '0.75rem',
              marginTop: '0.75rem',
              fontSize: '0.82rem',
              color: '#fca5a5',
              lineHeight: 1.4,
            }}
          >
            <strong>Notifications are disabled in your settings!</strong>
            <br />
            To enable: Tap <strong>"Enable (Blocked in Settings)"</strong> above for instructions on allowing notifications in Android or your browser.
          </div>
        )}

        <div className="push-tip-box" style={{ marginTop: '0.75rem' }}>
          💡 <strong>Tip:</strong> Push notifications deliver to Android, iPhones (installed to Home Screen), and Desktop browsers.
        </div>
      </div>

      {/* Help Modal when notifications are denied */}
      {showHelpModal && (
        <div className="modal-overlay" onClick={() => setShowHelpModal(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <h2 className="modal-title" style={{ color: 'var(--text)' }}>
              🔔 How to Enable Notifications
            </h2>
            <div style={{ color: 'var(--text)', fontSize: '0.9rem', lineHeight: 1.5, margin: '1rem 0' }}>
              <p style={{ marginBottom: '0.75rem' }}>
                Your phone or browser currently has notifications <strong>disabled</strong> or <strong>blocked</strong> for this app.
              </p>

              {isInsideApp && (
                <div style={{ background: 'var(--bg)', padding: '0.75rem', borderRadius: 8, border: '1px solid var(--accent)', marginBottom: '0.75rem' }}>
                  <strong style={{ color: 'var(--accent)' }}>Get Notifications From the App (Not Chrome):</strong>
                  <p style={{ fontSize: '0.85rem', color: 'var(--muted)', margin: '0.4rem 0 0.6rem 0' }}>
                    1. Tap below to open the page in Chrome.<br />
                    2. In Chrome, tap the <strong>three dots (⋮)</strong> and tap <strong>"Install app"</strong>.<br />
                    3. Launch the new <strong>Elevator</strong> app and enable notifications!
                  </p>
                  <button
                    type="button"
                    className="btn-activate"
                    onClick={() => {
                      setShowHelpModal(false);
                      openInBrowser();
                    }}
                    style={{ width: '100%', margin: 0, padding: '0.65rem 1rem', fontSize: '0.85rem' }}
                  >
                    📲 Open in Chrome to Install App
                  </button>
                </div>
              )}

              <div style={{ background: 'var(--bg)', padding: '0.75rem', borderRadius: 8, border: '1px solid var(--surface2)', marginBottom: '0.75rem' }}>
                <strong style={{ color: 'var(--accent)' }}>On Android Phone Settings:</strong>
                <ol style={{ paddingLeft: '1.25rem', marginTop: '0.4rem', color: 'var(--muted)', fontSize: '0.85rem' }}>
                  <li>Open phone <strong>Settings</strong> → <strong>Apps</strong></li>
                  <li>Select <strong>Elevator App</strong> (or <strong>Chrome</strong>)</li>
                  <li>Tap <strong>Notifications</strong></li>
                  <li>Switch <strong>Allow notifications</strong> to <strong style={{ color: 'var(--success)' }}>ON</strong></li>
                </ol>
              </div>

              <div style={{ background: 'var(--bg)', padding: '0.75rem', borderRadius: 8, border: '1px solid var(--surface2)' }}>
                <strong style={{ color: 'var(--accent)' }}>In Chrome / Mobile Browser:</strong>
                <ol style={{ paddingLeft: '1.25rem', marginTop: '0.4rem', color: 'var(--muted)', fontSize: '0.85rem' }}>
                  <li>Tap the <strong>tune/lock icon</strong> to the left of the website URL</li>
                  <li>Tap <strong>Permissions</strong> → <strong>Notifications</strong></li>
                  <li>Change from <em>Blocked</em> to <strong style={{ color: 'var(--success)' }}>Allow</strong></li>
                  <li>Reload this page and tap <strong>Enable Push Notifications</strong></li>
                </ol>
              </div>
            </div>

            <div className="modal-actions" style={{ display: 'flex', gap: '0.5rem' }}>
              {isInsideApp && (
                <button
                  type="button"
                  className="btn-activate"
                  onClick={() => {
                    setShowHelpModal(false);
                    openInBrowser();
                  }}
                  style={{ flex: 1 }}
                >
                  🌐 Open in Chrome
                </button>
              )}
              <button
                type="button"
                className="btn-primary"
                onClick={() => {
                  setShowHelpModal(false);
                  syncPushState();
                }}
                style={{ flex: 1 }}
              >
                Got It
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
