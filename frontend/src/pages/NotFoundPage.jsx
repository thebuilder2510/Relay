import React from 'react';
import { Link } from 'react-router-dom';
import { FileQuestion } from 'lucide-react';
import EmptyState from '../components/EmptyState';
import Button from '../components/Button';

export default function NotFoundPage() {
  return (
    <div className="min-h-screen bg-relay-bg flex items-center justify-center p-6 select-none font-sans">
      <EmptyState
        icon={FileQuestion}
        title="Page not found"
        description="The view or conversation you are looking for does not exist or may have been moved."
        action={
          <Link to="/">
            <Button variant="secondary" size="md">
              Return to messages
            </Button>
          </Link>
        }
      />
    </div>
  );
}
