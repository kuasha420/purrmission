import { useCallback, useEffect, useRef } from 'react';
import type { MouseEvent } from 'react';
import { useLocation } from 'react-router';
import { buildDiscordLoginUrl, extractReturnToFromLocationState } from '../auth/AuthContext.js';
import { mountLandingEngine } from './landingEngine.js';
import type { LandingController, LandingStageRefs } from './landingEngine.js';
import './landing.css';

const LAYER_BASE = '/landing/layers';

export function PublicLanding() {
  const location = useLocation();
  const loginHref = buildDiscordLoginUrl(extractReturnToFromLocationState(location.state), 'login');

  const rootRef = useRef<HTMLDivElement>(null);
  const scrollTrackRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLElement>(null);
  const loaderRef = useRef<HTMLDivElement>(null);
  const coverTitleWrapRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const controllerRef = useRef<LandingController | null>(null);

  const scene1Ref = useRef<HTMLDivElement>(null);
  const scene2Ref = useRef<HTMLDivElement>(null);
  const scene3Ref = useRef<HTMLDivElement>(null);
  const scene4Ref = useRef<HTMLDivElement>(null);
  const scene5Ref = useRef<HTMLDivElement>(null);

  const s1SceneRef = useRef<HTMLImageElement>(null);
  const s1MidRef = useRef<HTMLImageElement>(null);
  const s1NearRef = useRef<HTMLImageElement>(null);
  const s2SceneRef = useRef<HTMLImageElement>(null);
  const s2MidRef = useRef<HTMLImageElement>(null);
  const s2NearRef = useRef<HTMLImageElement>(null);
  const s3SceneRef = useRef<HTMLImageElement>(null);
  const s3MidRef = useRef<HTMLImageElement>(null);
  const s3NearRef = useRef<HTMLImageElement>(null);
  const s4SceneRef = useRef<HTMLImageElement>(null);
  const s4MidRef = useRef<HTMLImageElement>(null);
  const s4NearRef = useRef<HTMLImageElement>(null);
  const s5SceneRef = useRef<HTMLImageElement>(null);
  const s5MidRef = useRef<HTMLImageElement>(null);
  const s5NearRef = useRef<HTMLImageElement>(null);

  const t12LeftRef = useRef<HTMLImageElement>(null);
  const t12RightRef = useRef<HTMLImageElement>(null);
  const w23PillarRef = useRef<HTMLImageElement>(null);
  const w34BeamRef = useRef<HTMLImageElement>(null);
  const w45BulkheadRef = useRef<HTMLImageElement>(null);

  const beat2Ref = useRef<HTMLElement>(null);
  const beat3Ref = useRef<HTMLElement>(null);
  const beat4Ref = useRef<HTMLElement>(null);
  const beat5Ref = useRef<HTMLElement>(null);

  useEffect(() => {
    const root = rootRef.current;
    const scrollTrack = scrollTrackRef.current;
    const header = headerRef.current;
    const loader = loaderRef.current;
    const coverTitleWrap = coverTitleWrapRef.current;
    const scene1 = scene1Ref.current;
    const scene2 = scene2Ref.current;
    const scene3 = scene3Ref.current;
    const scene4 = scene4Ref.current;
    const scene5 = scene5Ref.current;
    const s1Scene = s1SceneRef.current;
    const s1Mid = s1MidRef.current;
    const s1Near = s1NearRef.current;
    const s2Scene = s2SceneRef.current;
    const s2Mid = s2MidRef.current;
    const s2Near = s2NearRef.current;
    const s3Scene = s3SceneRef.current;
    const s3Mid = s3MidRef.current;
    const s3Near = s3NearRef.current;
    const s4Scene = s4SceneRef.current;
    const s4Mid = s4MidRef.current;
    const s4Near = s4NearRef.current;
    const s5Scene = s5SceneRef.current;
    const s5Mid = s5MidRef.current;
    const s5Near = s5NearRef.current;
    const t12Left = t12LeftRef.current;
    const t12Right = t12RightRef.current;
    const w23Pillar = w23PillarRef.current;
    const w34Beam = w34BeamRef.current;
    const w45Bulkhead = w45BulkheadRef.current;
    const beat2 = beat2Ref.current;
    const beat3 = beat3Ref.current;
    const beat4 = beat4Ref.current;
    const beat5 = beat5Ref.current;

    if (
      !root ||
      !scrollTrack ||
      !header ||
      !loader ||
      !coverTitleWrap ||
      !scene1 ||
      !scene2 ||
      !scene3 ||
      !scene4 ||
      !scene5 ||
      !s1Scene ||
      !s1Mid ||
      !s1Near ||
      !s2Scene ||
      !s2Mid ||
      !s2Near ||
      !s3Scene ||
      !s3Mid ||
      !s3Near ||
      !s4Scene ||
      !s4Mid ||
      !s4Near ||
      !s5Scene ||
      !s5Mid ||
      !s5Near ||
      !t12Left ||
      !t12Right ||
      !w23Pillar ||
      !w34Beam ||
      !w45Bulkhead ||
      !beat2 ||
      !beat3 ||
      !beat4 ||
      !beat5
    ) {
      return undefined;
    }

    const refs: LandingStageRefs = {
      root,
      scrollTrack,
      header,
      loader,
      coverTitleWrap,
      scenes: { 1: scene1, 2: scene2, 3: scene3, 4: scene4, 5: scene5 },
      layers: {
        s1Scene,
        s1Mid,
        s1Near,
        s2Scene,
        s2Mid,
        s2Near,
        s3Scene,
        s3Mid,
        s3Near,
        s4Scene,
        s4Mid,
        s4Near,
        s5Scene,
        s5Mid,
        s5Near,
        t12Left,
        t12Right,
        w23Pillar,
        w34Beam,
        w45Bulkhead,
      },
      beats: { 2: beat2, 3: beat3, 4: beat4, 5: beat5 },
    };

    const controller = mountLandingEngine(refs);
    controllerRef.current = controller;

    return () => {
      controller.destroy();
      controllerRef.current = null;
    };
  }, []);

  const openSignInDialog = useCallback(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) {
      dialog.showModal();
    }
  }, []);

  const closeSignInDialog = useCallback(() => {
    const dialog = dialogRef.current;
    if (dialog && dialog.open) {
      dialog.close('cancel');
    }
  }, []);

  const handleDialogClick = useCallback((event: MouseEvent<HTMLDialogElement>) => {
    const dialog = dialogRef.current;
    if (dialog && event.target === dialog) {
      dialog.close('backdrop');
    }
  }, []);

  const handleScrollTop = useCallback(() => {
    controllerRef.current?.scrollToTop();
  }, []);

  return (
    <div ref={rootRef} className="landing-root">
      <div id="stage-loader" ref={loaderRef} aria-hidden="true">
        Purrmission
      </div>

      <header ref={headerRef} className="landing-header" aria-label="Primary">
        <button
          type="button"
          className="landing-wordmark"
          onClick={handleScrollTop}
          aria-label="Purrmission, return to top"
        >
          Purrmission
        </button>
        <button type="button" className="landing-cta-header" onClick={openSignInDialog}>
          Sign in
        </button>
      </header>

      <main className="landing-stage" aria-label="Purrmission overview">
        <div className="landing-frame">
          <div ref={scene1Ref} className="landing-scene" data-scene="1">
            <img
              ref={s1SceneRef}
              className="landing-layer landing-layer--scene"
              src={`${LAYER_BASE}/s1-scene-3840.webp`}
              alt="Subterranean obsidian vault corridor leading to a warm brass circular vault door"
              fetchPriority="high"
            />
            <img
              ref={s1MidRef}
              className="landing-layer landing-layer--mid"
              src={`${LAYER_BASE}/s1-mid-3840.webp`}
              alt=""
              aria-hidden="true"
            />
            <div ref={coverTitleWrapRef} className="landing-cover-title-wrap">
              <h1 className="cover-title">Purrmission</h1>
            </div>
            <img
              ref={s1NearRef}
              className="landing-layer landing-layer--near"
              src={`${LAYER_BASE}/s1-near-3840.webp`}
              alt=""
              aria-hidden="true"
              fetchPriority="high"
            />
          </div>

          <img
            ref={t12LeftRef}
            className="landing-wipe-layer landing-wipe-layer--t12"
            src={`${LAYER_BASE}/t12-door-left-3840.webp`}
            alt=""
            aria-hidden="true"
          />
          <img
            ref={t12RightRef}
            className="landing-wipe-layer landing-wipe-layer--t12"
            src={`${LAYER_BASE}/t12-door-right-3840.webp`}
            alt=""
            aria-hidden="true"
          />

          <div ref={scene2Ref} className="landing-scene" data-scene="2">
            <img
              ref={s2SceneRef}
              className="landing-layer landing-layer--scene"
              src={`${LAYER_BASE}/s2-scene-3840.webp`}
              alt="Vault checkpoint chamber with a circular brushed-brass mechanical iris interlock gate"
            />
            <img
              ref={s2MidRef}
              className="landing-layer landing-layer--mid"
              src={`${LAYER_BASE}/s2-mid-3840.webp`}
              alt=""
              aria-hidden="true"
            />
            <img
              ref={s2NearRef}
              className="landing-layer landing-layer--near"
              src={`${LAYER_BASE}/s2-near-3840.webp`}
              alt=""
              aria-hidden="true"
            />
          </div>

          <img
            ref={w23PillarRef}
            className="landing-wipe-layer landing-wipe-layer--w23"
            src={`${LAYER_BASE}/w23-pillar-3840.webp`}
            alt=""
            aria-hidden="true"
          />

          <div ref={scene3Ref} className="landing-scene" data-scene="3">
            <img
              ref={s3SceneRef}
              className="landing-layer landing-layer--scene"
              src={`${LAYER_BASE}/s3-scene-3840.webp`}
              alt="Dual brushed-brass mechanical tumbler vaults separated behind heavy beveled glass"
            />
            <img
              ref={s3MidRef}
              className="landing-layer landing-layer--mid"
              src={`${LAYER_BASE}/s3-mid-3840.webp`}
              alt=""
              aria-hidden="true"
            />
            <img
              ref={s3NearRef}
              className="landing-layer landing-layer--near"
              src={`${LAYER_BASE}/s3-near-3840.webp`}
              alt=""
              aria-hidden="true"
            />
          </div>

          <img
            ref={w34BeamRef}
            className="landing-wipe-layer landing-wipe-layer--w34"
            src={`${LAYER_BASE}/w34-beam-3840.webp`}
            alt=""
            aria-hidden="true"
          />

          <div ref={scene4Ref} className="landing-scene" data-scene="4">
            <img
              ref={s4SceneRef}
              className="landing-layer landing-layer--scene"
              src={`${LAYER_BASE}/s4-scene-3840.webp`}
              alt="Brushed-steel and brass pneumatic transfer rail carrying a sealed brass credential capsule"
            />
            <img
              ref={s4MidRef}
              className="landing-layer landing-layer--mid"
              src={`${LAYER_BASE}/s4-mid-3840.webp`}
              alt=""
              aria-hidden="true"
            />
            <img
              ref={s4NearRef}
              className="landing-layer landing-layer--near landing-layer--top-origin"
              src={`${LAYER_BASE}/s4-near-3840.webp`}
              alt=""
              aria-hidden="true"
            />
          </div>

          <img
            ref={w45BulkheadRef}
            className="landing-wipe-layer landing-wipe-layer--w45"
            src={`${LAYER_BASE}/w45-bulkhead-3840.webp`}
            alt=""
            aria-hidden="true"
          />

          <div ref={scene5Ref} className="landing-scene" data-scene="5">
            <img
              ref={s5SceneRef}
              className="landing-layer landing-layer--scene"
              src={`${LAYER_BASE}/s5-scene-3840.webp`}
              alt="Symmetrical obsidian audit chamber with rows of brass-inlaid ledger monoliths along an amber channel"
            />
            <img
              ref={s5MidRef}
              className="landing-layer landing-layer--mid"
              src={`${LAYER_BASE}/s5-mid-3840.webp`}
              alt=""
              aria-hidden="true"
            />
            <img
              ref={s5NearRef}
              className="landing-layer landing-layer--near landing-layer--top-origin"
              src={`${LAYER_BASE}/s5-near-3840.webp`}
              alt=""
              aria-hidden="true"
            />
          </div>
        </div>
      </main>

      <div className="landing-copy-stage">
        <section
          ref={beat2Ref}
          className="landing-beat landing-beat--left"
          aria-label="Approval gate"
        >
          <h2>Every secret waits for a real person</h2>
          <p>
            Automated scripts and teammates never pull production keys on sight. Purrmission holds
            the request in Discord until an assigned guardian approves or denies it.
          </p>
        </section>

        <section
          ref={beat3Ref}
          className="landing-beat landing-beat--right"
          aria-label="Dual-custody two-factor authentication"
        >
          <h2>Personal custody for every two-factor seed</h2>
          <p>
            Keep TOTP credentials encrypted under your own ownership while delegating bounded access
            to shared resources. One-time codes stay separated from the underlying secret.
          </p>
        </section>

        <section
          ref={beat4Ref}
          className="landing-beat landing-beat--center-top"
          aria-label="Ephemeral scoped grants"
        >
          <h2>Sync secrets to Pawthy without standing keys</h2>
          <p>
            One-time reveals and short-lived scoped tokens write directly to your local environment
            and expire on schedule. Nothing lingers on disk after the job finishes.
          </p>
        </section>

        <section
          ref={beat5Ref}
          className="landing-beat landing-beat--finale"
          aria-label="Immutable audit chamber"
        >
          <h2>Every grant recorded in one ledger</h2>
          <p>
            Review pending approvals, linked 2FA custodianship, and immutable access logs from one
            workspace. Sign in with Discord to enter the vault.
          </p>
          <div className="landing-finale-actions">
            <button type="button" className="landing-cta-primary" onClick={openSignInDialog}>
              Sign in with Discord
            </button>
          </div>
        </section>
      </div>

      <div ref={scrollTrackRef} className="landing-scroll-track" aria-hidden="true" />

      <dialog
        ref={dialogRef}
        className="landing-dialog"
        aria-labelledby="landing-signin-title"
        onClick={handleDialogClick}
      >
        <div className="landing-dialog-body">
          <h2 id="landing-signin-title" className="landing-dialog-title">
            Sign in with Discord
          </h2>
          <p className="landing-dialog-copy">
            Purrmission requests only your Discord identity (identify scope) to verify guardian and
            owner permissions. It never reads messages or posts on your behalf.
          </p>
          <div className="landing-dialog-actions">
            <button type="button" className="landing-cta-secondary" onClick={closeSignInDialog}>
              Cancel
            </button>
            <a className="landing-cta-primary" href={loginHref}>
              Continue to Discord
            </a>
          </div>
        </div>
      </dialog>
    </div>
  );
}

export default PublicLanding;
