import React from 'react';
import { MessageSquare } from 'lucide-react';
import EmptyState from '../components/EmptyState';

export default function EmptyChatPage() {
  return (
    <div className="h-full flex items-center justify-center bg-relay-bg p-6">
      <EmptyState
        icon={MessageSquare}
        title="No conversation selected"
        description="Choose a direct conversation or group from the sidebar to view message history, send messages, and see real-time activity."
      />
    </div>
  );
}
