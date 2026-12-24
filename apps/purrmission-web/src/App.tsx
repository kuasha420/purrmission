import { Suspense, lazy } from 'react';
import type { ComponentType, ReactNode } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router';
import { useAuth } from './auth/AuthContext.js';
import { AppShell } from './components/layout/AppShell.js';
import { SignInFallback } from './pages/SignInFallback.js';
import {
  ApprovalsPage,
  EnvironmentDetailPage,
  EnvironmentSecretsPage,
  ProjectCreatePage,
  ProjectDetailPage,
  ProjectMembersPage,
  ProjectSettingsPage,
  ProjectsPage,
  RequestsPage,
  ResourceApiKeysPage,
  ResourceCreatePage,
  ResourceDetailPage,
  ResourceGuardiansPage,
  ResourceSecretsPage,
  ResourceSettingsPage,
  ResourcesPage,
} from './pages/ops.exports.js';
import {
  AuditExplorerPage,
  CliTokensPage,
  ResourceAuditPage,
  ResourceTotpPage,
  SessionsPage,
  TotpAccountDetailPage,
  TotpAccountsPage,
} from './pages/vault.exports.js';

interface PublicLandingModule {
  default?: ComponentType;
  PublicLanding?: ComponentType;
}

const landingLoaders = import.meta.glob<PublicLandingModule>('./landing/PublicLanding.tsx');
const landingLoader = landingLoaders['./landing/PublicLanding.tsx'];

const LazyPublicLanding = landingLoader
  ? lazy(async () => {
      const mod = await landingLoader();
      const Component = mod.default ?? mod.PublicLanding ?? SignInFallback;
      return { default: Component };
    })
  : null;

function PublicRoot() {
  const { status } = useAuth();

  if (status === 'loading') {
    return (
      <main
        style={{ minHeight: '100dvh', backgroundColor: 'var(--color-canvas)' }}
        aria-busy="true"
      />
    );
  }

  if (status === 'authenticated') {
    return <Navigate to="/approvals" replace />;
  }

  if (LazyPublicLanding) {
    return (
      <Suspense fallback={<SignInFallback />}>
        <LazyPublicLanding />
      </Suspense>
    );
  }

  return <SignInFallback />;
}

function RequireAuth({ children }: { children: ReactNode }) {
  const { status } = useAuth();
  const location = useLocation();

  if (status === 'loading') {
    return (
      <main style={{ padding: '2rem', color: 'var(--color-ink-muted)' }}>Checking session...</main>
    );
  }

  if (status === 'unauthenticated') {
    return <Navigate to="/" state={{ returnTo: location.pathname }} replace />;
  }

  return <>{children}</>;
}

export function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/" element={<PublicRoot />} />

        <Route
          element={
            <RequireAuth>
              <AppShell />
            </RequireAuth>
          }
        >
          <Route path="/approvals" element={<ApprovalsPage />} />
          <Route path="/requests" element={<RequestsPage />} />

          <Route path="/projects" element={<ProjectsPage />} />
          <Route path="/projects/new" element={<ProjectCreatePage />} />
          <Route path="/projects/:projectId" element={<ProjectDetailPage />} />
          <Route path="/projects/:projectId/settings" element={<ProjectSettingsPage />} />
          <Route path="/projects/:projectId/members" element={<ProjectMembersPage />} />
          <Route
            path="/projects/:projectId/environments/:envId"
            element={<EnvironmentDetailPage />}
          />
          <Route
            path="/projects/:projectId/environments/:envId/secrets"
            element={<EnvironmentSecretsPage />}
          />

          <Route path="/resources" element={<ResourcesPage />} />
          <Route path="/resources/new" element={<ResourceCreatePage />} />
          <Route path="/resources/:resourceId" element={<ResourceDetailPage />} />
          <Route path="/resources/:resourceId/settings" element={<ResourceSettingsPage />} />
          <Route path="/resources/:resourceId/api-keys" element={<ResourceApiKeysPage />} />
          <Route path="/resources/:resourceId/guardians" element={<ResourceGuardiansPage />} />
          <Route path="/resources/:resourceId/secrets" element={<ResourceSecretsPage />} />
          <Route path="/resources/:resourceId/totp" element={<ResourceTotpPage />} />
          <Route path="/resources/:resourceId/audit" element={<ResourceAuditPage />} />

          <Route path="/totp" element={<TotpAccountsPage />} />
          <Route path="/totp/:accountId" element={<TotpAccountDetailPage />} />

          <Route path="/audit" element={<AuditExplorerPage />} />

          <Route path="/account/sessions" element={<SessionsPage />} />
          <Route path="/account/cli-tokens" element={<CliTokensPage />} />
        </Route>

        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </BrowserRouter>
  );
}
