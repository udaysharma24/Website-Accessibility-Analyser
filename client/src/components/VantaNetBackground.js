'use client';

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';

const MOTION_QUERY = '(prefers-reduced-motion: reduce)';
const SERVER_MOTION_PREFERENCE = Object.freeze({ reducedMotion: true, version: 0 });
let motionPreferenceSnapshot;

function getMotionPreferenceSnapshot() {
  if (typeof window === 'undefined') return SERVER_MOTION_PREFERENCE;

  const reducedMotion = window.matchMedia(MOTION_QUERY).matches;
  if (!motionPreferenceSnapshot || motionPreferenceSnapshot.reducedMotion !== reducedMotion) {
    motionPreferenceSnapshot = {
      reducedMotion,
      version: (motionPreferenceSnapshot?.version ?? 0) + 1,
    };
  }
  return motionPreferenceSnapshot;
}

function subscribeToMotionPreference(onChange) {
  const preference = window.matchMedia(MOTION_QUERY);
  const updatePreference = () => {
    motionPreferenceSnapshot = {
      reducedMotion: preference.matches,
      version: (motionPreferenceSnapshot?.version ?? 0) + 1,
    };
    onChange();
  };

  preference.addEventListener('change', updatePreference);
  return () => preference.removeEventListener('change', updatePreference);
}

const NET_OPTIONS = {
  mouseControls: true,
  touchControls: true,
  gyroControls: false,
  minHeight: 200.0,
  minWidth: 200.0,
  scale: 1.0,
  scaleMobile: 1.0,
  color: 0x3f6eff,
  backgroundColor: 0x151e3c,
  points: 8.0,
  maxDistance: 20.0,
  spacing: 18.0,
  showDots: true,
};

export default function VantaNetBackground({ children }) {
  const backgroundRef = useRef(null);
  const motionPreference = useSyncExternalStore(
    subscribeToMotionPreference,
    getMotionPreferenceSnapshot,
    () => SERVER_MOTION_PREFERENCE,
  );
  const [animationChoice, setAnimationChoice] = useState(() => ({
    preferenceVersion: motionPreference.version,
    enabled: !motionPreference.reducedMotion,
    manuallyPaused: false,
  }));
  const choiceMatchesPreference = animationChoice.preferenceVersion === motionPreference.version;
  const animationEnabled = choiceMatchesPreference
    ? animationChoice.enabled
    : !motionPreference.reducedMotion;
  const manuallyPaused = choiceMatchesPreference && animationChoice.manuallyPaused;
  const [initializationFailed, setInitializationFailed] = useState(false);

  useEffect(() => {
    if (!animationEnabled || !backgroundRef.current) return undefined;

    let active = true;
    let effect;

    async function initializeBackground() {
      try {
        const [THREE, vantaModule] = await Promise.all([
          import('three'),
          import('vanta/dist/vanta.net.min.js'),
        ]);
        if (!active || !backgroundRef.current) return;

        const NET = vantaModule.default;
        effect = NET({
          ...NET_OPTIONS,
          el: backgroundRef.current,
          THREE,
        });

        if (!effect) {
          throw new Error('Vanta NET did not initialize.');
        }

        effect.renderer?.domElement?.setAttribute('aria-hidden', 'true');
        setInitializationFailed(false);
      } catch (error) {
        if (active) {
          console.error('Vanta NET background could not be initialized:', error);
          setInitializationFailed(true);
          setAnimationChoice({
            preferenceVersion: motionPreference.version,
            enabled: false,
            manuallyPaused: false,
          });
        }
      }
    }

    initializeBackground();

    return () => {
      active = false;
      effect?.destroy();
    };
  }, [animationEnabled, motionPreference.version]);

  function toggleAnimation() {
    setInitializationFailed(false);
    const enableAnimation = !animationEnabled;
    setAnimationChoice({
      preferenceVersion: motionPreference.version,
      enabled: enableAnimation,
      manuallyPaused: !enableAnimation,
    });
  }

  const animationButtonText = animationEnabled
    ? 'Pause animation'
    : manuallyPaused
      ? 'Resume animation'
      : 'Enable animation';
  const animationButtonLabel = animationEnabled
    ? 'Pause background animation'
    : manuallyPaused
      ? 'Resume background animation'
      : 'Enable background animation';

  return (
    <main className="relative isolate min-h-screen overflow-hidden bg-[#151e3c]">
      <div
        ref={backgroundRef}
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 z-0 overflow-hidden bg-[#151e3c]"
      />
      <div className="relative z-10 flex min-h-screen items-center justify-center px-4 py-16 sm:px-6">
        {children}
      </div>
      <button
        type="button"
        aria-label={animationButtonLabel}
        aria-pressed={animationEnabled}
        onClick={toggleAnimation}
        className="absolute bottom-4 right-4 z-20 rounded-md border border-white/30 bg-slate-950/80 px-3 py-2 text-sm font-medium text-white shadow-lg backdrop-blur focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-300"
      >
        {animationButtonText}
      </button>
      {initializationFailed && (
        <p role="status" className="sr-only">
          Animated background unavailable. A static background is being used.
        </p>
      )}
    </main>
  );
}
