import React from 'react';
import { Link } from 'react-router-dom';
import { MessageSquare, User, Phone, Lock, Info } from 'lucide-react';
import Input from '../components/Input';
import Button from '../components/Button';

export default function RegisterPage() {
  return (
    <div className="min-h-screen bg-relay-bg flex flex-col justify-center items-center p-4 font-sans select-none">
      <div className="w-full max-w-sm space-y-6">
        {/* Brand Header */}
        <div className="text-center space-y-2">
          <div className="w-10 h-10 rounded-xl bg-relay-accent mx-auto flex items-center justify-center text-white shadow-sm">
            <MessageSquare className="w-5 h-5" />
          </div>
          <h1 className="text-xl font-bold tracking-tight text-relay-text-primary">
            Create an Account
          </h1>
          <p className="text-xs text-relay-text-secondary">
            Join Relay using your phone number
          </p>
        </div>

        {/* Presentation-Only Notice */}
        <div className="flex items-start gap-2.5 p-3 rounded-lg bg-relay-elevated border border-relay-border text-xs text-relay-text-secondary">
          <Info className="w-4 h-4 text-relay-accent shrink-0 mt-0.5" />
          <p>
            FE-002 presentation shell. User registration API endpoints will be wired in
            subsequent authentication tasks.
          </p>
        </div>

        {/* Register Card */}
        <div className="bg-relay-surface border border-relay-border rounded-xl p-6 space-y-4">
          <form
            onSubmit={(e) => e.preventDefault()}
            className="space-y-4"
          >
            <Input
              label="Full name"
              leadingIcon={User}
              placeholder="Alice Smith"
              disabled
              helperText="1 to 100 characters"
            />

            <Input
              label="Phone number (E.164)"
              leadingIcon={Phone}
              placeholder="+14155552671"
              disabled
              helperText="International format with '+' prefix"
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
              Sign Up (Disabled in FE-002)
            </Button>
          </form>

          <div className="pt-4 border-t border-relay-border-subtle text-center text-xs text-relay-text-secondary">
            Already have an account?{' '}
            <Link
              to="/login"
              className="text-relay-accent hover:underline font-medium focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-relay-accent rounded"
            >
              Sign in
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
