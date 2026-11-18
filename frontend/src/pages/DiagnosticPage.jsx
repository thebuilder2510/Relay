import React, { useState, useEffect } from 'react';
import { Link } from 'react-router-dom';
import axios from 'axios';
import {
  Activity,
  Wifi,
  ShieldCheck,
  CheckCircle2,
  AlertCircle,
  RefreshCw,
  ArrowLeft,
} from 'lucide-react';

export default function DiagnosticPage() {
  const [healthStatus, setHealthStatus] = useState({
    live: 'checking...',
    ready: 'checking...',
    liveOk: null,
    readyOk: null,
  });

  const [originStatus, setOriginStatus] = useState({
    status: 'testing...',
    details: 'Sending probe POST /api/v1/auth/signin...',
    accepted: null,
  });

  const [wsStatus, setWsStatus] = useState({
    state: 'connecting...',
    details: 'Initiating WebSocket handshake to /ws...',
    connected: null,
  });

  const checkRestHealth = async () => {
    setHealthStatus({
      live: 'checking...',
      ready: 'checking...',
      liveOk: null,
      readyOk: null,
    });

    try {
      const liveRes = await axios.get('/health/live');
      const liveOk = liveRes.status === 200 && liveRes.data?.status === 'ok';
      setHealthStatus((prev) => ({
        ...prev,
        live: liveOk ? 'ok (200)' : `unexpected: ${liveRes.status}`,
        liveOk,
      }));
    } catch (err) {
      setHealthStatus((prev) => ({
        ...prev,
        live: `failed: ${err.message}`,
        liveOk: false,
      }));
    }

    try {
      const readyRes = await axios.get('/health/ready');
      const readyOk = readyRes.status === 200 && readyRes.data?.status === 'ok';
      setHealthStatus((prev) => ({
        ...prev,
        ready: readyOk ? 'ok (200)' : `unexpected: ${readyRes.status}`,
        readyOk,
      }));
    } catch (err) {
      setHealthStatus((prev) => ({
        ...prev,
        ready: `failed: ${err.message}`,
        readyOk: false,
      }));
    }
  };

  const checkOriginValidation = async () => {
    setOriginStatus({
      status: 'testing...',
      details: 'Sending probe POST /api/v1/auth/signin...',
      accepted: null,
    });

    try {
      await axios.post('/api/v1/auth/signin', {
        number: '+14155559999',
        password: 'probe-password-123',
      });
      setOriginStatus({
        status: 'unexpected success',
        details: 'Received HTTP 200 with dummy credentials',
        accepted: true,
      });
    } catch (err) {
      if (err.response) {
        if (err.response.status === 401) {
          setOriginStatus({
            status: 'Origin accepted (HTTP 401 as expected)',
            details: 'CSRF origin validation passed; backend rejected invalid credentials.',
            accepted: true,
          });
        } else if (err.response.status === 403) {
          setOriginStatus({
            status: 'Origin rejected (HTTP 403 Forbidden)',
            details: 'Request was rejected by origin/CSRF validation middleware.',
            accepted: false,
          });
        } else {
          setOriginStatus({
            status: `HTTP ${err.response.status}`,
            details: `Backend returned unexpected status: ${JSON.stringify(err.response.data)}`,
            accepted: false,
          });
        }
      } else {
        setOriginStatus({
          status: 'Network error',
          details: err.message,
          accepted: false,
        });
      }
    }
  };

  const checkWebSocket = () => {
    setWsStatus({
      state: 'connecting...',
      details: 'Connecting to ws://' + window.location.host + '/ws...',
      connected: null,
    });

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/ws`;

    try {
      const ws = new WebSocket(wsUrl);

      ws.onopen = () => {
        setWsStatus({
          state: 'connected',
          details: 'Handshake succeeded (unexpected if unauthenticated)',
          connected: true,
        });
      };

      ws.onerror = () => {
        setWsStatus({
          state: 'handshake closed / failed',
          details: 'Connection closed or failed. Inspect DevTools Network tab and backend logs to verify handshake HTTP 401 response.',
          connected: false,
        });
      };

      ws.onclose = (event) => {
        setWsStatus((prev) => ({
          ...prev,
          state: `closed (code ${event.code})`,
          details: prev.details || `WebSocket closed with code ${event.code}`,
        }));
      };
    } catch (err) {
      setWsStatus({
        state: 'error initiating connection',
        details: err.message,
        connected: false,
      });
    }
  };

  useEffect(() => {
    checkRestHealth();
    checkOriginValidation();
    checkWebSocket();
  }, []);

  return (
    <div className="min-h-screen bg-relay-bg text-relay-text-primary p-8 font-sans">
      <div className="max-w-3xl mx-auto space-y-6">
        <header className="border-b border-relay-border pb-6 flex items-center justify-between">
          <div className="flex items-center gap-4">
            <Link
              to="/"
              className="p-2 rounded-md bg-relay-elevated hover:bg-relay-border border border-relay-border text-relay-text-secondary hover:text-relay-text-primary transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-relay-accent"
              title="Return to messages"
            >
              <ArrowLeft className="w-4 h-4" />
            </Link>
            <div>
              <h1 className="text-2xl font-bold tracking-tight text-relay-text-primary">
                Relay Diagnostic Console
              </h1>
              <p className="text-sm text-relay-text-secondary mt-1">
                FE-001 / FE-002 Infrastructure & Proxy Diagnostics
              </p>
            </div>
          </div>
          <button
            onClick={() => {
              checkRestHealth();
              checkOriginValidation();
              checkWebSocket();
            }}
            className="flex items-center gap-2 px-3 py-1.5 text-xs font-medium rounded bg-relay-elevated hover:bg-relay-border border border-relay-border text-relay-text-primary transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-relay-accent"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Re-run Checks
          </button>
        </header>

        {/* REST Health Card */}
        <section className="bg-relay-surface border border-relay-border rounded-lg p-5 space-y-4">
          <div className="flex items-center gap-2 text-relay-accent">
            <Activity className="w-5 h-5" />
            <h2 className="text-base font-semibold text-relay-text-primary">REST Proxy Health</h2>
          </div>
          <div className="grid grid-cols-2 gap-4 text-xs font-mono">
            <div className="bg-relay-elevated p-3 rounded border border-relay-border-subtle">
              <span className="text-relay-text-secondary block mb-1">GET /health/live</span>
              <div className="flex items-center gap-2">
                {healthStatus.liveOk === true && <CheckCircle2 className="w-4 h-4 text-relay-status-online" />}
                {healthStatus.liveOk === false && <AlertCircle className="w-4 h-4 text-relay-status-error" />}
                <span className={healthStatus.liveOk ? 'text-relay-status-online' : 'text-relay-text-primary'}>
                  {healthStatus.live}
                </span>
              </div>
            </div>
            <div className="bg-relay-elevated p-3 rounded border border-relay-border-subtle">
              <span className="text-relay-text-secondary block mb-1">GET /health/ready</span>
              <div className="flex items-center gap-2">
                {healthStatus.readyOk === true && <CheckCircle2 className="w-4 h-4 text-relay-status-online" />}
                {healthStatus.readyOk === false && <AlertCircle className="w-4 h-4 text-relay-status-error" />}
                <span className={healthStatus.readyOk ? 'text-relay-status-online' : 'text-relay-text-primary'}>
                  {healthStatus.ready}
                </span>
              </div>
            </div>
          </div>
        </section>

        {/* Origin Validation Card */}
        <section className="bg-relay-surface border border-relay-border rounded-lg p-5 space-y-4">
          <div className="flex items-center gap-2 text-relay-accent">
            <ShieldCheck className="w-5 h-5" />
            <h2 className="text-base font-semibold text-relay-text-primary">Origin & CSRF Proxy Validation</h2>
          </div>
          <div className="bg-relay-elevated p-3 rounded border border-relay-border-subtle text-xs font-mono space-y-1">
            <div className="flex items-center justify-between">
              <span className="text-relay-text-secondary">POST /api/v1/auth/signin probe</span>
              <span className={originStatus.accepted ? 'text-relay-status-online font-semibold' : 'text-relay-status-warning'}>
                {originStatus.status}
              </span>
            </div>
            <p className="text-relay-text-muted text-[11px] pt-1 border-t border-relay-border-subtle">
              {originStatus.details}
            </p>
          </div>
        </section>

        {/* WebSocket Proxy Card */}
        <section className="bg-relay-surface border border-relay-border rounded-lg p-5 space-y-4">
          <div className="flex items-center gap-2 text-relay-accent">
            <Wifi className="w-5 h-5" />
            <h2 className="text-base font-semibold text-relay-text-primary">WebSocket Proxy Diagnostic</h2>
          </div>
          <div className="bg-relay-elevated p-3 rounded border border-relay-border-subtle text-xs font-mono space-y-1">
            <div className="flex items-center justify-between">
              <span className="text-relay-text-secondary">ws://localhost:5173/ws</span>
              <span className="text-relay-text-primary font-semibold">{wsStatus.state}</span>
            </div>
            <p className="text-relay-text-muted text-[11px] pt-1 border-t border-relay-border-subtle">
              {wsStatus.details}
            </p>
          </div>
        </section>

        <footer className="text-center text-xs text-relay-text-muted pt-4 border-t border-relay-border">
          Precision Slate Design System &bull; Relay Client Foundations &bull; Vite + React + Tailwind
        </footer>
      </div>
    </div>
  );
}
