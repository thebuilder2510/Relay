import React from 'react';
import { Routes, Route } from 'react-router-dom';
import AppLayout from './layout/AppLayout';
import EmptyChatPage from './pages/EmptyChatPage';
import ChatPage from './pages/ChatPage';
import LoginPage from './pages/LoginPage';
import RegisterPage from './pages/RegisterPage';
import DiagnosticPage from './pages/DiagnosticPage';
import NotFoundPage from './pages/NotFoundPage';

/**
 * Root Application Router
 * Hierarchy: App -> Routes -> AppLayout -> Sidebar + MainContent -> Outlet
 * Standalone routes: /login, /register, /diagnostic, *
 */
export default function App() {
  return (
    <Routes>
      {/* Standalone Authentication Routes */}
      <Route path="/login" element={<LoginPage />} />
      <Route path="/register" element={<RegisterPage />} />

      {/* Standalone Operational Diagnostic Route (FE-001 Verification Harness) */}
      <Route path="/diagnostic" element={<DiagnosticPage />} />

      {/* Main Messaging Shell */}
      <Route path="/" element={<AppLayout />}>
        <Route index element={<EmptyChatPage />} />
        <Route path="dm/:userId" element={<ChatPage type="dm" />} />
        <Route path="group/:groupId" element={<ChatPage type="group" />} />
      </Route>

      {/* Catch-all 404 Fallback */}
      <Route path="*" element={<NotFoundPage />} />
    </Routes>
  );
}
