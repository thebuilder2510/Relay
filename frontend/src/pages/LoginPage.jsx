import React from 'react';
import { Link } from 'react-router-dom';
import { MessageSquare, Phone, Lock, Info } from 'lucide-react';
import Input from '../components/Input';
import Button from '../components/Button';

export default function LoginPage() {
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

        {/* Presentation-Only Notice */}
        <div className="flex items-start gap-2.5 p-3 rounded-lg bg-relay-elevated border border-relay-border text-xs text-relay-text-secondary">
          <Info className="w-4 h-4 text-relay-accent shrink-0 mt-0.5" />
          <p>
            FE-002 presentation shell. Live authentication and session recovery will be
            implemented in subsequent authentication tasks.
          </p>
        </div>

        {/* Login Card */}
        <div className="bg-relay-surface border border-relay-border rounded-xl p-6 space-y-4">
          <form
            onSubmit={(e) => e.preventDefault()}
            className="space-y-4"
          >
            <Input
              label="Phone number (E.164)"
              leadingIcon={Phone}
              placeholder="+14155552671"
              disabled
              helperText="Must include country code (e.g. +1)"
            />

            <Input
              label="Password"
              type="password"
              leadingIcon={Lock}
              placeholder="••••••••••••"
              disabled
              helperText="12 to 128 characters"
            />

            <Button
              type="submit"
              disabled
              className="w-full mt-2"
            >
              Sign In (Disabled in FE-002)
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

        {/* Back to app navigation */}
        <div className="text-center text-xs text-relay-text-muted">
          <Link
            to="/"
            className="hover:text-relay-text-secondary transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-relay-accent rounded px-1"
          >
            &larr; Back to messaging workspace
          </Link>
        </div>
      </div>
    </div>
  );
}
