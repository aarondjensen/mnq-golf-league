// Crashes and failed writes, sent to Sentry. Scoring happens on the course, and a crash on a phone
// is otherwise only in a console nobody can open.
//
// OFF unless VITE_SENTRY_DSN is set at build time, and only in a production build.
// The SDK is a dynamic import, so it costs nothing at first paint.
//
// Not sent: user identity, IP, request headers or bodies, breadcrumbs, or the query and
// hash of any address (an email sign-in link carries its code and the address there).

const DSN = import.meta.env?.VITE_SENTRY_DSN;
let sentry = null;
let starting = null;
const queue = [];

const bare = (url) => (typeof url === "string" ? url.split(/[?#]/)[0] : url);

export function scrubEvent(event) {
  if (!event) return event;
  delete event.user;
  delete event.breadcrumbs;
  if (event.request) event.request = { url: bare(event.request.url) };
  return event;
}

export const reportingEnabled = (dsn = DSN, prod = import.meta.env?.PROD) => !!dsn && !!prod;

export function initErrorReporting({ loader = () => import("@sentry/browser"), dsn = DSN, prod = import.meta.env?.PROD, release, platform } = {}) {
  if (!reportingEnabled(dsn, prod) || starting) return starting;
  // Read now: the app may redirect, dropping the hash, before the SDK arrives.
  const testing = typeof location !== "undefined" && location.hash === "#sentry-test";
  starting = loader().then((S) => {
    S.init({
      dsn,
      release,
      environment: "production",
      sendDefaultPii: false,
      tracesSampleRate: 0,
      beforeSend: scrubEvent,
      // Not ours to fix: browser noise, and old chunks disappearing after a deploy.
      ignoreErrors: ["ResizeObserver loop", "Non-Error promise rejection captured", "Failed to fetch dynamically imported module", "Importing a module script failed"],
    });
    if (platform) S.setTag("platform", platform);
    sentry = S;
    while (queue.length) send(...queue.shift());
    // Opening the app with #sentry-test on the address sends one report, to prove the setup.
    if (testing) send(new Error("Sentry test"));
  }).catch(() => { /* reporting must never be the thing that breaks the app */ });
  return starting;
}

function send(err, tags) {
  try {
    sentry.withScope((scope) => {
      if (tags) for (const [k, v] of Object.entries(tags)) scope.setTag(k, String(v));
      if (err?.code) scope.setTag("code", String(err.code));
      sentry.captureException(err instanceof Error ? err : new Error(String(err)));
    });
  } catch { /* same */ }
}

// Safe to call from anywhere, enabled or not. Before the SDK has loaded, reports are held (capped).
export function reportError(err, tags) {
  if (!reportingEnabled()) return;
  if (sentry) return send(err, tags);
  if (queue.length < 20) queue.push([err, tags]);
}
