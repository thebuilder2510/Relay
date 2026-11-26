import React from 'react';
import { Routes, Route } from 'react-router-dom';
import { AuthProvider } from './context/AuthContext';
import { WebSocketProvider } from './context/WebSocketContext';
import { PresenceProvider } from './context/PresenceContext';
import { TypingProvider } from './context/TypingContext';
import { DirectChatProvider } from './context/DirectChatContext';
import { GroupChatProvider } from './context/GroupChatContext';
import { ProtectedRoute, PublicOnlyRoute } from './components/ProtectedRoute';
import AppLayout from './layout/AppLayout';
import EmptyChatPage from './pages/EmptyChatPage';
import ChatPage from './pages/ChatPage';
import LoginPage from './pages/LoginPage';
import RegisterPage from './pages/RegisterPage';
import DiagnosticPage from './pages/DiagnosticPage';
import NotFoundPage from './pages/NotFoundPage';

/**
 * Root Application Router
 *
 * Hierarchy:
 * AuthProvider
 *  -> Routes
 *     -> Standalone Public-Only Routes (/login, /register)
 *     -> Standalone Operational Diagnostic Route (/diagnostic)
 *     -> ProtectedRoute
 *        -> WebSocketProvider (Native WebSocket transport)
 *           -> DirectChatProvider (Client-side local DM index)
 *              -> AppLayout (Sidebar + MainContent)
 *                 -> EmptyChatPage (index)
 *                 -> ChatPage (dm/:userId, group/:groupId)
 *     -> NotFoundPage (*)
 */
export default function App() {
  return (
    <AuthProvider>
      <Routes>
        {/* Public-Only Authentication Routes */}
        <Route
          path="/login"
          element={
            <PublicOnlyRoute>
              <LoginPage />
            </PublicOnlyRoute>
          }
        />
        <Route
          path="/register"
          element={
            <PublicOnlyRoute>
              <RegisterPage />
            </PublicOnlyRoute>
          }
        />

        {/* Standalone Operational Diagnostic Route (FE-001 Verification Harness) */}
        <Route path="/diagnostic" element={<DiagnosticPage />} />

        {/* Protected Main Messaging Shell */}
        <Route element={<ProtectedRoute />}>
          <Route
            path="/"
            element={
              <WebSocketProvider>
                <PresenceProvider>
                  <TypingProvider>
                    <DirectChatProvider>
                      <GroupChatProvider>
                        <AppLayout />
                      </GroupChatProvider>
                    </DirectChatProvider>
                  </TypingProvider>
                </PresenceProvider>
              </WebSocketProvider>
            }
          >
            <Route index element={<EmptyChatPage />} />
            <Route path="dm/:userId" element={<ChatPage type="dm" />} />
            <Route path="group/:groupId" element={<ChatPage type="group" />} />
          </Route>
        </Route>

        {/* Catch-all 404 Fallback */}
        <Route path="*" element={<NotFoundPage />} />
      </Routes>
    </AuthProvider>
  );
}
