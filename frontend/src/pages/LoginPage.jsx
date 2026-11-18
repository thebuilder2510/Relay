import React, { useState } from 'react';
import { Link, useNavigate, useLocation } from 'react-router-dom';
import { MessageSquare, Phone, Lock, AlertCircle, Info } from 'lucide-react';
import { useAuth } from '../hooks/useAuth';
import Input from '../components/Input';
import Button from '../components/Button';

export default function LoginPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const { login, sessionNotice, clearSessionNotice } = useAuth();

  const [number, setNumber] = useState('');
  const [password, setPassword] = useState('');
  const [fieldErrors, setFieldErrors] = useState({});
  const [generalError, setGeneralError] = useState(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  /**
   * Preliminary Client-Side Validation
   * Authoritative validation remains in backend libphonenumber-js & Zod schema.
   */
  const validateForm = () => {
    const errors = {};

    // Phone validation: preliminary format check
    const trimmedNumber = number.trim();
    if (!trimmedNumber) {
      errors.number = 'Phone number is required';
    } else if (!trimmedNumber.startsWith('+')) {
      errors.number = 'Phone number must start with + followed by country code';
    } else if (trimmedNumber.length < 8) {
      errors.number = 'Phone number is too short to be a valid international number';
    }

    // Password validation: raw Unicode code-point count, never trimmed
    const passwordLength = [...password].length;
    if (passwordLength === 0) {
      errors.password = 'Password is required';
    } else if (passwordLength < 12 || passwordLength > 128) {
      errors.password = 'Password must contain between 12 and 128 characters';
    }

    setFieldErrors(errors);
    return Object.keys(errors).length === 0;
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setGeneralError(null);

    if (sessionNotice) {
      clearSessionNotice();
    }

    if (!validateForm()) {
      return;
    }

    setIsSubmitting(true);
    try {
      await login({
        number: number.trim(),
        password, // Raw plain-text password preserved
      });

      // Navigate to preserved destination (pathname, search, hash) or root
      const from = location.state?.from;
      const destination = from
        ? `${from.pathname}${from.search || ''}${from.hash || ''}`
        : '/';
      navigate(destination, { replace: true });
    } catch (err) {
      if (err.code === 'UNAUTHENTICATED') {
        setGeneralError('Invalid phone number or password.');
      } else if (err.code === 'VALIDATION_ERROR') {
        const errors = {};
        if (err.details?.number?._errors?.[0]) {
          errors.number = err.details.number._errors[0];
        }
        if (err.details?.password?._errors?.[0]) {
          errors.password = err.details.password._errors[0];
        }
        setFieldErrors(errors);
        if (Object.keys(errors).length === 0) {
          setGeneralError(err.message || 'Request validation failed.');
        }
      } else if (err.code === 'RATE_LIMITED') {
        setGeneralError('Too many sign-in attempts. Please wait a few minutes before trying again.');
      } else if (err.code === 'FORBIDDEN') {
        setGeneralError('Request origin rejected or access forbidden. Please reload the page.');
      } else {
        setGeneralError(err.message || 'Failed to sign in. Please try again.');
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-relay-bg flex flex-col justify-center items-center p-4 font-sans select-none">
      <div className="w-full max-w-sm space-y-6">
        {/* Brand Header */}
        <div className="text-center space-y-2">
          <div className="w-10 h-10 rounded-xl bg-relay-accent mx-auto flex items-center justify-center text-white shadow-sm">
            <MessageSquare className="w-5 h-5" />
          </div>
          <h1 className="text-xl font-bold tracking-tight text-relay-text-primary">
            Sign in to Relay
          </h1>
          <p className="text-xs text-relay-text-secondary">
            Enter your international phone number to continue
          </p>
        </div>

        {/* Global Session Notice (e.g. session expired, account deleted) */}
        {sessionNotice && (
          <div className="flex items-start gap-2.5 p-3 rounded-lg bg-amber-500/10 border border-amber-500/20 text-xs text-amber-300">
            <Info className="w-4 h-4 shrink-0 mt-0.5" />
            <p className="leading-relaxed">{sessionNotice}</p>
          </div>
        )}

        {/* General Error Banner */}
        {generalError && (
          <div className="flex items-start gap-2.5 p-3 rounded-lg bg-relay-status-error/10 border border-relay-status-error/30 text-xs text-relay-status-error">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <p className="leading-relaxed">{generalError}</p>
          </div>
        )}

        {/* Login Card */}
        <div className="bg-relay-surface border border-relay-border rounded-xl p-6 space-y-4 shadow-lg">
          <form onSubmit={handleSubmit} className="space-y-4">
            <Input
              label="Phone number (E.164)"
              leadingIcon={Phone}
              placeholder="+14155552671"
              value={number}
              onChange={(e) => {
                setNumber(e.target.value);
                if (fieldErrors.number) {
                  setFieldErrors((prev) => ({ ...prev, number: undefined }));
                }
              }}
              error={fieldErrors.number}
              helperText="Must include country code (e.g. +14155552671)"
              disabled={isSubmitting}
              autoComplete="tel"
              autoFocus
            />

            <Input
              label="Password"
              type="password"
              leadingIcon={Lock}
              placeholder="••••••••••••"
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                if (fieldErrors.password) {
                  setFieldErrors((prev) => ({ ...prev, password: undefined }));
                }
              }}
              error={fieldErrors.password}
              helperText="12 to 128 characters"
              disabled={isSubmitting}
              autoComplete="current-password"
            />

            <Button
              type="submit"
              isLoading={isSubmitting}
              className="w-full mt-2"
            >
              Sign In
            </Button>
          </form>

          <div className="pt-4 border-t border-relay-border-subtle text-center text-xs text-relay-text-secondary">
            Don't have an account?{' '}
            <Link
              to="/register"
              className="text-relay-accent hover:underline font-medium focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-relay-accent rounded"
            >
              Sign up
            </Link>
          </div>
        </div>

        {/* Diagnostic link */}
        <div className="text-center text-xs text-relay-text-muted">
          <Link
            to="/diagnostic"
            className="hover:text-relay-text-secondary transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-relay-accent rounded px-1"
          >
            System Diagnostics
          </Link>
        </div>
      </div>
    </div>
  );
}
