import React from 'react';

export default function MainContent({ children, className = '' }) {
  return (
    <main
      className={`h-full flex flex-col bg-relay-bg overflow-hidden ${className}`}
    >
      {children}
    </main>
  );
}
