import { useState, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { formatPhoneLocal } from '../phone';
import AdminNav from '../components/AdminNav';

const ELEVATOR_TIMER_KEY = 'elevatorActiveUntil';
const ELEVATOR_INDEFINITE_KEY = 'elevatorIndefinite';
const ELEVATOR_INDEFINITE_UNTIL_KEY = 'elevatorIndefiniteUntil';

function formatExpiry(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  return d.toLocaleDateString(undefined, { dateStyle: 'medium' });
}

function daysLeft(iso) {
  if (!iso) return 0;
  const ms = new Date(iso) - new Date();
  return Math.max(0, Math.ceil(ms / (1000 * 60 * 60 * 24)));
}

function formatCountdown(remainingMs) {
  const totalSec = Math.max(0, Math.ceil(remainingMs / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function readStoredActiveUntil() {
  const saved = sessionStorage.getItem(ELEVATOR_TIMER_KEY);
  const n = saved ? Number(saved) : 0;
  return n > Date.now() ? n : 0;
}

export default function Home({ auth }) {
  const { user, logout } = auth;
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [busy, setBusy] = useState('');
  const [activeUntil, setActiveUntil] = useState(readStoredActiveUntil);
  const [indefinite, setIndefinite] = useState(() => sessionStorage.getItem(ELEVATOR_INDEFINITE_KEY) === 'true');
  const [indefiniteUntil, setIndefiniteUntil] = useState(() => {
    const saved = sessionStorage.getItem(ELEVATOR_INDEFINITE_UNTIL_KEY);
    const n = saved ? Number(saved) : 0;
    return n > Date.now() ? n : null;
  });
  const [now, setNow] = useState(Date.now());
  const [pulseMs, setPulseMs] = useState(60000);

  const remainingMs = indefinite ? Infinity : (activeUntil > now ? activeUntil - now : 0);
  const elevatorActive = indefinite || remainingMs > 0;

  useEffect(() => {
    api.elevatorConfig().then((c) => {
      setPulseMs(c.pulseMs);
      if (c.indefinite !== undefined) {
        setIndefinite(Boolean(c.indefinite));
        sessionStorage.setItem(ELEVATOR_INDEFINITE_KEY, String(Boolean(c.indefinite)));
      }
      if (c.indefiniteUntil) {
        setIndefiniteUntil(c.indefiniteUntil);
        sessionStorage.setItem(ELEVATOR_INDEFINITE_UNTIL_KEY, String(c.indefiniteUntil));
      } else {
        setIndefiniteUntil(null);
        sessionStorage.removeItem(ELEVATOR_INDEFINITE_UNTIL_KEY);
      }
    }).catch(() => {});
  }, []);

  useEffect(() => {
    if (indefinite && indefiniteUntil) {
      const remaining = indefiniteUntil - Date.now();
      if (remaining <= 0) {
        setIndefinite(false);
        setIndefiniteUntil(null);
        sessionStorage.removeItem(ELEVATOR_INDEFINITE_KEY);
        sessionStorage.removeItem(ELEVATOR_INDEFINITE_UNTIL_KEY);
        return;
      }
      const timeoutId = setTimeout(() => {
        setIndefinite(false);
        setIndefiniteUntil(null);
        sessionStorage.removeItem(ELEVATOR_INDEFINITE_KEY);
        sessionStorage.removeItem(ELEVATOR_INDEFINITE_UNTIL_KEY);
      }, remaining);
      return () => clearTimeout(timeoutId);
    }
  }, [indefinite, indefiniteUntil]);

  useEffect(() => {
    if (indefinite || !elevatorActive) return;
    const id = setInterval(() => {
      const t = Date.now();
      setNow(t);
      if (activeUntil <= t) {
        sessionStorage.removeItem(ELEVATOR_TIMER_KEY);
        setActiveUntil(0);
      }
    }, 1000);
    return () => clearInterval(id);
  }, [elevatorActive, activeUntil, indefinite]);

  async function handleCallElevator() {
    if (elevatorActive) return;
    setError('');
    setSuccess('');
    setBusy('elevator');
    try {
      const res = await api.callElevator();
      if (!res.verified) {
        throw new Error('Breaker did not turn on');
      }
      if (res.indefinite) {
        setIndefinite(true);
        sessionStorage.setItem(ELEVATOR_INDEFINITE_KEY, 'true');
        if (res.indefiniteUntil) {
          setIndefiniteUntil(res.indefiniteUntil);
          sessionStorage.setItem(ELEVATOR_INDEFINITE_UNTIL_KEY, String(res.indefiniteUntil));
        } else {
          setIndefiniteUntil(null);
          sessionStorage.removeItem(ELEVATOR_INDEFINITE_UNTIL_KEY);
        }
        sessionStorage.removeItem(ELEVATOR_TIMER_KEY);
        setActiveUntil(0);
      } else {
        setActiveUntil(res.activeUntil);
        sessionStorage.setItem(ELEVATOR_TIMER_KEY, String(res.activeUntil));
        sessionStorage.removeItem(ELEVATOR_INDEFINITE_KEY);
        sessionStorage.removeItem(ELEVATOR_INDEFINITE_UNTIL_KEY);
        setIndefinite(false);
        setIndefiniteUntil(null);
      }
      setNow(Date.now());
      setSuccess(res.message);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  }

  const pulseMinutes = Math.round(pulseMs / 60000);

  function elevatorButtonLabel() {
    if (busy === 'elevator') return 'Checking breaker…';
    if (indefinite && elevatorActive) return 'On indefinitely';
    if (elevatorActive) return formatCountdown(remainingMs);
    return 'Call Elevator';
  }

  const displayName = user.lastName || formatPhoneLocal(user.phone);

  return (
    <>
      <header className="header">
        <div>
          <h1>Welcome, {displayName}</h1>
          <small>{formatPhoneLocal(user.phone)}</small>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
          {user.role === 'admin' && <AdminNav current="/" />}
          <button type="button" className="link" onClick={logout}>
            Log out
          </button>
        </div>
      </header>

      <div className="card">
        <h2>Subscription</h2>
        <p style={{ marginTop: '0.75rem' }}>
          {user.hasAccess ? (
            <>
              <span className="badge badge-active">Active</span>
              <span style={{ marginLeft: '0.5rem', color: 'var(--muted)' }}>
                until {formatExpiry(user.accessExpiresAt)} ({daysLeft(user.accessExpiresAt)} days left)
              </span>
            </>
          ) : (
            <>
              <span className="badge badge-inactive">No access</span>
              <span style={{ marginLeft: '0.5rem', color: 'var(--muted)' }}>
                Contact the building admin to activate your account
              </span>
            </>
          )}
        </p>
      </div>

      <div className="card">
        <h2>Elevator</h2>
        <p style={{ marginTop: '0.5rem', color: 'var(--muted)', fontSize: '0.9rem' }}>
          {indefinite && elevatorActive
            ? 'Breaker is on indefinitely — it will not turn off automatically.'
            : elevatorActive
            ? 'Breaker is on — use the elevator now.'
            : `Press to turn the breaker on for ${pulseMinutes || 1} minute${pulseMinutes === 1 ? '' : 's'}.`}
        </p>

        <button
          type="button"
          className={`btn-success elevator-btn${elevatorActive ? ' timer-active' : ''}`}
          onClick={handleCallElevator}
          disabled={!user.hasAccess || !!busy || elevatorActive}
          aria-live="polite"
        >
          {elevatorButtonLabel()}
        </button>
      </div>

      {error && (
        <div style={{ textAlign: 'center', marginTop: '0.75rem' }}>
          <p className="error" style={{ marginTop: 0 }}>{error}</p>
          {(!navigator.onLine || error.toLowerCase().includes('internet') || error.toLowerCase().includes('connection') || error.toLowerCase().includes('reach the server')) && (
            <p style={{ marginTop: '0.5rem' }}>
              <button
                type="button"
                className="offline-refresh-btn"
                onClick={() => window.location.reload()}
              >
                Refresh
              </button>
            </p>
          )}
        </div>
      )}
      {success && <p className="success-msg">{success}</p>}

      {user.role === 'admin' && (
        <p style={{ marginTop: '1.5rem', textAlign: 'center' }}>
          <Link to="/admin" className="link">
            Admin — manage users
          </Link>
        </p>
      )}
    </>
  );
}
