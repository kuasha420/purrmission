import { Suspense, lazy } from 'react';
import type { ComponentType, ReactNode } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router';
import { useAuth } from './auth/AuthContext.js';
import { AppShell } from './components/layout/AppShell.js';
import { SignInFallback } from './pages/SignInFallback.js';
import { WorkspacePlaceholder } from './pages/WorkspacePlaceholder.js';

interface PublicLandingModule {
  default?: ComponentType;
  PublicLanding?: ComponentType;
}

// Discover optional landing module from src/landing/PublicLanding.tsx without hard-coupling.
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
          <Route
            path="/approvals"
            element={
              <WorkspacePlaceholder
                title="Approvals"
                description="Review pending guardian access requests and issue scoped grants."
                requiredCapability="request.queue.view"
              />
            }
          />
          <Route
            path="/requests"
            element={
              <WorkspacePlaceholder
                title="Requests"
                description="Track your pending access requests, approvals, and active grants."
                requiredCapability="request.view-own"
              />
            }
          />

          <Route
            path="/projects"
            element={
              <WorkspacePlaceholder
                title="Projects"
                description="Inspect authorized projects and linked deployment environments."
                requiredCapability="project.view"
              />
            }
          />
          <Route
            path="/projects/new"
            element={
              <WorkspacePlaceholder
                title="New project"
                description="Create a project with scoped environments and access policies."
                requiredCapability="project.create"
              />
            }
          />
          <Route
            path="/projects/:projectId"
            element={
              <WorkspacePlaceholder
                title="Project overview"
                description="View project environments, policy state, and permitted operations."
                requiredCapability="project.view"
              />
            }
          />
          <Route
            path="/projects/:projectId/settings"
            element={
              <WorkspacePlaceholder
                title="Project settings"
                description="Update project configuration and ownership controls."
                requiredCapability="project.update"
              />
            }
          />
          <Route
            path="/projects/:projectId/members"
            element={
              <WorkspacePlaceholder
                title="Project members"
                description="Review and manage writer and reader access for this project."
                requiredCapability="project.members.view"
              />
            }
          />
          <Route
            path="/projects/:projectId/environments/:envId"
            element={
              <WorkspacePlaceholder
                title="Environment overview"
                description="Inspect environment linkage and protected resource metadata."
                requiredCapability="environment.view"
              />
            }
          />
          <Route
            path="/projects/:projectId/environments/:envId/secrets"
            element={
              <WorkspacePlaceholder
                title="Environment secrets"
                description="Browse secret metadata and authorize explicit value reveals."
                requiredCapability="secret.metadata.read"
              />
            }
          />

          <Route
            path="/resources"
            element={
              <WorkspacePlaceholder
                title="Resources"
                description="Browse standalone and environment-linked protected resources."
                requiredCapability="resource.view"
              />
            }
          />
          <Route
            path="/resources/new"
            element={
              <WorkspacePlaceholder
                title="New resource"
                description="Register a protected resource with guardian approval policy."
                requiredCapability="resource.create"
              />
            }
          />
          <Route
            path="/resources/:resourceId"
            element={
              <WorkspacePlaceholder
                title="Resource overview"
                description="Review resource policy, approval mode, and linked controls."
                requiredCapability="resource.view"
              />
            }
          />
          <Route
            path="/resources/:resourceId/settings"
            element={
              <WorkspacePlaceholder
                title="Resource settings"
                description="Manage approval quorum rules and resource lifecycle."
                requiredCapability="resource.policy.manage"
              />
            }
          />
          <Route
            path="/resources/:resourceId/api-keys"
            element={
              <WorkspacePlaceholder
                title="Resource API keys"
                description="List, mint, rotate, and revoke scoped resource credentials."
                requiredCapability="resource.api-key.list"
              />
            }
          />
          <Route
            path="/resources/:resourceId/guardians"
            element={
              <WorkspacePlaceholder
                title="Resource guardians"
                description="Inspect and manage explicit guardian assignments."
                requiredCapability="guardian.view"
              />
            }
          />
          <Route
            path="/resources/:resourceId/secrets"
            element={
              <WorkspacePlaceholder
                title="Resource secrets"
                description="Inspect secret metadata and request or perform explicit reveals."
                requiredCapability="secret.metadata.read"
              />
            }
          />
          <Route
            path="/resources/:resourceId/totp"
            element={
              <WorkspacePlaceholder
                title="Linked TOTP"
                description="Inspect linked authenticator metadata and delegated code use."
                requiredCapability="totp.metadata.read"
              />
            }
          />
          <Route
            path="/resources/:resourceId/audit"
            element={
              <WorkspacePlaceholder
                title="Resource audit"
                description="Review authorization, reveal, and approval events for this resource."
                requiredCapability="audit.queue.read"
              />
            }
          />

          <Route
            path="/totp"
            element={
              <WorkspacePlaceholder
                title="Personal TOTP"
                description="Manage your personal two-factor accounts and delegation policy."
                requiredCapability="totp.metadata.read"
              />
            }
          />
          <Route
            path="/totp/:accountId"
            element={
              <WorkspacePlaceholder
                title="TOTP account"
                description="Generate codes and manage custody settings for this account."
                requiredCapability="totp.metadata.read"
              />
            }
          />

          <Route
            path="/audit"
            element={
              <WorkspacePlaceholder
                title="Audit log"
                description="Inspect correlated security events across your authorized scopes."
                requiredCapability="audit.own.read"
              />
            }
          />

          <Route
            path="/account/sessions"
            element={
              <WorkspacePlaceholder
                title="Web sessions"
                description="Review active browser sessions and revoke unrecognized devices."
                requiredCapability="session.view-own"
              />
            }
          />
          <Route
            path="/account/cli-tokens"
            element={
              <WorkspacePlaceholder
                title="CLI tokens"
                description="Review and revoke Pawthy CLI credentials tied to your account."
                requiredCapability="token.manage-own"
              />
            }
          />
        </Route>

        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </BrowserRouter>
  );
}
