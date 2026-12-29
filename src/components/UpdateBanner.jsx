// A small card saying a newer build is live, with a Reload button. It never reloads on its own, so nothing
// half-typed is lost. `check` resolves true when the deployed build differs from the one this page is running;
// it is asked when the app comes back to the front and every 10 minutes.
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";

export function UpdateBanner({ check }) {
  const [stale, setStale] = useState(false);

  useEffect(() => {
    if (!import.meta.env.PROD) return undefined;
    let alive = true;
    const run = async () => {
      if (document.visibilityState === "visible" && await check() && alive) setStale(true);
    };
    const timer = setInterval(run, 10 * 60_000);
    document.addEventListener("visibilitychange", run);
    return () => { alive = false; clearInterval(timer); document.removeEventListener("visibilitychange", run); };
  }, [check]);

  if (!stale) return null;
  return createPortal(
    <div role="status" style={{
      position: 'fixed', left: 12, right: 12, bottom: 'calc(env(safe-area-inset-bottom, 0px) + 5rem)', zIndex: 950, maxWidth: 384, margin: '0 auto',
      display: 'flex', alignItems: 'center', gap: 12, padding: '10px 16px', borderRadius: 16,
      background: '#111827', color: '#fff', fontSize: '14px', textAlign: 'left', boxShadow: '0 20px 25px -5px rgba(0,0,0,0.25)',
    }}>
      <span style={{ flex: 1 }}>A new version is available.</span>
      <button type="button" onClick={() => window.location.reload()} style={{
        border: 0, borderRadius: 999, height: 36, padding: '0 16px', background: '#fff', color: '#111827',
        font: 'inherit', fontWeight: 700, cursor: 'pointer',
      }}>Reload</button>
    </div>,
    document.body,
  );
}
