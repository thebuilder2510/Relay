import React from 'react';
import { Outlet, useLocation } from 'react-router-dom';
import Sidebar from './Sidebar';
import MainContent from './MainContent';
import ConnectionBanner from '../components/ConnectionBanner';

export default function AppLayout() {
  const location = useLocation();

  // On mobile (< md), determine whether a chat view is active.
  // If active, hide the sidebar and show only the chat pane.
  // If on root '/', show only the sidebar.
  const isChatActive =
    location.pathname.startsWith('/dm/') ||
    location.pathname.startsWith('/group/');

  return (
    <div className="w-full h-screen overflow-hidden flex flex-col bg-relay-bg text-relay-text-primary font-sans antialiased">
      <ConnectionBanner />
      <div className="flex-1 flex overflow-hidden min-h-0 w-full">
        {/* Sidebar: Full width on mobile when on '/', hidden on mobile when in chat */}
        <div
          className={`h-full shrink-0 w-full md:w-80 lg:w-[22rem] transition-all ${
            isChatActive ? 'hidden md:flex md:flex-col' : 'flex flex-col'
          }`}
        >
          <Sidebar className="w-full" />
        </div>

        {/* Main Content Area: Hidden on mobile when on '/', full width on mobile when in chat */}
        <div
          className={`h-full flex-1 transition-all ${
            isChatActive ? 'flex flex-col w-full' : 'hidden md:flex md:flex-col'
          }`}
        >
          <MainContent className="flex-1">
            <Outlet />
          </MainContent>
        </div>
      </div>
    </div>
  );
}
