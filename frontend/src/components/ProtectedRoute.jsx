import React from 'react';
import { Navigate, useLocation, Outlet, Link } from 'react-router-dom';
import { MessageSquare, AlertTriangle, RefreshCw, Activity } from 'lucide-react';
import { useAuth } from '../hooks/useAuth';
import Button from './Button';

/**
 * Fullscreen loading indicator matching Precision Slate design tokens.
 */
export function FullscreenLoader({ message = 'Loading Relay...' }) {
  return (
    <div className="min-h-screen w-full bg-relay-bg flex flex-col items-center justify-center p-4 font-sans select-none">
      <div className="flex flex-col items-center space-y-4">
        <div className="w-12 h-12 rounded-2xl bg-relay-accent flex items-center justify-center text-white shadow-lg shadow-relay-accent/20 animate-pulse">
          <MessageSquare className="w-6 h-6" />
        </div>
        <div className="flex items-center gap-2 text-xs text-relay-text-secondary">
          <span className="w-3.5 h-3.5 border-2 border-relay-accent border-t-transparent rounded-full animate-spin" />
          <span>{message}</span>
        </div>
      </div>
    </div>
  );
}

/**
 * Service Unavailable screen displayed when backend session check is unreachable.
 * Avoids assuming unauthenticated status and preserves user context.
 */
export function ServiceUnavailableView({ onRetry, error }) {
  return (
    <div className="min-h-screen w-full bg-relay-bg flex flex-col items-center justify-center p-4 font-sans select-none">
      <div className="w-full max-w-md bg-relay-surface border border-relay-border rounded-xl p-6 space-y-5 text-center shadow-xl">
        <div className="w-12 h-12 rounded-xl bg-amber-500/10 border border-amber-500/20 text-amber-400 mx-auto flex items-center justify-center">
          <AlertTriangle className="w-6 h-6" />
        </div>

        <div className="space-y-1.5">
          <h2 className="text-base font-bold text-relay-text-primary">
            Authentication Service Unavailable
          </h2>
          <p className="text-xs text-relay-text-secondary leading-relaxed">
            Unable to communicate with the Relay backend to verify your session.
            Your local credentials and session have not been cleared.
          </p>
        </div>

        {error && (
          <div className="p-3 bg-relay-elevated border border-relay-border rounded-md text-left font-mono text-[11px] text-relay-text-muted space-y-1 break-all">
            <div><span className="text-relay-text-secondary">Code:</span> {error.code || 'UNKNOWN'}</div>
            {error.status > 0 && <div><span className="text-relay-text-secondary">Status:</span> {error.status}</div>}
            <div><span className="text-relay-text-secondary">Message:</span> {error.message}</div>
          </div>
        )}

        <div className="flex flex-col sm:flex-row items-center gap-2.5 pt-2">
          <Button
            onClick={onRetry}
            variant="primary"
            className="w-full sm:flex-1"
          >
            <RefreshCw className="w-4 h-4 mr-1.5" />
            Retry Connection
          </Button>

          <Link
            to="/diagnostic"
            className="w-full sm:w-auto px-3.5 py-2 text-sm font-medium rounded-md text-relay-text-secondary hover:text-relay-text-primary hover:bg-relay-elevated border border-relay-border transition-colors duration-150 inline-flex items-center justify-center"
          >
            <Activity className="w-4 h-4 mr-1.5" />
            Diagnostics
          </Link>
        </div>
      </div>
    </div>
  );
}

/**
 * Route guard for authenticated views.
 * Redirects to /login preserving target location in router state.
 */
export function ProtectedRoute() {
  const { isLoading, isAuthenticated, isUnavailable, unavailableError, checkSession } = useAuth();
  const location = useLocation();

  if (isLoading) {
    return <FullscreenLoader message="Verifying session..." />;
  }

  if (isUnavailable) {
    return <ServiceUnavailableView onRetry={checkSession} error={unavailableError} />;
  }

  if (!isAuthenticated) {
    return <Navigate to="/login" state={{ from: location }} replace />;
  }

  return <Outlet />;
}

/**
 * Route guard for unauthenticated public routes (/login, /register).
 * Redirects authenticated users to their preserved target or root '/'.
 */
export function PublicOnlyRoute({ children }) {
  const { isLoading, isAuthenticated } = useAuth();
  const location = useLocation();

  if (isLoading) {
    return <FullscreenLoader message="Checking session..." />;
  }

  if (isAuthenticated) {
    const from = location.state?.from;
    const destination = from
      ? `${from.pathname}${from.search || ''}${from.hash || ''}`
      : '/';
    return <Navigate to={destination} replace />;
  }

  return children;
}

export default ProtectedRoute;
