import { useEffect, useRef, useState } from 'react';
import { Link, Outlet, useLocation } from 'react-router';
import { useAuth } from '../../auth/AuthContext.js';
import { useTheme } from '../../styles/ThemeContext.js';
import { AnchoredPopover } from '../primitives/AnchoredPopover.js';
import { registerOpenModal } from '../primitives/modalState.js';
import { useViewTransition } from '../primitives/useViewTransition.js';
import styles from './AppShell.module.css';

interface NavItem {
  label: string;
  to: string;
  matchPrefix: string;
}

const PRIMARY_NAV_ITEMS: readonly NavItem[] = [
  { label: 'Approvals', to: '/approvals', matchPrefix: '/approvals' },
  { label: 'Requests', to: '/requests', matchPrefix: '/requests' },
  { label: 'Projects', to: '/projects', matchPrefix: '/projects' },
  { label: 'Resources', to: '/resources', matchPrefix: '/resources' },
  { label: 'TOTP', to: '/totp', matchPrefix: '/totp' },
  { label: 'Audit', to: '/audit', matchPrefix: '/audit' },
];

function isRouteActive(pathname: string, matchPrefix: string): boolean {
  return pathname === matchPrefix || pathname.startsWith(`${matchPrefix}/`);
}

export function AppShell() {
  const { session, logout } = useAuth();
  const { resolvedTheme, toggleTheme } = useTheme();
  const { pathname } = useLocation();
  const { navigateWithTransition } = useViewTransition();
  const drawerRef = useRef<HTMLDialogElement>(null);
  const releaseDrawerModalRef = useRef<(() => void) | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);

  const openDrawer = () => {
    const dialog = drawerRef.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    releaseDrawerModalRef.current = registerOpenModal();
    setDrawerOpen(true);
  };

  const closeDrawer = () => {
    const dialog = drawerRef.current;
    if (!dialog || !dialog.open) return;
    dialog.close();
  };

  useEffect(() => {
    const dialog = drawerRef.current;
    if (!dialog) return;

    const handleClose = () => {
      releaseDrawerModalRef.current?.();
      releaseDrawerModalRef.current = null;
      setDrawerOpen(false);
    };

    // Fallback backdrop click dismissal for browsers without native closedby="any".
    // Require both pointerdown and pointerup outside the drawer so text-selection drags never dismiss it.
    let pressedOutside = false;
    const isOutsideDrawer = (event: PointerEvent): boolean => {
      const rect = dialog.getBoundingClientRect();
      return (
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom
      );
    };

    const handlePointerDown = (event: PointerEvent) => {
      if (typeof HTMLDialogElement !== 'undefined' && 'closedBy' in HTMLDialogElement.prototype) {
        return;
      }
      pressedOutside = isOutsideDrawer(event);
    };

    const handlePointerUp = (event: PointerEvent) => {
      if (typeof HTMLDialogElement !== 'undefined' && 'closedBy' in HTMLDialogElement.prototype) {
        return;
      }
      if (pressedOutside && isOutsideDrawer(event) && dialog.open) {
        dialog.close();
      }
      pressedOutside = false;
    };

    dialog.addEventListener('close', handleClose);
    dialog.addEventListener('pointerdown', handlePointerDown);
    dialog.addEventListener('pointerup', handlePointerUp);
    return () => {
      dialog.removeEventListener('close', handleClose);
      dialog.removeEventListener('pointerdown', handlePointerDown);
      dialog.removeEventListener('pointerup', handlePointerUp);
      releaseDrawerModalRef.current?.();
      releaseDrawerModalRef.current = null;
    };
  }, []);

  const handleNavClick = (event: React.MouseEvent<HTMLAnchorElement>, to: string) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
      return;
    }
    event.preventDefault();
    closeDrawer();
    void navigateWithTransition(to);
  };

  const displayName = session?.user.globalName ?? session?.user.username ?? 'Operator';
  const nextThemeLabel =
    resolvedTheme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme';

  return (
    <div className={styles.shell}>
      <header className={styles.header}>
        <div className={styles.headerInner}>
          <div className={styles.brandGroup}>
            <Link
              to="/approvals"
              className={styles.wordmark}
              onClick={(event) => handleNavClick(event, '/approvals')}
            >
              <span className={styles.wordmarkMark} aria-hidden="true" />
              <span>Purrmission</span>
            </Link>

            <nav className={styles.desktopNav} aria-label="Primary">
              <ul className={styles.navList}>
                {PRIMARY_NAV_ITEMS.map((item) => {
                  const active = isRouteActive(pathname, item.matchPrefix);
                  return (
                    <li key={item.to}>
                      <Link
                        to={item.to}
                        className={styles.navLink}
                        aria-current={active ? 'page' : undefined}
                        onClick={(event) => handleNavClick(event, item.to)}
                      >
                        {item.label}
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </nav>
          </div>

          <div className={styles.actions}>
            <button
              type="button"
              className={styles.iconButton}
              onClick={toggleTheme}
              aria-label={nextThemeLabel}
              title={nextThemeLabel}
            >
              {resolvedTheme === 'dark' ? (
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <circle cx="8" cy="8" r="3.2" stroke="currentColor" strokeWidth="1.5" />
                  <path
                    d="M8 1.5V3M8 13V14.5M1.5 8H3M13 8H14.5M3.4 3.4L4.5 4.5M11.5 11.5L12.6 12.6M12.6 3.4L11.5 4.5M4.5 11.5L3.4 12.6"
                    stroke="currentColor"
                    strokeWidth="1.4"
                    strokeLinecap="round"
                  />
                </svg>
              ) : (
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path
                    d="M12.9 10.2A5.5 5.5 0 0 1 5.8 3.1a5.5 5.5 0 1 0 7.1 7.1Z"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinejoin="round"
                  />
                </svg>
              )}
            </button>

            <AnchoredPopover
              label="Account options"
              align="end"
              triggerClassName={styles.accountTrigger}
              triggerAriaLabel={`Account menu for ${displayName}`}
              triggerLabel={<span>{displayName}</span>}
            >
              {({ close }) => (
                <div className={styles.accountMenu}>
                  <div className={styles.accountMeta}>
                    <div className={styles.accountName}>{displayName}</div>
                    {session?.discordUserId ? (
                      <div className={styles.accountId}>{session.discordUserId}</div>
                    ) : null}
                  </div>
                  <Link
                    to="/account/sessions"
                    className={styles.accountItem}
                    onClick={(event) => {
                      close();
                      handleNavClick(event, '/account/sessions');
                    }}
                  >
                    Web sessions
                  </Link>
                  <Link
                    to="/account/cli-tokens"
                    className={styles.accountItem}
                    onClick={(event) => {
                      close();
                      handleNavClick(event, '/account/cli-tokens');
                    }}
                  >
                    CLI tokens
                  </Link>
                  <button
                    type="button"
                    className={`${styles.accountItem} ${styles.accountItemDanger}`}
                    onClick={() => {
                      close();
                      void logout();
                    }}
                  >
                    Sign out
                  </button>
                </div>
              )}
            </AnchoredPopover>

            <button
              type="button"
              className={styles.menuTrigger}
              aria-label="Open navigation menu"
              aria-expanded={drawerOpen}
              aria-controls="mobile-navigation-drawer"
              onClick={openDrawer}
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path
                  d="M2.5 4.25H13.5M2.5 8H13.5M2.5 11.75H13.5"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                />
              </svg>
              <span>Menu</span>
            </button>
          </div>
        </div>
      </header>

      <dialog
        ref={drawerRef}
        id="mobile-navigation-drawer"
        className={styles.drawer}
        closedby="any"
        aria-label="Navigation"
      >
        <div className={styles.drawerHeader}>
          <span className={styles.wordmark}>
            <span className={styles.wordmarkMark} aria-hidden="true" />
            <span>Purrmission</span>
          </span>
          <button
            type="button"
            className={styles.iconButton}
            aria-label="Close navigation menu"
            autoFocus
            onClick={closeDrawer}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
              <path
                d="M3.5 3.5L12.5 12.5M12.5 3.5L3.5 12.5"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
              />
            </svg>
          </button>
        </div>

        <nav className={styles.drawerNav} aria-label="Mobile navigation">
          {PRIMARY_NAV_ITEMS.map((item) => {
            const active = isRouteActive(pathname, item.matchPrefix);
            return (
              <Link
                key={item.to}
                to={item.to}
                className={styles.drawerLink}
                aria-current={active ? 'page' : undefined}
                onClick={(event) => handleNavClick(event, item.to)}
              >
                {item.label}
              </Link>
            );
          })}
        </nav>

        <div className={styles.drawerFooter}>
          <div className={styles.drawerAccountMeta}>
            <div className={styles.accountName}>{displayName}</div>
            {session?.discordUserId ? (
              <div className={styles.accountId}>{session.discordUserId}</div>
            ) : null}
          </div>
          <Link
            to="/account/sessions"
            className={styles.drawerLink}
            aria-current={isRouteActive(pathname, '/account/sessions') ? 'page' : undefined}
            onClick={(event) => handleNavClick(event, '/account/sessions')}
          >
            Web sessions
          </Link>
          <Link
            to="/account/cli-tokens"
            className={styles.drawerLink}
            aria-current={isRouteActive(pathname, '/account/cli-tokens') ? 'page' : undefined}
            onClick={(event) => handleNavClick(event, '/account/cli-tokens')}
          >
            CLI tokens
          </Link>
          <button
            type="button"
            className={`${styles.accountItem} ${styles.accountItemDanger}`}
            onClick={() => {
              closeDrawer();
              void logout();
            }}
          >
            Sign out
          </button>
        </div>
      </dialog>

      <main className={styles.main}>
        <Outlet />
      </main>
    </div>
  );
}
