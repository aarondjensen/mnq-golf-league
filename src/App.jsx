import { useState, useEffect, useRef, useCallback, useMemo, lazy, Suspense } from "react";
import { db, LF, CURRENT_SEASON, subscribePendingWrites, LEAGUE_ID, _auth, _googleProvider, nativeGoogleSignIn, nativeAppleSignIn, NATIVE_APPLE_ENABLED, nativeAuthSignOut, deleteAccount, onAuthStateChanged, signInWithPopup, signInWithRedirect, getRedirectResult, signInWithEmailAndPassword, createUserWithEmailAndPassword, fetchSignInMethodsForEmail, signOut, updateProfile, sendPasswordResetEmail } from "./firebase";
import { Capacitor } from "@capacitor/core";
import { K, applyTheme, getCSS, FS, FW } from "./theme";
import { LoadingPanel } from "./components/ui";
import { I } from "./components/icons";
import { calcPlayerHcp } from "./lib/handicap";
import { classifyScoreHole } from "./lib/individualRounds";
import { DEFAULT_SCORING, serializeSeedWeeks, deserializeLeagueConfig } from "./lib/leagueConfig";
import { weekFullyAttested } from "./lib/matches";
import { attesterPids } from "./lib/attest";
import { startNewSeason } from "./lib/seasonRollover";
import { seasonChampion } from "./lib/champion";
import { isSeasonComplete } from "./lib/seasonPhase";
import { usePullToRefresh } from "./lib/usePullToRefresh";
import { computeUpcomingBanner } from "./lib/upcomingBanner";
import { autoSeedIfReady as autoSeedIfReadyLib } from "./lib/scheduleAutoSeed";
import { LoadingScreen, AuthScreen, JoinScreen } from "./pages/Auth";
import ErrorBoundary from "./ErrorBoundary";
import { Popup } from "./components/Popup";
import { UpdateBanner } from "./components/UpdateBanner";

// Fix #2: Lazy-load page components — Vite will code-split each into its own chunk.
// Only the active tab's code is downloaded and parsed on navigation.
// ── Retry helper for lazy() route imports ────────────────────────────
// Dynamic import() can fail transiently on slow/flaky mobile networks —
// the chunk request times out, the promise rejects, React's Suspense
// catches it and bails. Visible symptom: tab is tapped, screen briefly
// flashes the fallback, then reverts to the previously-rendered tab.
// Tapping the tab again often succeeds because the browser has cached
// the in-flight request.
//
// This helper retries up to 3 times with a 400ms backoff on each attempt.
// React only sees the eventual resolve/reject, so it's transparent to
// the Suspense boundary. Production tradeoff: a hard failure now takes
// ~1.2s to surface instead of immediate, but immediate failure was
// invisible to the user anyway (screen just stayed put), so the trade
// is strictly positive.
const lazyWithRetry = (importFn) => lazy(async () => {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await importFn();
    } catch (err) {
      lastErr = err;
      if (attempt < 2) {
        await new Promise(r => setTimeout(r, 400));
      }
    }
  }
  throw lastErr;
});

const StandingsView = lazyWithRetry(() => import("./pages/Standings"));
const LiveScoringView = lazyWithRetry(() => import("./pages/Scoring"));
const ScheduleView = lazyWithRetry(() => import("./pages/Schedule"));
const PlayersView = lazyWithRetry(() => import("./pages/Players"));
const StatsView = lazyWithRetry(() => import("./pages/Stats"));
const CTPView = lazyWithRetry(() => import("./pages/CTP"));
const AdminView = lazyWithRetry(() => import("./pages/Admin"));
const NotificationsSettings = lazyWithRetry(() => import("./pages/NotificationsSettings"));

// ── Route chunk warm-up ──────────────────────────────────────────────────
// Code splitting cut the initial bundle, but it also put the landing tab's
// chunk behind a SERIAL round trip: React can't request Standings-<hash>.js
// until the app has booted, auth has resolved, league_members has come back
// and the <Suspense> boundary actually mounts. On a phone that's an extra
// fetch tacked onto the end of the slowest part of startup — and the user
// stares at the Suspense fallback for it.
//
// Kicking the import off here, at module scope, moves that fetch to the
// front and lets it run CONCURRENTLY with auth and the Firestore
// subscriptions. Nothing awaits it: `lazy()` and a bare `import()` of the
// same specifier resolve to the same module-registry entry, so React picks
// up whatever is already in flight (or done) when it mounts. By the time
// membersLoaded flips, the chunk is usually already parsed.
//
// We warm the tab the URL hash actually points at, not just Standings —
// notification deep links open #scoring, and warming the wrong chunk would
// be strictly worse than warming none.
const ROUTE_CHUNKS = {
  standings: () => import("./pages/Standings"),
  scoring: () => import("./pages/Scoring"),
  schedule: () => import("./pages/Schedule"),
  players: () => import("./pages/Players"),
  stats: () => import("./pages/Stats"),
  ctp: () => import("./pages/CTP"),
  admin: () => import("./pages/Admin"),
  notifications: () => import("./pages/NotificationsSettings"),
};

// Swallow rejections: this is a speculative fetch. A failure here must not
// surface as an unhandled rejection — lazyWithRetry still owns the real
// load, with its own retry/backoff, when the boundary mounts.
const warmRouteChunk = (tab) => { ROUTE_CHUNKS[tab]?.().catch(() => {}); };

{
  const hash = typeof window !== "undefined"
    ? window.location.hash.replace("#", "").toLowerCase()
    : "";
  warmRouteChunk(ROUTE_CHUNKS[hash] ? hash : "standings");
}


// The season this app is playing, and the localStorage key for the historical
// rounds cache. Both were declared inside the component, which made them look
// like dependencies to every hook that read them. They depend on nothing the
// component holds, so they are constants at module scope, where they belong.
const histCacheKey = (season) => `mnq_hist_rounds_v1_${LEAGUE_ID}_${season}`;

// Which tab the URL hash is asking for. Reads window and nothing else, so it
// lives at module scope — inside the component it looked like a dependency to
// the hashchange effect, which would have re-bound the listener on every render.
const VALID_TABS = ["standings", "scoring", "schedule", "players", "stats", "ctp", "admin", "notifications"];
const getTabFromHash = () => {
  const hash = window.location.hash.replace("#", "").toLowerCase();
  return VALID_TABS.includes(hash) ? hash : "standings";
};

export default function GolfLeagueApp() {
  const [authUser, setAuthUser] = useState(undefined);
  const [leagueUser, setLeagueUser] = useState(null);
  const [authLoading, setAuthLoading] = useState(true);

  const [players, setPlayers] = useState([]);
  const [teams, setTeams] = useState([]);
  const [schedule, setSchedule] = useState([]);
  // Attendance flags — players announcing in advance that they will be
  // absent or making up a future week. Keyed by `w${week}_p${pid}` so
  // lookups from Schedule.jsx are O(1). Values: { status: "absent" |
  // "makeup", markedAt, markedBy }. See Schedule.jsx for the UI side
  // (Mark Out button + confirmation popup). Phase 1: announce only —
  // Live Scoring and match calc don't yet read from this collection.
  const [attendance, setAttendance] = useState({});
  // dataLoaded tracks whether each Firestore subscription has fired at
  // least once. Pages use it to choose between SkeletonList (cold-start
  // first paint, data still en route) and EmptyState (data fetched,
  // genuinely empty). Without this, the cold-start path briefly
  // renders the empty state before the snapshot arrives — visible flash
  // on slow connections.
  const [dataLoaded, setDataLoaded] = useState({
    players: false,
    teams: false,
    schedule: false,
  });
  const [courseData, setCourseData] = useState(null);
  // False until the first course snapshot, so pages can tell "still loading"
  // from "nobody has set up a course".
  const [courseLoaded, setCourseLoaded] = useState(false);
  const [scoringRules, setScoringRules] = useState(DEFAULT_SCORING);
  const [holeScores, setHoleScores] = useState({});
  const [ctpData, setCtpData] = useState([]);
  const [matchResults, setMatchResults] = useState([]);
  // Signature + attestation records for playoff individual groups. Separate
  // collection from match results — see lib/league.js:indivGroupKey for why a
  // teamless record can't safely share league_match_results.
  const [groupResults, setGroupResults] = useState([]);
  // Casual tee times outside the official schedule ("fun" rounds). Their
  // own collection, NOT league_schedule rows with a flag — see the header
  // comment in lib/funRounds.js for why the isolation is structural. The
  // practical upshot here: nothing downstream of `schedule` needs to know
  // this state exists, and no season math can accidentally read it.
  const [funRounds, setFunRounds] = useState([]);
  // Fun-round scorecards — one doc per (round, player), keyed by ROUND
  // id with no week anywhere in the shape. That's what keeps them out of
  // the handicap and stats pipelines, which read league_hole_scores.
  // See the boundary note at the top of lib/funScores.js.
  const [funScores, setFunScores] = useState([]);
  const [leagueConfig, setLeagueConfig] = useState({ name: `Golf League ${CURRENT_SEASON}`, year: CURRENT_SEASON });
  // CURRENT_SEASON is only the fallback for a config that has never been rolled
  // over; "Start new season" writes config.season.
  const season = leagueConfig.season || CURRENT_SEASON;
  const [configLoaded, setConfigLoaded] = useState(false);
  const loadedSeasonRef = useRef(null);

  // ── Latest-state ref for autoSeedIfReady ──
  // Replaces the previous three separate refs (scheduleRef,
  // matchResultsRef, holeScoresRef) with one consolidated ref. Updated
  // via useEffect after every state change so the ref always reflects
  // the most recent committed state.
  //
  // Why it exists at all
  // ────────────────────
  // Callers like saveLeagueConfig do `setTimeout(() => autoSeedIfReady(0), 0)`.
  // If the autoSeedIfReady wrapper had `leagueConfig` in its useCallback
  // deps and read state via closure, the setTimeout would fire the OLD
  // wrapper (captured at save-call time, before setLeagueConfig had
  // propagated), and that wrapper's closure would have the OLD config —
  // so autoSeedIfReady wouldn't see the very change that triggered it.
  // Reading state from a ref at call time sidesteps this: regardless of
  // when the wrapper was created, it sees the latest state.
  //
  // Why one ref instead of three
  // ────────────────────────────
  // Bundling into one object means one useEffect, one place to add a
  // new field if autoSeedIfReady ever needs more state, and the ref's
  // shape mirrors the lib function's parameter shape exactly. Cuts
  // App.jsx's hook count and makes the relationship explicit.
  //
  // Why the wrapper now has empty deps
  // ─────────────────────────────────
  // The wrapper is stable across renders. autoSeedIfReady is passed as
  // a prop to multiple page components (Scoring, Schedule, Admin) — a
  // stable identity means those components don't see prop churn on every
  // realtime subscription update. They previously got a new wrapper
  // identity any time teams or leagueConfig changed.
  const autoSeedStateRef = useRef({});
  useEffect(() => {
    autoSeedStateRef.current = { schedule, matchResults, holeScores, teams, leagueConfig, players, course: courseData, scoringRules };
  }, [schedule, matchResults, holeScores, teams, leagueConfig, players, courseData, scoringRules]);

  const [members, setMembers] = useState([]);
  const [membersLoaded, setMembersLoaded] = useState(false);
  // The flag itself is never rendered — only the setter is called, to drive the
  // sync banner through a ref. Holding the slot keeps useState's shape.
  const [, setSyncing] = useState(false);
  const [liveWeek, setLiveWeek] = useState(null);
  const [tab, setTabState] = useState(getTabFromHash);
  const setTab = (newTab) => {
    setTabState(newTab);
    window.location.hash = newTab;
  };

  // Listen for browser back/forward
  useEffect(() => {
    const onHashChange = () => setTabState(getTabFromHash());
    window.addEventListener("hashchange", onHashChange);
    if (!window.location.hash) window.location.hash = "standings";
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  // ── Push notification foreground handler ─────────────────────────────
  // Mounts once at app start. When the app is in the foreground, FCM
  // delivers messages via onMessage (NOT the SW's onBackgroundMessage),
  // and Chrome/Firefox don't auto-show a notification UI for those. This
  // handler bridges that gap by manually calling showNotification on the
  // SW registration, so the user sees the same banner either way.
  // Safe to run on every page including unauthed — the helper bails
  // internally if FCM isn't supported.
  //
  // Note: previously this also called clearAppBadge() unconditionally
  // on app mount. That's no longer correct — under the new "pending
  // actions" badge model, opening the app doesn't dismiss obligations.
  // The badge is now reconciled to pendingAttestCount via a separate
  // useEffect that fires whenever that count changes, including on mount.
  useEffect(() => {
    import("./lib/notifications").then(mod => mod.initForegroundNotifications());
  }, []);

  // ── Native splash dismiss ────────────────────────────────────────────
  // The native splash is configured launchAutoHide:false, so it stays up
  // until we explicitly hide it — guaranteeing it covers the WebView until
  // React has actually painted, with no blank flash and no reliance on a
  // guessed timer (the auto-hide timer proved unreliable on Android 12+).
  // This effect runs after the first render commits, so by the time we
  // hide the splash the app shell (LoadingScreen / AuthScreen / app) is
  // already on screen. No-op on web, where there is no native splash.
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    import("@capacitor/splash-screen")
      .then(({ SplashScreen }) => SplashScreen.hide())
      .catch((e) => console.warn("SplashScreen.hide failed:", e?.message || e));
  }, []);

  const [showMore, setShowMore] = useState(false);
  const [showDeleteAccount, setShowDeleteAccount] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteErr, setDeleteErr] = useState("");
  const [deletePw, setDeletePw] = useState("");
  const [impersonating, setImpersonating] = useState(null);
  const [commMode, setCommMode] = useState(false);
  const [showPlayerPicker, setShowPlayerPicker] = useState(false);
  const [openAllMatches, setOpenAllMatches] = useState(false);
  // openFinalize → Scoring opens the CTP-selection / finalize popup directly.
  // The app-level "Week N ready to finalize" banner sets this. Mirrors the
  // openAllMatches pattern: set true here, Scoring's effect picks it up,
  // Scoring fires onFinalizeOpened to clear the flag.
  const [openFinalize, setOpenFinalize] = useState(false);
  const [forceWeek, setForceWeek] = useState(null);
  const [darkMode, setDarkMode] = useState(() => {
    try {
      const saved = localStorage.getItem("mnq_theme");
      if (saved) return saved === "dark";
    } catch { /* storage blocked — fall through to the OS preference */ }
    // Nobody has chosen yet: follow the phone's own setting.
    return window.matchMedia?.("(prefers-color-scheme: dark)").matches === true;
  });

  // ── "Turn on notifications" banner state ─────────────────────────────
  // Global nudge shown between the header and body when the user could
  // enable push but hasn't. Distinct fields mirror the NotificationsSettings
  // page: `perm` is the browser permission ("default" | "granted" |
  // "denied" | "unsupported"), `subscribed` is whether this device has an
  // active token in Firestore. `checked` gates the first paint so the
  // banner doesn't flash in then vanish once we learn they're already
  // subscribed. Dismissal persists in localStorage so we don't nag every
  // session — the user can still enable later from More → Notifications.
  const [notifPerm, setNotifPerm] = useState("default");
  const [notifSubscribed, setNotifSubscribed] = useState(false);
  const [notifChecked, setNotifChecked] = useState(false);
  const [notifBannerBusy, setNotifBannerBusy] = useState(false);
  // Dismissal is time-boxed to 6 days: we store the dismiss timestamp and
  // treat the banner as dismissed only while that timestamp is within the
  // window. After 6 days it lapses and the nudge returns (unless they've
  // since enabled, which hides it permanently via `subscribed`). Legacy
  // "1" values parse to NaN and are treated as expired — harmless.
  const NOTIF_BANNER_SNOOZE_MS = 6 * 24 * 60 * 60 * 1000;
  const [notifBannerDismissed, setNotifBannerDismissed] = useState(() => {
    try {
      const ts = parseInt(localStorage.getItem("mnq_notif_banner_dismissed") || "", 10);
      return Number.isFinite(ts) && (Date.now() - ts) < NOTIF_BANNER_SNOOZE_MS;
    } catch { return false; }
  });

  // App-level toast — surfaced from anywhere via the appToast helper. Replaces
  // the prior console.log-only feedback for things like recalcHandicaps from
  // the implicit finalize-week path. Pages that need to push a toast receive
  // appToast as a prop.
  const [appToastMsg, setAppToastState] = useState(null);
  const appToastTimer = useRef(null);
  const appToast = useCallback((msg, kind = "info", durationMs = 2400) => {
    if (!msg) return;
    if (appToastTimer.current) clearTimeout(appToastTimer.current);
    setAppToastState({ msg, kind });
    appToastTimer.current = setTimeout(() => setAppToastState(null), durationMs);
  }, []);
  useEffect(() => () => { if (appToastTimer.current) clearTimeout(appToastTimer.current); }, []);

  // Writes the server has not acknowledged yet. Shown as a "Saving…" chip only
  // once a write has been pending for a moment, so ordinary saves (well under a
  // second) never flash it — but a score stuck in the offline queue does.
  const [slowWrites, setSlowWrites] = useState(false);
  useEffect(() => {
    let timer = null;
    const unsub = subscribePendingWrites(n => {
      if (n === 0) { clearTimeout(timer); timer = null; setSlowWrites(false); }
      else if (!timer) timer = setTimeout(() => setSlowWrites(true), 1500);
    });
    return () => { unsub(); clearTimeout(timer); };
  }, []);

  // ── Pull-to-refresh ──
  // Lives in lib/usePullToRefresh now. The hook call itself is below this
  // block (after refetchOneTimeReads + hasNewBundle are defined, since they're
  // its dependencies). What stays HERE: popupOpenRef, which the hook reads via
  // ref so popup-open state changes don't churn the touch event handlers.
  // What's removed: the 6 lines of pull-related state + threshold constant +
  // the resetPull useCallback (now both inside the hook).

  // Track whether ANY popup is open (for consistent body lock + pull-to-refresh)
  const [popupOpen, setPopupOpen] = useState(false);
  const popupOpenRef = useRef(false);
  useEffect(() => { popupOpenRef.current = popupOpen || showPlayerPicker; }, [popupOpen, showPlayerPicker]);

  // Inject dynamic CSS via useEffect instead of inline <style> in JSX. This runs
  // once on mount and only re-runs when darkMode changes (theme toggle), instead
  // of React diffing ~2KB of CSS text on every single re-render.
  useEffect(() => {
    let styleEl = document.getElementById("mnq-dynamic-css");
    if (!styleEl) {
      styleEl = document.createElement("style");
      styleEl.id = "mnq-dynamic-css";
      document.head.appendChild(styleEl);
    }
    styleEl.textContent = getCSS(K);
    return () => {}; // leave style in place — it's needed even after unmount during auth screens
  }, [darkMode]);

  const toggleTheme = () => {
    const newMode = darkMode ? "light" : "dark";
    try { localStorage.setItem("mnq_theme", newMode); } catch {}
    applyTheme(newMode);
    setDarkMode(!darkMode);
  };

  // resetPull moved to usePullToRefresh hook (returned in destructure below).

  // Re-fetch course and scoring rules for pull-to-refresh; both also have live
  // subscriptions. league_config is deliberately not read here — it would race
  // its own subscription and could briefly re-show a stale snapshot.
  const refetchOneTimeReads = useCallback(() => {
    db.get("league_course", LF).then(docs => { if (docs.length) setCourseData(docs[0]); });
    db.get("league_scoring", LF).then(docs => { if (docs.length) setScoringRules(docs[0]); });
  }, []);

  // Check whether a new build has been deployed since the app was loaded. We compare
  // the hashed asset URLs in the currently-loaded DOM against the asset URLs in a
  // freshly-fetched index.html. Vite rebuilds produce new hashes for every deploy, so
  // any mismatch means a new version exists on the server and the running client is
  // stale.
  const hasNewBundle = useCallback(async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      const html = await fetch(`/index.html?t=${Date.now()}`, {
        cache: 'no-store',
        signal: controller.signal,
      }).then(r => r.text());
      const freshAssets = [];
      let m;
      const scriptRe = /<script[^>]+src="([^"]+)"/g;
      while ((m = scriptRe.exec(html)) !== null) freshAssets.push(m[1]);
      const linkRe = /<link[^>]+rel="stylesheet"[^>]+href="([^"]+)"/g;
      while ((m = linkRe.exec(html)) !== null) freshAssets.push(m[1]);
      const linkRe2 = /<link[^>]+href="([^"]+)"[^>]+rel="stylesheet"/g;
      while ((m = linkRe2.exec(html)) !== null) freshAssets.push(m[1]);
      const toPath = (u) => { try { return new URL(u, location.href).pathname; } catch { return u; } };
      const currentAssets = new Set([
        ...Array.from(document.querySelectorAll('script[src]')).map(s => toPath(s.src)),
        ...Array.from(document.querySelectorAll('link[rel="stylesheet"][href]')).map(l => toPath(l.href)),
      ]);
      return freshAssets.some(a => !currentAssets.has(toPath(a)));
    } catch (e) {
      console.warn('[update-check] failed:', e.name || e);
      return false;
    } finally {
      clearTimeout(timer);
    }
  }, []);

  // ── Hook up pull-to-refresh ──
  // Attach `appBodyRef` to the main scroll body div in the JSX below; the
  // hook reads scrollTop from it to gate the gesture. PULL_THRESHOLD is
  // also returned from the hook so the spinner JSX can use the same value
  // when deciding when to flip the spinner color from gray → maize.
  const { pullY, refreshing, appBodyRef, PULL_THRESHOLD } = usePullToRefresh({
    popupOpenRef,
    hasNewBundle,
    refetchOneTimeReads,
  });

  // ── Pull-to-refresh effects extracted to lib/usePullToRefresh ──
  // The hook owns the touch event installation + soft watchdog. Caller
  // (this file) only attaches `appBodyRef` to the scroll body and renders
  // the spinner JSX based on the returned `pullY` / `refreshing` values.

  useEffect(() => { setPopupOpen(false); }, [tab]);

  useEffect(() => {
    if (popupOpen || showPlayerPicker) {
      document.body.style.overflow = 'hidden';
      document.body.style.position = 'fixed';
      document.body.style.width = '100%';
      document.body.style.top = '0';
      return () => {
        document.body.style.overflow = '';
        document.body.style.position = '';
        document.body.style.width = '';
        document.body.style.top = '';
      };
    }
  }, [popupOpen, showPlayerPicker]);

  // Firebase Auth listener
  useEffect(() => {
    const unsub = onAuthStateChanged(_auth, (user) => {
      setAuthUser(user || null);
      setAuthLoading(false);
    });
    return unsub;
  }, []);

  // ── Idle prefetch of the remaining tab chunks ────────────────────────
  // Once the landing tab is on screen and the app is idle, quietly pull the
  // other route chunks into cache so tapping a tab is instant instead of
  // showing the Suspense fallback for a network fetch.
  //
  // Deliberately gated on membersLoaded and deferred to idle: during startup
  // every byte of bandwidth belongs to the critical path, and prefetching
  // Admin (the largest chunk by far) alongside it would make the thing this
  // is meant to improve worse. requestIdleCallback fires only when the main
  // thread has nothing better to do; the setTimeout fallback covers Safari
  // versions that still lack it.
  useEffect(() => {
    if (!membersLoaded) return;
    const prefetchRest = () => {
      const current = window.location.hash.replace("#", "").toLowerCase();
      for (const t of Object.keys(ROUTE_CHUNKS)) {
        if (t !== current) warmRouteChunk(t);
      }
    };
    if (typeof window.requestIdleCallback === "function") {
      const id = window.requestIdleCallback(prefetchRest, { timeout: 5000 });
      return () => window.cancelIdleCallback?.(id);
    }
    const id = setTimeout(prefetchRest, 2500);
    return () => clearTimeout(id);
  }, [membersLoaded]);

  // Real-time subscriptions
  useEffect(() => {
    if (!authUser) { setLeagueUser(null); setMembersLoaded(false); return; }
    const unsubs = [];

    unsubs.push(db.subscribe("league_members", LF, (docs) => {
      setMembers(docs);
      setMembersLoaded(true);
      const me = docs.find(d => d.uid === authUser.uid);
      if (me) setLeagueUser({ playerId: me.playerId, isCommissioner: me.isCommissioner, name: me.name || authUser.displayName, email: authUser.email });
      else setLeagueUser(null);
    }));

    unsubs.push(db.subscribe("league_players", LF, (docs) => {
      setPlayers(docs);
      setDataLoaded(prev => prev.players ? prev : { ...prev, players: true });
    }));
    unsubs.push(db.subscribe("league_teams", LF, (docs) => {
      setTeams(docs);
      setDataLoaded(prev => prev.teams ? prev : { ...prev, teams: true });
    }));
    unsubs.push(db.subscribe("league_schedule", LF, (docs) => {
      setSchedule(docs.filter(d => d.week > 0).sort((a, b) => a.week - b.week));
      setDataLoaded(prev => prev.schedule ? prev : { ...prev, schedule: true });
    }));
    // Attendance subscription. Each doc id encodes (week, pid) per the
    // saveAttendance convention; flatten to a lookup object so Schedule
    // can hit `attendance[`w${wk}_p${pid}`]?.status` without scanning.
    unsubs.push(db.subscribe("league_attendance", LF, (docs) => {
      const flat = {};
      for (const d of docs) {
        if (!d || typeof d.week !== "number" || !d.playerId || !d.status) continue;
        flat[`w${d.week}_p${d.playerId}`] = {
          status: d.status,
          markedAt: d.markedAt,
          markedBy: d.markedBy,
        };
      }
      setAttendance(flat);
    }));
    // Fun rounds. Sorted here only for a stable identity across snapshots;
    // the FUN view does its own upcoming/past split (lib/funRounds.js).
    unsubs.push(db.subscribe("league_fun_rounds", LF, (docs) => {
      setFunRounds(docs.filter(d => d && d.id).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0)));
    }));
    unsubs.push(db.subscribe("league_fun_scores", LF, (docs) => setFunScores(docs)));
    unsubs.push(db.subscribe("league_match_results", LF, (docs) => setMatchResults(docs)));
    unsubs.push(db.subscribe("league_group_results", LF, (docs) => setGroupResults(docs)));
    unsubs.push(db.subscribe("league_ctp", LF, (docs) => setCtpData(docs)));
    // league_config MUST be a live subscription, not a one-time read. The
    // seeding pipeline (scheduleAutoSeed) writes `lockedSeeds` straight to
    // Firestore via db.upsert — it has no way to call setLeagueConfig. Without
    // a subscription, that write never flowed back into the in-memory config,
    // so on the next finalize `useLocked` was false, seeds were recomputed from
    // the now-updated standings, and the snapshot was overwritten — meaning
    // finalizing a seeded week (e.g. week 10) re-derived every later seeded
    // week (week 11+) from shifted seeds. The subscription closes that gap so
    // lockedSeeds (and any Admin config edit) is reflected immediately.
    // deserializeLeagueConfig restores customSeedWeeks from its Firestore-legal
    // array-of-maps shape back to the nested array the app uses.
    unsubs.push(db.subscribe("league_config", LF, (docs) => {
      if (docs.length) {
        const cfg = deserializeLeagueConfig(docs[0]);
        const next = cfg.season || CURRENT_SEASON;
        // Dropped here, before pages re-render, so none of them can read last
        // season's scores out of a cache.
        if (loadedSeasonRef.current !== null && loadedSeasonRef.current !== next) {
          seasonScoresCacheRef.current = null;
          allScoresCacheRef.current = null;
          historicalRoundsRef.current = null;
          setHoleScores({});
        }
        loadedSeasonRef.current = next;
        setLeagueConfig({ ...cfg, year: next });
      } else if (loadedSeasonRef.current === null) {
        // An empty cache answers before the server does; remember what the
        // pages were told, so a later season still clears their caches.
        loadedSeasonRef.current = CURRENT_SEASON;
      }
      setConfigLoaded(true);
    }));

    // Subscribed rather than read once: on a weak signal a one-time read can
    // fail and leave the app saying the course isn't configured.
    unsubs.push(db.subscribe("league_course", LF, (docs) => {
      if (docs.length) setCourseData(docs[0]);
      setCourseLoaded(true);
    }));
    unsubs.push(db.subscribe("league_scoring", LF, (docs) => {
      if (docs.length) setScoringRules(docs[0]);
    }));

    return () => unsubs.forEach(u => u && u());
    // Keyed on authUser?.uid, not authUser. The body only reads the object to
    // check it exists; what this subscription is keyed on is WHICH user, and
    // depending on the object would tear down and rebuild ten Firestore
    // listeners every time its identity changed without the uid moving.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authUser?.uid]);

  useEffect(() => {
    if (liveWeek === null || !authUser) return;
    const weekFilters = [...LF, { field: "season", op: "==", value: season }, { field: "week", op: "==", value: liveWeek }];
    const unsub = db.subscribe("league_hole_scores", weekFilters, (docs, changes) => {
      setSyncing(true);
      setHoleScores(prev => {
        const next = { ...prev };
        (changes || []).forEach(ch => {
          const r = ch.doc.data();
          const key = `w${r.week}_p${r.player_id}_h${r.hole}`;
          if (ch.type === "removed") delete next[key];
          else next[key] = r.score;
          // Write through to the session-level season cache so OTHER
          // users' live saves keep it warm too — this is what lets
          // fetchSeasonScores / fetchWeekScores / fetchAllScores stay
          // accurate for the live week without ever re-querying.
          if (seasonScoresCacheRef.current) {
            if (ch.type === "removed") delete seasonScoresCacheRef.current[key];
            else seasonScoresCacheRef.current[key] = r.score;
          }
        });
        return next;
      });
      // Live-week changes affect completed-round aggregates; mark the
      // derived cache dirty (recompute is client-side, 0 reads).
      if (changes && changes.length) allScoresCacheRef.current = null;
      setTimeout(() => setSyncing(false), 500);
    });
    return () => unsub();
    // As above: keyed on which user and which week, not on the auth object's
    // identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveWeek, authUser?.uid]);

  // Auth actions
  // Google sign-in. Uses popup in regular browser tabs (fastest, doesn't
  // blow away page state) and redirect in installed PWAs (popups don't
  // work in iOS PWA standalone mode — they open briefly but can't
  // postMessage back to the parent, so they vanish without signing in).
  // Detection: iOS exposes navigator.standalone; other platforms expose
  // display-mode: standalone via matchMedia.
  const doGoogleSignIn = async () => {
    // Native: use @capacitor-firebase/authentication (Phase 2). It runs the
    // platform-native Google flow and signs into the JS SDK via
    // signInWithCredential (see nativeGoogleSignIn in firebase.js). The web
    // popup/redirect path below can't work inside a WebView.
    if (Capacitor.isNativePlatform()) {
      return nativeGoogleSignIn();
    }
    try {
      const isStandalone =
        window.navigator.standalone === true ||
        window.matchMedia?.("(display-mode: standalone)").matches === true;
      if (isStandalone) {
        // Redirect navigates the whole window away to Google's sign-in
        // page, then comes back to the app with an auth code in the URL.
        // The getRedirectResult handler below picks it up on next mount.
        await signInWithRedirect(_auth, _googleProvider);
      } else {
        await signInWithPopup(_auth, _googleProvider);
      }
    } catch (e) {
      console.error("Google sign-in failed:", e);
      throw e;
    }
  };

  // Native Sign in with Apple (App Store Guideline 4.8 parity for Google).
  // Native-only: the Apple button in AuthScreen is gated on NATIVE_APPLE_ENABLED
  // && isNativePlatform(), so this is only ever invoked inside the iOS app,
  // where nativeAppleSignIn runs the platform Apple sheet and signs into the JS
  // SDK via signInWithCredential (mirrors the native Google path). No web branch
  // — web login offers Google + Email only.
  const doAppleSignIn = async () => {
    if (Capacitor.isNativePlatform()) {
      return nativeAppleSignIn();
    }
    // Should be unreachable (button hidden off-native), but fail loudly rather
    // than silently no-op if the gate is ever bypassed.
    throw new Error("Sign in with Apple is only available in the app.");
  };

  // Handle the redirect result on app mount. When a user comes back from
  // signInWithRedirect, this picks up the auth result and Firebase
  // completes the sign-in. onAuthStateChanged then fires normally,
  // routing them into the app. Failure to call this means a successful
  // Google redirect would land back on the app's sign-in screen instead
  // of actually being signed in. Safe to call unconditionally — returns
  // null if no redirect is pending.
  useEffect(() => {
    // Skip on native. The web redirect resolver loads a hidden iframe from
    // the custom authDomain (www.mnqgolf.com) and waits on a postMessage
    // handshake that never completes inside a Capacitor WebView (origin
    // https://localhost / capacitor://localhost). That stalls Firebase
    // Auth initialization, so onAuthStateChanged never fires its first
    // callback and the app sits on LoadingScreen forever. Skipping it lets
    // Auth initialize from local persistence and emit normally. Native
    // Google sign-in arrives via @capacitor-firebase/authentication in
    // Phase 2; until then the native shell uses email/password only.
    if (Capacitor.isNativePlatform()) return;
    getRedirectResult(_auth).catch(e => {
      // Common case: no redirect was pending → resolves null, no error.
      // Real errors (popup_closed_by_user, network) get logged for debug.
      console.warn("getRedirectResult:", e?.message || e);
    });
  }, []);
  const doEmailSignIn = async (email, pw) => {
    // Email/password sign-in with an auto-create fallback for first-time
    // users (so the UI doesn't need a separate "Sign Up" form).
    //
    // The orphan-account risk
    // ───────────────────────
    // Firebase returns `auth/invalid-credential` for BOTH "no such user" and
    // "wrong password" — same error code, same message. The naive flow
    // ("on invalid-credential, try to create the user") would create an
    // orphan account if a returning user mistypes their password and the
    // create attempt happens to succeed (e.g., Firebase glitch, or email
    // enumeration protection wasn't fully active). The previous code had a
    // belt-and-suspenders catch on `email-already-in-use` from the create
    // attempt — that catches MOST cases but isn't a guarantee.
    //
    // Defense in depth here:
    //   1. Try sign-in.
    //   2. On invalid-credential / user-not-found, ASK Firebase whether
    //      this email already has any sign-in methods registered. If yes,
    //      it's definitely a wrong-password scenario — throw immediately
    //      without attempting create. This is the strongest guarantee.
    //   3. If Firebase reports no methods (truly new user), attempt create.
    //   4. Belt-and-suspenders: keep the email-already-in-use catch in
    //      case fetchSignInMethodsForEmail's email-enumeration protection
    //      returns an empty list for a real existing account.
    //
    // Note on email enumeration protection: when enabled in Firebase, step
    // 2 may return [] even for existing emails (privacy feature). That's
    // why step 4 is still here as a fallback — the create attempt itself
    // is the canonical "is this email taken?" check.
    try {
      await signInWithEmailAndPassword(_auth, email, pw);
    } catch (e) {
      const isAmbiguous = e.code === "auth/user-not-found"
        || e.code === "auth/invalid-credential"
        || e.code === "auth/invalid-login-credentials";
      if (!isAmbiguous) throw e;

      // Step 2: check whether this email is already registered.
      try {
        const methods = await fetchSignInMethodsForEmail(_auth, email);
        if (methods && methods.length > 0) {
          // Email is registered → this was a wrong-password attempt. Do
          // NOT attempt to create a duplicate account.
          const err = new Error("Wrong password");
          err.code = "auth/wrong-password";
          throw err;
        }
      } catch (lookupErr) {
        // If the lookup itself fails (network issue, etc.), fall through
        // to step 3's create attempt — which has its own protection in
        // step 4. Don't let a transient lookup failure block legitimate
        // first-time signups.
        if (lookupErr.code === "auth/wrong-password") throw lookupErr;
      }

      // Step 3: appears to be a new user — attempt create.
      try {
        const c = await createUserWithEmailAndPassword(_auth, email, pw);
        await updateProfile(c.user, { displayName: email.split("@")[0] });
      } catch (createErr) {
        // Step 4: belt-and-suspenders. If create fails because the email
        // exists, this WAS a wrong-password scenario despite step 2 not
        // catching it (likely email enumeration protection masked the
        // existence). Surface as wrong-password.
        if (createErr.code === "auth/email-already-in-use") {
          const err = new Error("Wrong password");
          err.code = "auth/wrong-password";
          throw err;
        }
        throw createErr;
      }
    }
  };
  const doSignOut = async () => {
    // Reset auth-derived state SYNCHRONOUSLY before awaiting signOut. The
    // auth-state listener (line 224 effect) will eventually fire and reset
    // these too, but it's async — there's a render gap between
    // setLeagueUser(null) and the listener clearing membersLoaded, during
    // which `!leagueUser && membersLoaded` is true and the render falls
    // through to JoinScreen with stale member data flashing on screen
    // before the listener catches up. Resetting here makes the transition
    // go LoadingScreen → AuthScreen cleanly, no flash.
    //
    // Also clearing commMode + impersonating: a commissioner who signs out
    // and lets someone else sign in on the same device would otherwise
    // start the next session in commMode=true (their setting persisted
    // through the signout). Resetting here ensures every sign-in starts
    // clean.
    setMembersLoaded(false);
    setMembers([]);
    setLeagueUser(null);
    setCommMode(false);
    setImpersonating(null);
    setTab("standings");
    // On native, also clear the plugin/native Google session so the next
    // sign-in shows the account picker (lets a shared device switch users).
    if (Capacitor.isNativePlatform()) {
      await nativeAuthSignOut();
    }
    await signOut(_auth);
  };

  // Permanently delete the signed-in user's account (Guideline 5.1.1(v)).
  // Deletes the league_members doc + Firebase Auth user via deleteAccount(),
  // then clears local auth-derived state exactly like doSignOut so the UI
  // falls back to AuthScreen cleanly. Email/password users may need to
  // re-enter their password (deletePw) for Firebase's recent-login check;
  // Google/Apple users get re-authenticated silently by re-running the native
  // provider inside deleteAccount().
  const doDeleteAccount = async () => {
    if (!authUser) return;
    setDeleteBusy(true); setDeleteErr("");
    const memberDocId = `${LEAGUE_ID}_${authUser.uid}`;
    try {
      await deleteAccount(memberDocId, { password: deletePw || undefined });
      // Success — mirror doSignOut's synchronous state reset.
      setMembersLoaded(false);
      setMembers([]);
      setLeagueUser(null);
      setCommMode(false);
      setImpersonating(null);
      setTab("standings");
      setShowDeleteAccount(false);
      setDeletePw("");
      // deleteUser already invalidates the session; ensure JS SDK is signed out.
      try { await signOut(_auth); } catch { /* already gone */ }
    } catch (e) {
      const msg =
        e?.code === "app/need-password" ? "Enter your password to confirm deletion." :
        e?.code === "app/reauth-required" ? "Please sign out and sign back in, then try deleting again." :
        e?.code === "auth/wrong-password" ? "Incorrect password." :
        e?.code === "auth/network-request-failed" ? "Network error. Check your connection and try again." :
        e?.message || "Could not delete account. Please try again.";
      setDeleteErr(msg);
    }
    setDeleteBusy(false);
  };
  const doPasswordReset = async (email) => {
    if (!email) { const e = new Error("Enter your email first"); e.code = "auth/missing-email"; throw e; }
    await sendPasswordResetEmail(_auth, email);
  };


  // ── Hole-score read caching ──────────────────────────────────────────
  // WHY: league_hole_scores is by far the largest collection (~7.5K
  // historical docs from the 2023–2025 import + ~180 docs per 2026 week),
  // and the June billing graph showed 5.4M reads/month against 1.4K
  // writes. The two culprits were:
  //   1. fetchAllScores read the ENTIRE collection (every season) and its
  //      cache was nulled by EVERY saveScore — so on league night each
  //      hole entered re-armed a ~9,000-doc refetch for the next page
  //      mount.
  //   2. fetchSeasonScores had no cache at all and ran on every
  //      Standings/Stats mount — and tabs unmount on switch, so casual
  //      tab-flipping cost ~1,600 reads per flip.
  //
  // The caching is tiered by mutability:
  //   • HISTORICAL (seasons before this one): immutable. Per-round
  //     aggregates ({season, week, gross} per player) are computed once
  //     from a single full-collection read and persisted to localStorage.
  //     Cost after first load on a device: 0 reads, forever. Invalidated
  //     only by importHistoricalScores (the one path that can change
  //     history).
  //   • CURRENT SEASON (raw hole scores): cached per session in
  //     seasonScoresCacheRef and PATCHED in place — by saveScore (local
  //     writes) and by the liveWeek subscription (other users' writes) —
  //     instead of being invalidated. fetchSeasonScores and
  //     fetchWeekScores serve from it after the first query of a session.
  //   • DERIVED ROUNDS (fetchAllScores' byPlayer shape): recomputed
  //     client-side from the two tiers above whenever dirty. Marking it
  //     dirty costs 0 reads — recomputation is pure CPU over in-memory
  //     data, unlike before where dirty meant "re-read ~9,000 docs".
  //
  // Correctness guardrail: recalcHandicaps (finalize-week path) calls
  // fetchAllScores(true), which force-refreshes the season tier from
  // Firestore before computing. Handicaps therefore never derive from a
  // session cache that might have missed another user's past-week edit.
  // That costs one season query (~1,600 reads) per finalize — 16×/season,
  // negligible — and preserves the exact freshness guarantee the old
  // "invalidate on save → full refetch" behavior provided.
  const allScoresCacheRef = useRef(null);
  const seasonScoresCacheRef = useRef(null);
  const historicalRoundsRef = useRef(null);
  // Versioned key: bump v1 if the stored shape ever changes. Scoped to
  // the season because "historical" means "seasons before this one" —
  // rolling the season constant forward naturally invalidates the cache.

  // Aggregate raw hole-score docs into completed 9-hole rounds, keyed by
  // player. Docs are classified by their `hole` field (classifyScoreHole) so
  // the sentinels never masquerade as holes:
  //   • 'real'        — a normal 0..8 League-Night hole. A full 9 survives as a
  //                     round, exactly as before.
  //   • 'makeupHole'  — one hole of an individual-event makeup card (_hm0.._hm8).
  //                     A full 9 becomes a round on its own.
  //   • 'makeupTotal' — a total-only makeup (_hmtotal): its score IS the round
  //                     gross, promoted directly (no per-hole detail).
  //   • 'absent'/'withdraw' — sentinels, never counted. This is the fix for the
  //                     old phantom-hole behavior: previously an _habsent=1 doc
  //                     counted as a hole, so an absent player who ALSO had a
  //                     9-hole makeup card tallied 10 and got rejected — and any
  //                     stray sentinel inflated the gross. Both are gone now.
  // calcPlayerHcp (the sole downstream consumer of this shape) needs a gross,
  // not per-hole data, so a promoted makeup — hole card or total — feeds the
  // handicap identically to a live round. Resolution order below keeps a real
  // League-Night round ahead of a makeup for the same week (a present player
  // never needs a makeup, but if both somehow exist the live card wins).
  const aggregateRounds = (docs) => {
    const roundMap = {};
    docs.forEach(r => {
      const key = `${r.season}_${r.week}_${r.player_id}`;
      if (!roundMap[key]) roundMap[key] = { season: r.season, week: r.week, playerId: r.player_id, holes: 0, gross: 0, mkHoles: 0, mkGross: 0, mkTotal: 0 };
      const rd = roundMap[key];
      switch (classifyScoreHole(r.hole)) {
        case "real":        if (r.score > 0) { rd.holes++;   rd.gross   += r.score; } break;
        case "makeupHole":  if (r.score > 0) { rd.mkHoles++; rd.mkGross += r.score; } break;
        case "makeupTotal": if (r.score > 0) { rd.mkTotal = r.score; } break;
        default: break; // 'absent', 'withdraw', 'ignore' — not scored holes
      }
    });
    const byPlayer = {};
    Object.values(roundMap).forEach(rd => {
      let gross = null;
      if (rd.holes === 9)        gross = rd.gross;
      else if (rd.mkHoles === 9) gross = rd.mkGross;
      else if (rd.mkTotal > 0)   gross = rd.mkTotal;
      if (gross !== null) {
        if (!byPlayer[rd.playerId]) byPlayer[rd.playerId] = [];
        byPlayer[rd.playerId].push({ season: rd.season, week: rd.week, gross });
      }
    });
    return byPlayer;
  };

  // Historical rounds (seasons before this one). Resolution order:
  // in-memory ref → localStorage → one full-collection Firestore read.
  // The bootstrap read is the only place the whole collection is ever
  // fetched now, and it happens at most once per device (per cache key).
  // As a bonus, the bootstrap also seeds the season cache from the same
  // docs, so the first-ever session on a device pays for exactly one
  // query total.
  const loadHistoricalRounds = useCallback(async () => {
    if (historicalRoundsRef.current) return historicalRoundsRef.current;
    try {
      const raw = localStorage.getItem(histCacheKey(season));
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.v === 1 && parsed.rounds && typeof parsed.rounds === "object") {
          historicalRoundsRef.current = parsed.rounds;
          return parsed.rounds;
        }
      }
    } catch {} // corrupted/unavailable localStorage → fall through to fetch
    // getStrict (throws), NOT db.get (returns [] on failure). An empty result
    // from one dropped request would be written to localStorage below and
    // trusted forever — every handicap computed from no history on that device.
    // On failure, cache nothing so the next call retries.
    let docs;
    try {
      docs = await db.getStrict("league_hole_scores", LF);
    } catch (e) {
      console.error("loadHistoricalRounds: fetch failed, not caching:", e);
      return {};
    }
    const histDocs = docs.filter(r => r.season < season);
    const rounds = aggregateRounds(histDocs);
    historicalRoundsRef.current = rounds;
    try { localStorage.setItem(histCacheKey(season), JSON.stringify({ v: 1, rounds })); } catch {} // quota/eviction → just refetch next session
    if (!seasonScoresCacheRef.current) {
      const flat = {};
      docs.forEach(r => { if (r.season === season) flat[`w${r.week}_p${r.player_id}_h${r.hole}`] = r.score; });
      seasonScoresCacheRef.current = flat;
    }
    return rounds;
  }, [season]);

  // db.upsert / db.deleteDoc resolve to null when Firestore rejects a write.
  // Callers that never look at the result used to leave the user believing a
  // score or signature had landed. Report it once, here, for every write that
  // matters; callers still get the null and can stop their own success toast.
  const reported = useCallback(async (what, promise) => {
    const res = await promise;
    if (res === null) appToast(`${what} didn't save — check your connection and try again`, "error", 4500);
    return res;
  }, [appToast]);

  const saveScore = useCallback(async (week, playerId, hole, score) => {
    const key = `w${week}_p${playerId}_h${hole}`;
    const id = `${LEAGUE_ID}_s${season}_w${week}_p${playerId}_h${hole}`;
    setHoleScores(prev => ({ ...prev, [key]: score }));
    // Write through to the season cache (keeps fetchSeasonScores /
    // fetchWeekScores / fetchAllScores consistent with what was just
    // entered) and mark the derived-rounds cache dirty. NOTE: dirty ≠
    // refetch anymore — the next fetchAllScores recomputes from cached
    // data at zero read cost. The old `allScoresCacheRef.current = null`
    // here re-armed a full ~9,000-doc collection read per hole entered.
    if (seasonScoresCacheRef.current) seasonScoresCacheRef.current[key] = score;
    allScoresCacheRef.current = null;
    // Return the upsert result. db.upsert resolves to the data object on
    // success and to `null` when Firestore rejects the write (network drop,
    // permission denied, doc-too-large). Schedule.jsx's commitEditedScores
    // checks this return value to detect silent save failures and surface
    // them via toast — without this `return`, that check always sees
    // undefined and treats every save as successful.
    return await reported("Score", db.upsert("league_hole_scores", { id, league_id: LEAGUE_ID, season, week, player_id: playerId, hole, score, ts: Date.now() }));
  }, [reported, season]);

  const fetchWeekScores = useCallback(async (weekNum) => {
    // Serve from the warm season cache when available (0 reads). Prefix
    // match is unambiguous: keys are `w{week}_p...`, so `w1_` can never
    // match a `w10_...` key — the char after the week number is always
    // the underscore before `p`.
    if (seasonScoresCacheRef.current) {
      const prefix = `w${weekNum}_`;
      const scores = {};
      for (const k in seasonScoresCacheRef.current) {
        if (k.startsWith(prefix)) scores[k] = seasonScoresCacheRef.current[k];
      }
      return scores;
    }
    const docs = await db.get("league_hole_scores", [...LF, { field: "season", op: "==", value: season }, { field: "week", op: "==", value: weekNum }]);
    const scores = {};
    docs.forEach(r => { scores[`w${r.week}_p${r.player_id}_h${r.hole}`] = r.score; });
    return scores;
  }, [season]);

  const fetchSeasonScores = useCallback(async () => {
    // Copy-on-return so callers that setState the result own an immutable
    // snapshot — subsequent write-through patches to the cache can't
    // mutate a page's already-rendered data out from under it.
    if (seasonScoresCacheRef.current) return { ...seasonScoresCacheRef.current };
    const docs = await db.get("league_hole_scores", [...LF, { field: "season", op: "==", value: season }]);
    const scores = {};
    docs.forEach(r => { scores[`w${r.week}_p${r.player_id}_h${r.hole}`] = r.score; });
    seasonScoresCacheRef.current = scores;
    return { ...scores };
  }, [season]);

  // Derived rounds across all seasons, in the exact shape the old
  // full-collection fetchAllScores returned: { [pid]: [{season, week,
  // gross}] } sorted by season then week. `forceSeasonRefresh` drops the
  // season tier first so callers that must see other users' latest writes
  // (recalcHandicaps on finalize) compute from fresh Firestore data.
  const fetchAllScores = useCallback(async (forceSeasonRefresh = false) => {
    if (forceSeasonRefresh) {
      seasonScoresCacheRef.current = null;
      allScoresCacheRef.current = null;
    }
    if (allScoresCacheRef.current) return allScoresCacheRef.current;
    const hist = await loadHistoricalRounds();
    if (!seasonScoresCacheRef.current) await fetchSeasonScores();
    // Reconstruct doc-shaped rows from the season cache's flat keys so
    // aggregateRounds can run over the same shape as the raw historical
    // docs. Key format is `w{week}_p{playerId}_h{hole}`; playerId may
    // itself contain underscores, so parse from both ends: week up to the
    // first `_p`, hole from the last `_h`.
    //
    // The `hole` field is LOAD-BEARING: aggregateRounds classifies every
    // row via classifyScoreHole(r.hole), and only rows that classify as
    // "real" (holes 0..8) count toward a completed 9-hole round. It must be
    // carried through here exactly as the raw historical docs carry it, or
    // every reconstructed current-season row would classify as "ignore"
    // (String(undefined) === "undefined") and the entire current season
    // would silently drop out of the handicap history — leaving only prior
    // seasons. The hole segment may be a numeric "0".."8" (a normal hole)
    // or a sentinel/makeup token ("absent", "indivwd", "mtotal", "m0".."m8");
    // numeric holes are normalized to Number to mirror the raw-doc shape,
    // and classifyScoreHole handles both forms identically either way.
    const seasonDocs = [];
    const flat = seasonScoresCacheRef.current;
    for (const k in flat) {
      const pStart = k.indexOf("_p");
      const hStart = k.lastIndexOf("_h");
      if (pStart < 1 || hStart <= pStart) continue;
      const holeSeg = k.slice(hStart + 2);
      seasonDocs.push({
        season,
        week: Number(k.slice(1, pStart)),
        player_id: k.slice(pStart + 2, hStart),
        hole: /^[0-8]$/.test(holeSeg) ? Number(holeSeg) : holeSeg,
        score: flat[k],
      });
    }
    const current = aggregateRounds(seasonDocs);
    const byPlayer = {};
    const pids = new Set([...Object.keys(hist), ...Object.keys(current)]);
    pids.forEach(pid => {
      byPlayer[pid] = [...(hist[pid] || []), ...(current[pid] || [])];
      byPlayer[pid].sort((a, b) => a.season !== b.season ? a.season - b.season : a.week - b.week);
    });
    allScoresCacheRef.current = byPlayer;
    return byPlayer;
  }, [loadHistoricalRounds, fetchSeasonScores, season]);

  const saveCtp = useCallback(async (data) => await db.upsert("league_ctp", { ...data, league_id: LEAGUE_ID, season }), [season]);

  const saveMatchResult = useCallback(async (data) => await reported("Scorecard", db.upsert("league_match_results", { ...data, league_id: LEAGUE_ID, season })), [reported, season]);
  const deleteMatchResult = useCallback(async (id) => await reported("Scorecard change", db.deleteDoc("league_match_results", id)), [reported]);
  const saveGroupResult = useCallback(async (data) => await reported("Scorecard", db.upsert("league_group_results", { ...data, league_id: LEAGUE_ID })), [reported]);
  const deleteGroupResult = useCallback(async (id) => await reported("Scorecard change", db.deleteDoc("league_group_results", id)), [reported]);

  const savePlayer = useCallback(async (p) => await db.upsert("league_players", { ...p, league_id: LEAGUE_ID }), []);
  const deletePlayer = useCallback(async (id) => await db.deleteDoc("league_players", id), []);
  const saveTeam = useCallback(async (t) => await db.upsert("league_teams", { ...t, league_id: LEAGUE_ID }), []);
  const deleteTeam = useCallback(async (id) => await db.deleteDoc("league_teams", id), []);
  const saveWeekSchedule = useCallback(async (w) => await db.upsert("league_schedule", { ...w, league_id: LEAGUE_ID }), []);
  const setWeekSchedule = useCallback(async (w) => await db.set("league_schedule", { ...w, league_id: LEAGUE_ID }), []);
  const deleteWeekSchedule = useCallback(async (id) => await db.deleteDoc("league_schedule", id), []);

  // Atomic schedule rewrite. Ops: { type: "set"|"delete", id, data?, merge? }
  // against league_schedule only. Generate, rain-out and undo-rain-out renumber
  // weeks by deleting and recreating docs, so they commit as one batch: all of
  // it lands or none of it does. THROWS on failure so callers can say so.
  const applyScheduleOps = useCallback(async (ops) => {
    return db.batchWrite(ops.map(op =>
      op.type === "delete"
        ? { type: "delete", col: "league_schedule", id: op.id }
        : { type: "set", col: "league_schedule", id: op.id, data: { ...op.data, league_id: LEAGUE_ID }, merge: op.merge === true }
    ));
  }, []);

  // Fun rounds. `upsert` (merge) rather than `set` is load-bearing for the
  // claim path: a player writes ONLY { id, slots: { g0_s2: <pid> } }, and
  // Firestore merges nested maps key by key. That's both what the rules
  // permit a non-commissioner to change AND what stops two players
  // claiming different spots at the same moment from overwriting each
  // other — see the `slots` note in lib/funRounds.js.
  const saveFunRound = useCallback(async (r) => await db.upsert("league_fun_rounds", { ...r, league_id: LEAGUE_ID }), []);

  // Deleting a round takes its scorecards with it. Otherwise the cards
  // outlive the only doc that knows which nine they were played on and
  // who was in the group — unreadable rows that nothing would ever
  // clean up.
  const deleteFunRound = useCallback(async (id) => {
    await db.batchDelete("league_fun_scores", [...LF, { field: "roundId", op: "==", value: id }]);
    return await db.deleteDoc("league_fun_rounds", id);
  }, []);

  // A group's cards commit together. batchUpsert is atomic per chunk, so
  // a foursome's four docs land as one unit rather than three-of-four on
  // a dropped connection. Returns true/false for the caller's toast.
  const saveFunScores = useCallback(async (docs) => {
    if (!docs || !docs.length) return true;
    try {
      await db.batchUpsert("league_fun_scores", docs.map(d => ({ ...d, league_id: LEAGUE_ID })));
      return true;
    } catch (e) {
      console.error("saveFunScores failed:", e);
      return false;
    }
  }, []);

  const resetSeasonData = useCallback(async () => {
    const seasonFilter = [...LF, { field: "season", op: "==", value: season }];
    await db.batchDelete("league_hole_scores", seasonFilter);
    await db.batchDelete("league_match_results", LF);
    await db.batchDelete("league_group_results", LF);
    await db.batchDelete("league_ctp", LF);
    await db.batchDelete("league_attendance", LF);
    // Fun rounds are season data too — a reset that left last season's
    // casual tee times on the FUN tab would be its own kind of confusing.
    // Filtered by season so a multi-season deployment doesn't lose history.
    await db.batchDelete("league_fun_rounds", seasonFilter);
    await db.batchDelete("league_fun_scores", seasonFilter);
    for (const wk of schedule) {
      if (wk.id) await db.deleteDoc("league_schedule", wk.id);
    }
    const cleared = { ...leagueConfig };
    delete cleared.lockedSeeds;
    delete cleared.customSeedWeeks;
    const cfgId = leagueConfig?.id || `${LEAGUE_ID}_config`;
    await db.set("league_config", { ...cleared, id: cfgId, league_id: LEAGUE_ID });
    setLeagueConfig({ ...cleared, id: cfgId, league_id: LEAGUE_ID });
    setHoleScores({});
    setMatchResults([]);
    setGroupResults([]);
    setFunRounds([]);
    setFunScores([]);
    setSchedule([]);
    // Current-season docs were just batch-deleted, so the season cache is
    // wholesale stale — drop it (next fetch sees the empty collection).
    // Historical rounds (seasons before this one) are untouched by the
    // season-filtered delete, so the localStorage tier stays valid.
    seasonScoresCacheRef.current = null;
    allScoresCacheRef.current = null;
  }, [schedule, leagueConfig, season]);

  const beginNewSeason = useCallback(async () => {
    // Offline, the reads below would come from cache and archive only part of
    // the season.
    if (navigator.onLine === false) throw new Error("You're offline. Connect and try again.");
    return startNewSeason({ db, filters: LF, leagueId: LEAGUE_ID, season, config: leagueConfig });
  }, [season, leagueConfig]);

  const clearWeekData = useCallback(async (weekNum) => {
    const weekFilter = [...LF, { field: "season", op: "==", value: season }, { field: "week", op: "==", value: weekNum }];
    const mrFilter = [...LF, { field: "week", op: "==", value: weekNum }];
    const ctpFilter = [...LF, { field: "week", op: "==", value: weekNum }];
    await db.batchDelete("league_hole_scores", weekFilter);
    await db.batchDelete("league_match_results", mrFilter);
    await db.batchDelete("league_group_results", mrFilter);
    await db.batchDelete("league_ctp", ctpFilter);
    // Purge the deleted week from the season cache (batchDelete bypasses
    // saveScore's write-through, and the liveWeek subscription only covers
    // whatever week is currently live). Then mark the derived-rounds cache
    // dirty. Without this, a subsequent recalcHandicaps (or anything else
    // that calls fetchAllScores) would compute from a cached snapshot that
    // still contains the just-deleted week's scores, producing inflated
    // handicap rolls. Prefix match is safe: `w${weekNum}_` can't collide
    // across week numbers because the char after the digits is always the
    // underscore before `p`.
    if (seasonScoresCacheRef.current) {
      const prefix = `w${weekNum}_`;
      for (const k of Object.keys(seasonScoresCacheRef.current)) {
        if (k.startsWith(prefix)) delete seasonScoresCacheRef.current[k];
      }
    }
    allScoresCacheRef.current = null;
  }, [season]);

  // ── Auto-seed wrapper ──
  // The 200-line implementation lives in lib/scheduleAutoSeed. This wrapper
  // forwards to the lib using the latest-state ref (declared near the top
  // of this component). Empty deps = stable identity across renders, which
  // matters because autoSeedIfReady is passed as a prop to multiple page
  // components.
  const autoSeedIfReady = useCallback(async (justLockedWeek) => {
    return autoSeedIfReadyLib({
      justLockedWeek,
      ...autoSeedStateRef.current,
      // fetchSeasonScores / fetchAllScores are declared below this ref; inject
      // them here (both stable useCallbacks) rather than into the ref. Only
      // read when individualizeEliminated is on, to rank eliminated players.
      fetchSeasonScores,
      fetchAllScores,
    });
  }, [fetchSeasonScores, fetchAllScores]);

  // Import historical scores from a [name, season, week, hole, score] array.
  // See importHistoricalData.js for the source format.
  //
  // Atomic via db.batchUpsert (writeBatch under the hood, 500-op chunks). Prior
  // implementation fired Promise.all of N parallel upserts, which could leave
  // partial data on mid-batch failure. Cache invalidation now also fires on
  // success — without it, downstream Players/Standings views would show stale
  // handicap rollups until the next saveScore.
  const importHistoricalScores = useCallback(async (data) => {
    const nameMap = {};
    players.forEach(p => { nameMap[p.name.trim().toLowerCase()] = p.id; });

    const docs = [];
    let skipped = 0;
    for (const row of data) {
      const [name, season, week, hole, score] = row;
      const playerId = nameMap[name.trim().toLowerCase()];
      if (!playerId) { skipped++; continue; }
      const id = `${LEAGUE_ID}_s${season}_w${week}_p${playerId}_h${hole}`;
      docs.push({ id, league_id: LEAGUE_ID, season, week, player_id: playerId, hole, score, ts: Date.now() });
    }

    const imported = await db.batchUpsert("league_hole_scores", docs);
    // Import is the ONE path that can rewrite history, so it must bust
    // every cache tier: the persisted historical-rounds aggregate (ref +
    // localStorage), the current-season cache (import rows could target
    // the current season), and the derived handicap rollup. Next fetch on
    // this device re-runs the one-time bootstrap read; other devices
    // re-bootstrap only if the commissioner tells them to clear data —
    // acceptable, since import is a rare pre-season admin action.
    historicalRoundsRef.current = null;
    try { localStorage.removeItem(histCacheKey(season)); } catch {}
    seasonScoresCacheRef.current = null;
    allScoresCacheRef.current = null;

    return { imported, skipped };
  }, [players, season]);

  // Recalculate all player handicaps from historical scores. Called by Admin
  // on demand AND implicitly on finalize-week. Returns the count updated, and
  // also surfaces a toast so the implicit finalize-week path isn't silent.
  const recalcHandicaps = useCallback(async () => {
    // Force-refresh the season tier (true) — finalize-week handicaps must
    // reflect writes from EVERY device, not just what this session's
    // cache has seen. Costs one season query (~1,600 reads) per finalize,
    // which is the deliberate price of correctness here; the historical
    // tier stays served from localStorage.
    const allScores = await fetchAllScores(true);
    const par = courseData ? (courseData.frontPars || []).reduce((a, b) => a + b, 0) : 36;
    const recentN = scoringRules.hcpRecentCount ?? 8;
    const bestN = scoringRules.hcpBestCount ?? 6;

    // Collect all updates first, then batch-write in a single Firestore
    // round-trip. Previously this was a serial `for ... await savePlayer`
    // loop — on a 20-player league that meant 20 sequential round-trips
    // (~3-6s on typical mobile network), and the realtime subscription
    // would fire 20 separate updates back, each re-rendering Players /
    // Standings / Scoring. Batching collapses the writes into one ~200ms
    // commit and produces a single subscription update, so the UI stays
    // smooth and the action completes fast enough that the appToast feels
    // responsive instead of laggy.
    //
    // Semantics preserved: only update players whose computed handicap
    // ACTUALLY CHANGED. db.batchUpsert uses { merge: true } same as
    // db.upsert under the hood, so write-shape is identical to the prior
    // savePlayer call. League_id is added per-doc (consistent with
    // savePlayer's spread).
    const updates = [];
    for (const p of players) {
      const rounds = allScores[p.id] || [];
      const newHcp = calcPlayerHcp(rounds, recentN, bestN, par);
      if (newHcp !== null && newHcp !== p.handicapIndex) {
        updates.push({ ...p, handicapIndex: newHcp, league_id: LEAGUE_ID });
      }
    }

    let updated = 0;
    if (updates.length > 0) {
      try {
        updated = await db.batchUpsert("league_players", updates);
      } catch (e) {
        // batchUpsert throws on Firestore failure (unlike upsert which
        // catches and returns null). Surface to the user via toast and
        // re-throw so the caller's await-chain knows it failed.
        appToast("Handicap update failed — please try again", "error", 3000);
        throw e;
      }
    }

    if (updated > 0) {
      appToast(`${updated} handicap${updated === 1 ? "" : "s"} updated`, "info", 2200);
    }
    return updated;
  }, [players, courseData, scoringRules, fetchAllScores, appToast]);

  const saveCourseData = useCallback(async (c) => {
    const data = { ...c, id: `${LEAGUE_ID}_course`, league_id: LEAGUE_ID };
    await db.upsert("league_course", data);
    setCourseData(data);
  }, []);
  const saveScoringRules = useCallback(async (s) => {
    const data = { ...s, id: `${LEAGUE_ID}_scoring`, league_id: LEAGUE_ID };
    await db.upsert("league_scoring", data);
    setScoringRules(data);
  }, []);
  const saveLeagueConfig = useCallback(async (c) => {
    const prev = leagueConfig;
    const data = { ...c, id: `${LEAGUE_ID}_config`, league_id: LEAGUE_ID };
    // Firestore forbids directly nested arrays, so customSeedWeeks
    // ([[{s1,s2},...], ...]) must be written as an array-of-maps. We
    // serialize only the copy that goes to Firestore and keep `data`
    // (the in-memory state) in the nested-array shape every reader
    // expects. We also check the write result: db.upsert returns null on
    // failure, and previously that was ignored — the in-memory update
    // masked a silent persistence failure until the next reload.
    const forFirestore = { ...data };
    if ("customSeedWeeks" in forFirestore) {
      forFirestore.customSeedWeeks = serializeSeedWeeks(forFirestore.customSeedWeeks);
    }
    const writeResult = await db.upsert("league_config", forFirestore);
    if (writeResult === null) {
      console.error("saveLeagueConfig: Firestore write failed — config not persisted", forFirestore);
    }
    setLeagueConfig(data);
    // Stable deep-equality: JSON.stringify with a sorted-keys replacer
    // produces a canonical form that's invariant to key insertion order
    // for objects nested anywhere in the tree. Plain JSON.stringify
    // would return false-positives "changed" when a nested object's
    // keys were written in a different order on the prev vs. data side
    // — even though the underlying values were identical. Today's data
    // shapes happen to be order-stable by construction, but a future
    // refactor that builds these via spread/destructure could silently
    // break the comparison. Belt-and-suspenders: works regardless of
    // construction discipline. The performance cost (one extra walk
    // per save) is negligible for these small objects.
    const stableStringify = (obj) => JSON.stringify(obj, (_k, v) => {
      if (v && typeof v === "object" && !Array.isArray(v)) {
        const sorted = {};
        Object.keys(v).sort().forEach(k => { sorted[k] = v[k]; });
        return sorted;
      }
      return v;
    });
    const playoffChanged = stableStringify(prev?.playoffRounds || []) !== stableStringify(data.playoffRounds || []);
    const customSeedChanged = stableStringify(prev?.customSeedWeeks || null) !== stableStringify(data.customSeedWeeks || null);
    const standingsMethodChanged = (prev?.standingsMethod || "") !== (data.standingsMethod || "");
    // Freezing/re-locking a seed snapshot must ALSO re-run the seeder, or the
    // stored week matches keep their old pairings while only the live badges
    // update. playoffSeeds drives the playoff bracket; lockedSeeds drives the
    // seeded regular-season weeks — a change to either should regenerate the
    // affected (unlocked, unplayed) weeks.
    const playoffSeedsChanged = stableStringify(prev?.playoffSeeds || null) !== stableStringify(data.playoffSeeds || null);
    const lockedSeedsChanged = stableStringify(prev?.lockedSeeds || null) !== stableStringify(data.lockedSeeds || null);
    // Consolation flags change which NON-bracket teams get paired each playoff
    // week (byes + eliminated). Toggling them must regenerate the affected
    // unlocked/unplayed weeks, or the change only takes effect on brand-new
    // weeks while already-seeded weeks keep their old (or empty) pairings.
    // individualizeEliminated belongs here for the same reason as the other
    // two: it changes the three-way split of the non-bracket field (eliminated
    // teams dissolve into individual foursomes instead of pairing as teams).
    // It was previously omitted, so turning it on saved the flag but left
    // every already-seeded playoff week showing the old team pairings.
    const consolationChanged = (prev?.consolationEnabled === true) !== (data.consolationEnabled === true)
      || (prev?.consolationOptimize === true) !== (data.consolationOptimize === true)
      || (prev?.individualizeEliminated === true) !== (data.individualizeEliminated === true);
    if (playoffChanged || customSeedChanged || standingsMethodChanged || playoffSeedsChanged || lockedSeedsChanged || consolationChanged) {
      setTimeout(() => { autoSeedIfReady(0); }, 0);
    }
  }, [leagueConfig, autoSeedIfReady]);
  const saveMember = useCallback(async (m) => await db.upsert("league_members", { ...m, league_id: LEAGUE_ID }), []);
  const deleteMember = useCallback(async (id) => await db.deleteDoc("league_members", id), []);

  const isComm = leagueUser?.isCommissioner === true;
  // Email/password users must re-enter their password to delete their account
  // (Firebase recent-login check); Google/Apple users are re-authenticated
  // silently by re-running the native provider. Drives the password field in
  // the delete-account confirmation modal.
  const isPasswordUser = (authUser?.providerData || []).some(p => p?.providerId === "password");
  const activePlayers = useMemo(() => players.filter(p => p.status !== "inactive"), [players]);

  // NOTE: the header "Live Scoring" shortcut button was removed. The scoring
  // view is still reachable from the bottom nav (tab id "scoring") and from the
  // "Finalize Week" banner, so no navigation path was lost. The per-minute
  // ticker (minuteTick) and the showLiveBtn tee-time window memo existed only
  // to drive that button's visibility and were removed with it — dropping a
  // re-render of the whole app shell every 60 seconds.

  useEffect(() => { if (!commMode) setImpersonating(null); }, [commMode]);

  const effectiveUser = commMode && impersonating
    ? { ...leagueUser, playerId: impersonating.playerId, name: impersonating.name }
    : leagueUser;

  // Attendance — save = mark a player out for a given week with a status
  // of "absent" or "makeup"; passing status=null DELETES the flag (the
  // undo path from the ✕ button on the Schedule row). Doc id is the same
  // (week, pid) convention used elsewhere so it's deterministic and an
  // overwrite naturally replaces a prior "absent" with "makeup" or vice
  // versa without leaving orphaned docs. markedBy is the effective user's
  // player id (so commissioner impersonation correctly records who acted).
  //
  // Placement note: this hook MUST be declared after `effectiveUser` since
  // it reads from it, and BEFORE the early returns below so the hooks
  // order stays stable across renders. Moving it elsewhere will either
  // hit a temporal-dead-zone error (declared above effectiveUser) or a
  // "rendered fewer hooks than expected" React error (declared below the
  // conditional returns).
  const saveAttendance = useCallback(async (week, playerId, status) => {
    const docId = `${LEAGUE_ID}_w${week}_p${playerId}`;
    if (status === null) {
      return await db.deleteDoc("league_attendance", docId);
    }
    return await db.upsert("league_attendance", {
      id: docId,
      league_id: LEAGUE_ID,
      season,
      week,
      playerId,
      status,
      markedAt: Date.now(),
      markedBy: effectiveUser?.playerId || null,
    });
  }, [effectiveUser?.playerId, season]);

  // ── Pending-attestation count (drives app + home-screen badges) ────
  // Count of matches where the current user can attest and nobody has yet
  // (one golfer from the other team is enough — see lib/attest). Source of
  // truth for the home-screen app badge AND the in-app badge on the Scoring
  // tab. Memoized on the source data so it only recomputes when those change.
  const pendingAttestCount = useMemo(() => {
    const myPid = effectiveUser?.playerId;
    if (!myPid || !matchResults?.length) return 0;
    return matchResults.filter(r => {
      if (r.attested === true) return false;
      const t1 = teams.find(t => t.id === r.team1Id);
      const t2 = teams.find(t => t.id === r.team2Id);
      // Absence is recorded two ways: the attendance status, and the score-side
      // _habsent flag set by the scorecard's ABSENT button. Honor both, or an
      // absent player gets a badge that can never be cleared.
      const isAbsent = (pid) => attendance?.[`w${r.week}_p${pid}`]?.status === "absent"
        || holeScores?.[`w${r.week}_p${pid}_habsent`] === 1;
      return attesterPids({
        signerPid: r.signedByPlayerId,
        team1Pids: [t1?.player1, t1?.player2].filter(Boolean),
        team2Pids: [t2?.player1, t2?.player2].filter(Boolean),
        isAbsent,
      }).includes(myPid);
    }).length;
  }, [matchResults, teams, attendance, holeScores, effectiveUser?.playerId]);

  // Sync the count to the home-screen app badge. Direct setAppBadge call
  // works on supported browsers (iOS PWA 16.4+, Chrome Android, macOS Safari
  // PWA). Older browsers silently no-op. The SW's IDB-backed count is
  // updated via postMessage too so the SW's notion of badge state stays
  // consistent — relevant for when the SW shows its fallback notification
  // and would otherwise recompute its own count.
  useEffect(() => {
    if (typeof navigator === "undefined") return;
    if (pendingAttestCount > 0) {
      if (navigator.setAppBadge) {
        try { navigator.setAppBadge(pendingAttestCount); } catch { /* swallow */ }
      }
    } else {
      if (navigator.clearAppBadge) {
        try { navigator.clearAppBadge(); } catch { /* swallow */ }
      }
    }
    // Tell the SW to sync its IDB-backed counter to match
    if (navigator.serviceWorker?.controller) {
      navigator.serviceWorker.controller.postMessage({
        type: "SET_BADGE",
        count: pendingAttestCount,
      });
    }
  }, [pendingAttestCount]);

  // ── Read notification permission + subscription for the banner ───────
  // Runs once the user is linked to a player. Dynamic-imports the lib (same
  // pattern as the foreground-notifications effect) so the FCM/SW code isn't
  // pulled into the initial bundle. Re-checks if the linked player changes
  // (e.g. commish impersonation).
  //
  // `checked` is reset to false on every run — including the early ones where
  // auth hasn't resolved a playerId yet. It previously flipped to TRUE in the
  // no-playerId case, which is why an already-subscribed user saw the banner
  // flash on load: by the time the player resolved, the banner was ungated
  // while `subscribed` still held its false initial value, so it rendered for
  // the length of the Firestore round-trip and then vanished. `checked` must
  // mean "we know THIS player's answer", never "there was nothing to check".
  //
  // Second guard: seed from the device-local cache of the last known answer,
  // so a returning subscriber is gated out before the network read even
  // starts. A failed read returns null and leaves that seeded state alone
  // rather than nagging a subscribed user because they were briefly offline.
  useEffect(() => {
    let cancelled = false;
    const pid = effectiveUser?.playerId;
    setNotifChecked(false);
    if (!pid) return;
    import("./lib/notifications").then(mod => {
      if (cancelled) return;
      setNotifPerm(mod.getNotificationPermissionState());
      const cached = mod.getCachedSubscriptionStatus(pid);
      if (cached !== null) {
        setNotifSubscribed(cached);
        setNotifChecked(true);
      }
      mod.checkSubscriptionStatus(pid).then(sub => {
        if (cancelled || sub === null) return; // null = read failed; keep cache
        setNotifSubscribed(sub);
      }).finally(() => { if (!cancelled) setNotifChecked(true); });
    }).catch(() => { /* lib failed to load — leave the banner gated off */ });
    return () => { cancelled = true; };
  }, [effectiveUser?.playerId]);

  if (authLoading) return <LoadingScreen />;
  if (!authUser) return <AuthScreen onGoogle={doGoogleSignIn} onApple={doAppleSignIn} appleEnabled={NATIVE_APPLE_ENABLED && Capacitor.isNativePlatform()} onEmail={doEmailSignIn} onPasswordReset={doPasswordReset} />;
  // Waits for the config too: it says which season every score belongs to.
  if (!membersLoaded || !configLoaded) return <LoadingScreen />;
  // A commissioner with no player profiles to link goes straight in, since
  // Admin is the only place to create them.
  if (!leagueUser || (!leagueUser.playerId && !(leagueUser.isCommissioner && activePlayers.length === 0))) return <JoinScreen authUser={authUser} members={members} players={activePlayers} saveMember={saveMember} doSignOut={doSignOut} leagueConfig={leagueConfig} />;

  const tabs = [
    { id: "players", label: "Players", icon: "users" },
    { id: "standings", label: "Standings", icon: "trophy" },
    { id: "scoring", label: "Scoring", icon: "flag" },
    { id: "schedule", label: "Schedule", icon: "calendar" },
    { id: "stats", label: "Stats", icon: "barChart" },
  ];

  // ── "Turn on notifications" banner — show / enable / dismiss ─────────
  // Show only when push can actually be turned on from here: the user is
  // linked, we've finished checking, they're not already subscribed, the
  // browser supports it AND hasn't been hard-denied, and they haven't
  // dismissed. The "denied"/"unsupported" exclusions mean iOS Safari tabs
  // and previously-blocked users never see a banner that couldn't work —
  // they reach notifications through More → Notifications, which explains
  // their specific situation. Hidden on the Notifications tab itself (the
  // page there already owns the enable flow).
  const showNotifBanner =
    notifChecked &&
    !notifSubscribed &&
    !notifBannerDismissed &&
    notifPerm !== "denied" &&
    notifPerm !== "unsupported" &&
    tab !== "notifications";

  // One-tap enable straight from the banner. On success the banner self-
  // hides (subscribed flips true) and we toast. If the browser turns out
  // to block or not support push, route to the full Notifications page so
  // the user gets the situation-specific explanation rather than a dead end.
  const enableNotifsFromBanner = async () => {
    if (notifBannerBusy) return;
    setNotifBannerBusy(true);
    try {
      const mod = await import("./lib/notifications");
      const result = await mod.registerForPush(effectiveUser.playerId);
      setNotifPerm(mod.getNotificationPermissionState());
      if (result.success) {
        setNotifSubscribed(true);
        appToast?.("Notifications enabled", "success");
      } else if (result.state === "denied" || result.state === "unsupported") {
        setTab("notifications");
      } else {
        appToast?.(`Couldn't enable: ${result.error || result.state}`, "error");
      }
    } catch {
      appToast?.("Couldn't enable notifications", "error");
    } finally {
      setNotifBannerBusy(false);
    }
  };

  // Dismiss snoozes the banner for 6 days (timestamp checked on next load).
  // Re-enabling any time lives in More → Notifications.
  const dismissNotifBanner = () => {
    setNotifBannerDismissed(true);
    try { localStorage.setItem("mnq_notif_banner_dismissed", String(Date.now())); } catch {}
  };

  // More menu order: Admin first (when present) so the privileged tool is
  // grouped at the top and visually distinct from the regular nav items
  // below it. Sign Out stays at the bottom — separated from the navigation
  // entries by intent. Previously Admin was sandwiched between CTP and
  // Sign Out, which was easy to miss-tap when reaching for Sign Out.
  const moreItems = [
    ...(isComm ? [{ id: "admin", label: "Admin", icon: "settings" }] : []),
    { id: "notifications", label: "Notifications", icon: "bell" },
    { id: "signout", label: "Sign Out", icon: "key" },
    { id: "deleteaccount", label: "Delete Account", icon: "user" },
  ];

  const weekToFinalize = isComm ? (() => {
    for (const wk of schedule) {
      if (wk.rainedOut || wk.locked) continue;
      if (!wk.matches || wk.matches.length === 0) continue;
      // weekFullyAttested skips individual groups (eliminated players
      // regrouped as a foursome): they never produce a match_result, so
      // counting them would hold this banner hostage forever on any playoff
      // week that has one.
      if (weekFullyAttested(wk, matchResults, groupResults)) return wk.week;
    }
    return null;
  })() : null;

  // Once the title match is finalized the champions take the banner spot.
  const championId = seasonChampion(schedule, matchResults);
  const championTeam = championId ? teams.find(t => t.id === championId) : null;
  const champion = championTeam
    ? [championTeam.player1, championTeam.player2].map(pid => players.find(p => p.id === pid)?.name).filter(Boolean).join(" & ") || championTeam.name
    : null;

  // Current-week banner data. The lookup lives in lib/upcomingBanner.js so the
  // "team match OR individual group" rule is testable — an eliminated player
  // still has a tee time, and this banner is where they look for it.
  const upcomingBanner = computeUpcomingBanner({
    schedule,
    teams,
    players: activePlayers,
    playerId: leagueUser.playerId,
    leagueConfig,
  });

  const bannerGrn = K.matchGrn;

  const TabFallback = <LoadingPanel />;

  return (
    <div className="app-shell">
      {/* Pull-to-refresh indicator */}
      {pullY > 0 && (
        <div style={{ position: "fixed", top: 0, left: 0, right: 0, zIndex: 999, display: "flex", justifyContent: "center", paddingTop: Math.min(pullY, 100) - 20, transition: refreshing ? "all .3s" : "none" }}>
          <style>{`
            @keyframes mnqSpin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
            @keyframes mnqPulseGlow { 0%,100% { box-shadow: 0 0 8px ${K.act}40; } 50% { box-shadow: 0 0 18px ${K.act}80; } }
          `}</style>
          <div style={{
            width: 44, height: 44, borderRadius: "50%", background: K.card,
            border: `2.5px solid ${pullY >= PULL_THRESHOLD ? K.act : K.bdr}`,
            display: "flex", alignItems: "center", justifyContent: "center",
            boxShadow: pullY >= PULL_THRESHOLD ? `0 0 12px ${K.act}50` : "0 2px 12px rgba(0,0,0,.3)",
            transition: "border-color .2s, box-shadow .3s", overflow: "hidden",
            animation: refreshing ? "mnqPulseGlow 1s ease-in-out infinite" : "none",
          }}>
            <img src="/favicon/favicon-96x96.png" alt="" style={{
              width: 28, height: 28, objectFit: "contain",
              opacity: pullY >= PULL_THRESHOLD ? 1 : 0.3 + (pullY / PULL_THRESHOLD) * 0.7,
              transform: refreshing ? "none" : `rotate(${pullY * 3}deg)`,
              animation: refreshing ? "mnqSpin .8s linear infinite" : "none",
              transition: refreshing ? "none" : "opacity .2s",
            }} />
          </div>
        </div>
      )}

      {/* Header */}
      <div className="app-header">
        <div style={{ maxWidth: 900, width: "100%", margin: "0 auto", display: "flex", alignItems: "center", justifyContent: "center", position: "relative", padding: "0 14px" }}>
          {/* Left: Commissioner mode toggle */}
          <div style={{ position: "absolute", left: 14, display: "flex", flexDirection: "column", alignItems: "center", gap: 1 }}>
            {isComm && (
              <>
                <span style={{ fontSize: FS.micro, fontWeight: FW.bold, color: commMode ? K.act : K.t3, letterSpacing: .5, textTransform: "uppercase" }}>Commish</span>
                <button onClick={() => setCommMode(!commMode)} style={{
                  width: 44, height: 24, borderRadius: 12, border: "none", cursor: "pointer",
                  background: commMode ? K.act : K.bdr,
                  position: "relative", transition: "background .2s",
                }}>
                  <div style={{
                    width: 20, height: 20, borderRadius: 10,
                    background: "#fff",
                    position: "absolute", top: 2,
                    left: commMode ? 22 : 2,
                    transition: "left .2s",
                    boxShadow: "0 1px 3px rgba(0,0,0,.3)",
                  }} />
                </button>
              </>
            )}
          </div>
          <img src="/MnQ_logo_transparent_bg.webp" alt="MnQ Golf" style={{ height: 36, objectFit: "contain" }} />
        </div>
      </div>

      {/* Finalize week banner — commish only */}
      {weekToFinalize && (
        <button onClick={() => {
          setForceWeek(weekToFinalize);
          setOpenAllMatches(true);   // routes the scoring view to the right week's All Matches
          setOpenFinalize(true);     // and opens the finalize CTP popup directly
          setTab("scoring");
        }} style={{
          display: "flex", alignItems: "center", justifyContent: "center", gap: 10,
          width: "100%", maxWidth: 900, margin: "0 auto",
          padding: "12px 16px", background: K.act, border: "none",
          cursor: "pointer", flexShrink: 0,
          boxShadow: `0 2px 8px ${K.act}40`,
        }}>
          <span style={{ fontSize: FS.xs, fontWeight: FW.bold, color: K.bg, opacity: .7, letterSpacing: 1, textTransform: "uppercase" }}>Ready</span>
          <span style={{ fontSize: FS.base, fontWeight: FW.heavy, color: K.bg, letterSpacing: .3, textTransform: "uppercase" }}>
            Finalize Week {weekToFinalize}
          </span>
          <span style={{ fontSize: FS.lg, fontWeight: FW.heavy, color: K.bg, opacity: .85 }}>›</span>
        </button>
      )}

      {/* Turn-on-notifications banner — global nudge, dismissible.
          Card-style strip (vs the gold finalize banner) so the two read
          as different priorities. Tapping the body or the Enable pill both
          fire the prompt; the ✕ dismisses without enabling. */}
      {showNotifBanner && (
        <div style={{
          width: "100%", maxWidth: 900, margin: "0 auto", flexShrink: 0,
          padding: "0 14px",
        }}>
          <div style={{
            display: "flex", alignItems: "center", gap: 12,
            background: K.card, border: `1.5px solid ${K.act}`,
            borderRadius: 10, margin: "6px 0", padding: "10px 12px 10px 14px",
            boxShadow: `0 2px 8px ${K.act}25`,
          }}>
            <div style={{ flexShrink: 0, display: "flex" }}>{I.bell(20, K.act)}</div>
            <div style={{ flex: 1, lineHeight: 1.3 }}>
              <div style={{ fontSize: FS.sm, fontWeight: FW.heavy, color: K.t1 }}>Turn on notifications</div>
              <div style={{ fontSize: FS.xs, color: K.t2, fontWeight: FW.medium }}>Results, attest reminders, rainouts &amp; more</div>
            </div>
            <button
              onClick={enableNotifsFromBanner}
              disabled={notifBannerBusy}
              style={{
                flexShrink: 0, padding: "8px 14px", borderRadius: 8,
                background: K.act, border: "none", color: K.bg,
                fontSize: FS.sm, fontWeight: FW.heavy, letterSpacing: .3,
                cursor: notifBannerBusy ? "default" : "pointer",
                opacity: notifBannerBusy ? .5 : 1,
              }}
            >
              {notifBannerBusy ? "..." : "Enable"}
            </button>
            <button
              onClick={dismissNotifBanner}
              aria-label="Dismiss"
              style={{
                flexShrink: 0, width: 28, height: 28, borderRadius: 8,
                background: "transparent", border: "none", color: K.t3,
                fontSize: FS.lg, fontWeight: FW.bold, lineHeight: 1, cursor: "pointer",
                display: "flex", alignItems: "center", justifyContent: "center",
              }}
            >
              ✕
            </button>
          </div>
        </div>
      )}

      <div className="app-body" ref={appBodyRef}>
        <div style={{ maxWidth: 900, width: "100%", margin: "0 auto" }}>
          {/* upcomingBanner only renders on Standings + Schedule. Showing it on
              Players, Stats, CTP, Admin felt out of context — the user is doing
              an unrelated task, and the "your next match" banner clutters the
              top of every page. Scoring already excludes itself because the
              live scoring view IS the next-match context. */}
          {champion && (tab === "standings" || tab === "schedule") && (
            <div style={{ background: K.gold + "14", border: `1.5px solid ${K.gold}`, borderRadius: 10, margin: "6px 14px", padding: "12px 16px", textAlign: "center" }}>
              <span style={{ display: "inline-flex" }}>{I.trophy(28, K.gold)}</span>
              <div style={{ fontSize: FS.sm, fontWeight: FW.bold, color: K.gold, letterSpacing: 1, textTransform: "uppercase", marginTop: 2 }}>{season} Champions</div>
              <div style={{ fontSize: FS.lg, fontWeight: FW.heavy, color: K.t1 }}>{champion}</div>
            </div>
          )}
          {upcomingBanner && !champion && (tab === "standings" || tab === "schedule") && (() => {
            return (
              <div style={{ background: K.card, border: `1.5px solid ${bannerGrn}`, borderRadius: 10, margin: "6px 14px", padding: "10px 16px", display: "flex", alignItems: "center" }}>
                <div style={{ width: 80, flexShrink: 0, textAlign: "left", lineHeight: 1.3, padding: "6px 0" }}>
                  <div style={{ fontSize: FS.lg, fontWeight: FW.heavy, color: K.act, letterSpacing: .5 }}>{upcomingBanner.teeTime}</div>
                  <div style={{ fontSize: FS.sm, fontWeight: FW.bold, color: K.logoBright, letterSpacing: .5, textTransform: "uppercase" }}>{upcomingBanner.side === 'front' ? 'FRONT 9' : 'BACK 9'}</div>
                </div>
                <div style={{ flex: 1, textAlign: "center", lineHeight: 1.3 }}>
                  <div style={{ fontSize: FS.sm, color: K.t2, fontWeight: FW.medium }}>{upcomingBanner.date || ""}</div>
                  <div style={{ fontSize: FS.base, color: K.t1, fontWeight: FW.bold }}>Week {upcomingBanner.week}</div>
                </div>
                <div style={{ minWidth: 80, flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 6 }}>
                  {/* An individual group has no opponent — it's three playing
                      partners, so the right column lists them under the same
                      teal "Individual" eyebrow the group card on Schedule
                      uses. Names drop a size because there can be three. */}
                  {upcomingBanner.isIndivGroup ? (
                    <div style={{ textAlign: "right", lineHeight: 1.3 }}>
                      <div style={{ fontSize: FS.micro, fontWeight: FW.bold, color: K.teal, letterSpacing: 1, textTransform: "uppercase" }}>Individual</div>
                      {upcomingBanner.groupNames.map((n, i) => (
                        <div key={i} style={{ fontSize: FS.sm, fontWeight: FW.bold, color: K.t1 }}>{n}</div>
                      ))}
                    </div>
                  ) : (
                    <div style={{ textAlign: "right", lineHeight: 1.3 }}>
                      <div style={{ fontSize: FS.base, fontWeight: FW.bold, color: K.t1 }}>{upcomingBanner.oppName1}</div>
                      <div style={{ fontSize: FS.base, fontWeight: FW.bold, color: K.t1 }}>{upcomingBanner.oppName2}</div>
                    </div>
                  )}
                </div>
              </div>
            );
          })()}
          <div className="main-content fi" key={tab}>
          <ErrorBoundary>
          <Suspense fallback={TabFallback}>
          {tab === "standings" && <StandingsView teams={teams} players={activePlayers} matchResults={matchResults} leagueConfig={leagueConfig} schedule={schedule} fetchSeasonScores={fetchSeasonScores} course={courseData} fetchWeekScores={fetchWeekScores} scoringRules={scoringRules} fetchAllScores={fetchAllScores} saveMatchResult={saveMatchResult} dataLoaded={dataLoaded} leagueUser={effectiveUser} isComm={isComm} funRounds={funRounds} saveFunRound={saveFunRound} deleteFunRound={deleteFunRound} funScores={funScores} saveFunScores={saveFunScores} appToast={appToast} setPopupOpen={setPopupOpen} season={season} />}
          {tab === "scoring" && <LiveScoringView courseLoading={!courseLoaded} groupResults={groupResults} saveGroupResult={saveGroupResult} deleteGroupResult={deleteGroupResult} fetchSeasonScores={fetchSeasonScores} fetchAllScores={fetchAllScores} leagueUser={effectiveUser} players={activePlayers} teams={teams} course={courseData} schedule={schedule} holeScores={holeScores} saveScore={saveScore} scoringRules={scoringRules} matchResults={matchResults} saveMatchResult={saveMatchResult} deleteMatchResult={deleteMatchResult} ctpData={ctpData} saveCtp={saveCtp} setLiveWeek={setLiveWeek} fetchWeekScores={fetchWeekScores} isComm={isComm} commMode={commMode} leagueConfig={leagueConfig} saveWeekSchedule={saveWeekSchedule} setWeekSchedule={setWeekSchedule} deleteWeekSchedule={deleteWeekSchedule} applyScheduleOps={applyScheduleOps} openAllMatches={openAllMatches} onAllMatchesOpened={() => setOpenAllMatches(false)} openFinalize={openFinalize} onFinalizeOpened={() => setOpenFinalize(false)} forceWeek={forceWeek} onForceWeekUsed={() => setForceWeek(null)} setPopupOpen={setPopupOpen} recalcHandicaps={recalcHandicaps} clearWeekData={clearWeekData} autoSeedIfReady={autoSeedIfReady} attendance={attendance} saveAttendance={saveAttendance} funRounds={funRounds} saveFunRound={saveFunRound} deleteFunRound={deleteFunRound} funScores={funScores} saveFunScores={saveFunScores} season={season} appToast={appToast} />}
          {tab === "schedule" && <ScheduleView groupResults={groupResults} schedule={schedule} teams={teams} players={activePlayers} matchResults={matchResults} leagueUser={effectiveUser} leagueConfig={leagueConfig} course={courseData} fetchWeekScores={fetchWeekScores} fetchAllScores={fetchAllScores} scoringRules={scoringRules} isComm={isComm} saveScore={saveScore} saveMatchResult={saveMatchResult} setPopupOpen={setPopupOpen} appToast={appToast} dataLoaded={dataLoaded} attendance={attendance} saveAttendance={saveAttendance} funRounds={funRounds} saveFunRound={saveFunRound} deleteFunRound={deleteFunRound} funScores={funScores} saveFunScores={saveFunScores} season={season} />}
          {tab === "players" && <PlayersView leagueConfig={leagueConfig} players={activePlayers} course={courseData} schedule={schedule} scoringRules={scoringRules} fetchAllScores={fetchAllScores} members={members} dataLoaded={dataLoaded} />}
          {(tab === "stats" || tab === "ctp") && (
            <div style={{ display: "flex", justifyContent: "center", marginBottom: 10 }}>
              <div style={{ display: "flex", background: K.inp, borderRadius: 20, border: `1px solid ${K.bdr}`, padding: 3 }}>
                {[{ id: "stats", label: "Leaderboards" }, { id: "ctp", label: "Closest to Pin" }].map(opt => (
                  <button key={opt.id} onClick={() => setTab(opt.id)} style={{ padding: "6px 14px", borderRadius: 17, border: "none", cursor: tab === opt.id ? "default" : "pointer", fontSize: FS.sm, fontWeight: FW.bold, background: tab === opt.id ? K.acc : "transparent", color: tab === opt.id ? K.bg : K.t3 }}>{opt.label}</button>
                ))}
              </div>
            </div>
          )}
          {tab === "stats" && <StatsView courseLoading={!courseLoaded} leagueUser={effectiveUser} players={activePlayers} course={courseData} schedule={schedule} scoringRules={scoringRules} fetchSeasonScores={fetchSeasonScores} fetchAllScores={fetchAllScores} leagueConfig={leagueConfig} teams={teams} matchResults={matchResults} />}
          {tab === "ctp" && <CTPView ctpData={ctpData} players={activePlayers} isComm={isComm} saveCtp={saveCtp} />}
          {tab === "notifications" && <NotificationsSettings leagueUser={effectiveUser} appToast={appToast} />}
          {tab === "admin" && isComm && <AdminView groupResults={groupResults} players={players} savePlayer={savePlayer} deletePlayer={deletePlayer} teams={teams} saveTeam={saveTeam} deleteTeam={deleteTeam} schedule={schedule} saveWeekSchedule={saveWeekSchedule} setWeekSchedule={setWeekSchedule} deleteWeekSchedule={deleteWeekSchedule} applyScheduleOps={applyScheduleOps} course={courseData} saveCourseData={saveCourseData} scoringRules={scoringRules} saveScoringRules={saveScoringRules} leagueConfig={leagueConfig} saveLeagueConfig={saveLeagueConfig} members={members} saveMember={saveMember} deleteMember={deleteMember} authUser={authUser} matchResults={matchResults} saveMatchResult={saveMatchResult} resetSeasonData={resetSeasonData} startNewSeason={beginNewSeason} season={season} seasonComplete={isSeasonComplete(schedule)} importHistoricalScores={importHistoricalScores} recalcHandicaps={recalcHandicaps} autoSeedIfReady={autoSeedIfReady} clearWeekData={clearWeekData} fetchSeasonScores={fetchSeasonScores} fetchAllScores={fetchAllScores} />}
          </Suspense>
          </ErrorBoundary>
          {commMode && <div style={{ height: 44 }} />}
          </div>
        </div>
      </div>

      {slowWrites && (
        <div role="status" style={{
          position: "fixed", bottom: "calc(env(safe-area-inset-bottom, 0px) + 78px)", left: "50%", transform: "translateX(-50%)",
          background: K.card, color: K.t2, border: `1px solid ${K.warn}`, padding: "6px 14px", borderRadius: 999,
          fontSize: FS.xs, fontWeight: FW.bold, zIndex: 1050, boxShadow: "0 4px 16px rgba(0,0,0,0.25)",
        }}>Saving… waiting for connection</div>
      )}

      {/* App-level toast */}
      {appToastMsg && (
        <>
          <style>{`@keyframes appToastDown { 0% { transform: translateX(-50%) translateY(-20px); opacity: 0; } 100% { transform: translateX(-50%) translateY(0); opacity: 1; } }`}</style>
          <div style={{
            position: "fixed", top: 30, left: "50%", transform: "translateX(-50%)",
            background: appToastMsg.kind === "error" ? K.red : K.act, color: K.bg,
            padding: "12px 36px", borderRadius: 12,
            fontSize: FS.sm, fontWeight: FW.bold, zIndex: 1100,
            whiteSpace: "nowrap", maxWidth: "90vw", textAlign: "center",
            boxShadow: "0 8px 32px rgba(0,0,0,0.4)",
            animation: "appToastDown 0.3s ease",
          }}>{appToastMsg.msg}</div>
        </>
      )}

      {showMore && (
        <div onClick={() => setShowMore(false)} style={{ position: "fixed", inset: 0, zIndex: 150 }} />
      )}

      {showDeleteAccount && (
        <div style={{ position: "fixed", inset: 0, zIndex: 1000, background: "rgba(0,0,0,.55)", display: "flex", alignItems: "center", justifyContent: "center", padding: 20 }} onClick={() => { if (!deleteBusy) { setShowDeleteAccount(false); setDeletePw(""); setDeleteErr(""); } }}>
          <div onClick={(e) => e.stopPropagation()} style={{ width: "100%", maxWidth: 360, background: K.card, borderRadius: 16, padding: 24, boxShadow: "0 10px 40px rgba(0,0,0,.4)", fontFamily: "'League Spartan', sans-serif" }}>
            <div style={{ fontSize: FS.lg, fontWeight: FW.bold, color: K.t1, marginBottom: 10 }}>Delete Account</div>
            <div style={{ fontSize: FS.sm, color: K.t2, lineHeight: 1.5, marginBottom: 16 }}>
              This permanently deletes your account and removes you from the league. Your scores and match history remain part of the league record, but your login and profile will be erased. This cannot be undone.
            </div>
            {isPasswordUser && (
              <input
                type="password"
                value={deletePw}
                onChange={(e) => setDeletePw(e.target.value)}
                placeholder="Enter your password to confirm"
                autoComplete="current-password"
                style={{ width: "100%", padding: "12px 14px", borderRadius: 10, background: K.inp, border: `1px solid ${K.bdr}`, color: K.t1, fontSize: FS.base, marginBottom: 12, boxSizing: "border-box" }}
              />
            )}
            {deleteErr && <div style={{ fontSize: FS.sm, color: K.red, marginBottom: 12 }}>{deleteErr}</div>}
            <button onClick={doDeleteAccount} disabled={deleteBusy} style={{ width: "100%", padding: "13px 16px", borderRadius: 10, cursor: deleteBusy ? "default" : "pointer", fontSize: FS.base, fontWeight: FW.semibold, background: K.red, color: "#fff", border: "none", marginBottom: 8, opacity: deleteBusy ? .6 : 1 }}>
              {deleteBusy ? "Deleting…" : "Delete My Account"}
            </button>
            <button onClick={() => { if (!deleteBusy) { setShowDeleteAccount(false); setDeletePw(""); setDeleteErr(""); } }} disabled={deleteBusy} style={{ width: "100%", padding: "13px 16px", borderRadius: 10, cursor: deleteBusy ? "default" : "pointer", fontSize: FS.base, fontWeight: FW.semibold, background: "transparent", color: K.t2, border: `1px solid ${K.bdr}` }}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {showPlayerPicker && (
        <Popup onClose={() => setShowPlayerPicker(false)} maxWidth={340}>
          <div style={{ fontSize: FS.base, fontWeight: FW.bold, color: K.t1, marginBottom: 12, textAlign: "center" }}>Switch Player</div>
          {impersonating && (
            <button onClick={() => { setImpersonating(null); setShowPlayerPicker(false); }} style={{ width: "100%", padding: "10px 14px", marginBottom: 8, borderRadius: 8, background: K.teal + "15", border: `1px solid ${K.teal}40`, color: K.teal, fontSize: FS.sm, fontWeight: FW.bold, cursor: "pointer" }}>
              Back to My Account
            </button>
          )}
          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            {[...activePlayers].sort((a, b) => a.name.localeCompare(b.name)).map(p => {
              const isSelf = p.id === leagueUser.playerId;
              const isActive = impersonating?.playerId === p.id;
              return (
                <button key={p.id} onClick={() => {
                  if (isSelf) { setImpersonating(null); }
                  else { setImpersonating({ playerId: p.id, name: p.name }); }
                  setShowPlayerPicker(false);
                }} style={{
                  padding: "10px 14px", borderRadius: 8, cursor: "pointer", textAlign: "left",
                  background: isActive ? K.teal + "15" : isSelf ? K.acc + "10" : K.card,
                  border: `1px solid ${isActive ? K.teal + "40" : isSelf ? K.acc + "30" : K.bdr}`,
                  color: K.t1, fontSize: FS.base, fontWeight: FW.semibold, display: "flex", justifyContent: "space-between", alignItems: "center",
                }}>
                  <span>{p.name}</span>
                  {isSelf && <span style={{ fontSize: FS.xs, color: K.t3, fontWeight: FW.medium }}>(you)</span>}
                  {isActive && <span style={{ fontSize: FS.xs, color: K.teal, fontWeight: FW.medium }}>active</span>}
                </button>
              );
            })}
          </div>
          <button onClick={() => setShowPlayerPicker(false)} style={{ display: "block", width: "100%", margin: "12px 0 0", padding: "9px", background: K.inp, border: `1px solid ${K.bdr}`, borderRadius: 8, color: K.t2, fontSize: FS.sm, fontWeight: FW.semibold, cursor: "pointer" }}>
            Cancel
          </button>
        </Popup>
      )}

      {commMode && (
        // Two sibling buttons: a button inside a button is invalid HTML.
        <div style={{ width: "100%", maxWidth: 900, margin: "0 auto", background: K.act, display: "flex", justifyContent: "center", alignItems: "center", gap: 8, flexShrink: 0, zIndex: 200 }}>
          <button onClick={() => setShowPlayerPicker(true)} style={{ display: "flex", alignItems: "center", gap: 8, background: "none", border: "none", cursor: "pointer", padding: "8px 14px" }}>
            <span style={{ fontSize: FS.sm, color: K.bg, fontWeight: FW.heavy, letterSpacing: .5 }}>
              {impersonating ? `Logged in as ${impersonating.name}` : "Login as"}
            </span>
            <span style={{ fontSize: FS.xs, color: K.bg + "90" }}>▾</span>
          </button>
          {impersonating && (
            <button onClick={() => setImpersonating(null)} style={{ background: K.bg + "25", border: "none", borderRadius: 4, color: K.bg, fontSize: FS.xs, padding: "3px 8px", cursor: "pointer", fontWeight: FW.bold }}>Exit</button>
          )}
        </div>
      )}

      <UpdateBanner check={hasNewBundle} />

      <div className="bottom-nav" style={{ margin: "0 auto" }}>
        {tabs.map(t => {
          const active = tab === t.id || (t.id === "stats" && tab === "ctp");
          // Show red badge with count on the Scoring tab when the user
          // has pending attestations. Positioned absolutely over the icon
          // top-right corner so it doesn't widen the nav button.
          const showBadge = t.id === "scoring" && pendingAttestCount > 0;
          const badgeLabel = pendingAttestCount > 9 ? "9+" : String(pendingAttestCount);
          return (
            <button key={t.id} onClick={() => { setTab(t.id); setShowMore(false); }} style={{ flex: 1, background: active ? K.acc + "10" : "none", border: "none", cursor: "pointer", display: "flex", flexDirection: "column", alignItems: "center", gap: 2, transition: "all .2s", padding: "4px 0", borderRadius: 8 }}>
              <span style={{ display: "flex", position: "relative" }}>
                {I[t.icon](18, active ? K.acc : K.t3)}
                {showBadge && (
                  <span style={{
                    position: "absolute", top: -4, right: -8,
                    background: K.red, color: K.bg,
                    fontSize: FS.micro, fontWeight: FW.heavy, lineHeight: 1,
                    minWidth: 14, height: 14, padding: "0 3px",
                    borderRadius: 7, display: "flex",
                    alignItems: "center", justifyContent: "center",
                    boxSizing: "border-box",
                  }}>{badgeLabel}</span>
                )}
              </span>
              <span style={{ fontSize: FS.micro, fontWeight: active ? FW.semibold : FW.regular, color: active ? K.acc : K.t3 }}>{t.label}</span>
            </button>
          );
        })}
        <div style={{ flex: 1, position: "relative", display: "flex", justifyContent: "center" }}>
          <button aria-label="More" aria-expanded={showMore} onClick={() => setShowMore(!showMore)} style={{ width: "100%", background: showMore || moreItems.some(m => m.id === tab) ? K.acc + "10" : "none", border: "none", cursor: "pointer", display: "flex", flexDirection: "column", alignItems: "center", gap: 2, transition: "all .2s", padding: "4px 0", borderRadius: 8 }}>
            <span style={{ display: "flex" }}>{I.ellipsis(18, showMore || moreItems.some(m => m.id === tab) ? K.acc : K.t3)}</span>
            <span style={{ fontSize: FS.micro, fontWeight: showMore || moreItems.some(m => m.id === tab) ? FW.semibold : FW.regular, color: showMore || moreItems.some(m => m.id === tab) ? K.acc : K.t3 }}>More</span>
          </button>
          {showMore && (
            <div style={{ position: "fixed", bottom: `calc(42px + env(safe-area-inset-bottom, 0px))`, right: 14, background: K.card, border: `1px solid ${K.bdr}`, borderRadius: 12, padding: "6px 0", zIndex: 300, minWidth: 180, boxShadow: "0 -4px 20px rgba(0,0,0,.4)" }}>
              {moreItems.map((item) => {
                const active = tab === item.id;
                const isSignOut = item.id === "signout";
                const isDeleteAccount = item.id === "deleteaccount";
                return (
                  <div key={item.id}>
                    {isSignOut && (<>
                      <div style={{ borderTop: `1px solid ${K.bdr}`, margin: "4px 0" }} />
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "8px 16px" }}>
                        <span style={{ fontSize: FS.base, fontWeight: FW.regular, color: K.t1 }}>Dark Mode</span>
                        <button role="switch" aria-checked={darkMode} aria-label="Dark mode" onClick={(e) => { e.stopPropagation(); toggleTheme(); }} style={{
                          width: 44, height: 24, borderRadius: 12, border: "none", cursor: "pointer",
                          background: darkMode ? K.act : K.bdr,
                          position: "relative", transition: "background .2s",
                        }}>
                          <div style={{
                            width: 20, height: 20, borderRadius: 10,
                            background: "#fff",
                            position: "absolute", top: 2,
                            left: darkMode ? 22 : 2,
                            transition: "left .2s",
                            boxShadow: "0 1px 3px rgba(0,0,0,.3)",
                          }} />
                        </button>
                      </div>
                      <div style={{ borderTop: `1px solid ${K.bdr}`, margin: "4px 0" }} />
                    </>)}
                    {isDeleteAccount && <div style={{ borderTop: `1px solid ${K.bdr}`, margin: "10px 0 4px" }} />}
                    <button onClick={() => {
                      if (isSignOut) { doSignOut(); setShowMore(false); }
                      else if (isDeleteAccount) { setDeleteErr(""); setDeletePw(""); setShowDeleteAccount(true); setShowMore(false); }
                      else { setTab(item.id); setShowMore(false); }
                    }} style={{ display: "flex", alignItems: "center", gap: 10, width: "100%", padding: "10px 16px", background: active && !isSignOut && !isDeleteAccount ? K.acc + "12" : "transparent", border: "none", cursor: "pointer", textAlign: "left" }}>
                      <span style={{ display: "flex" }}>{I[item.icon](16, (isSignOut || isDeleteAccount) ? K.red : active ? K.acc : K.t3)}</span>
                      <span style={{ fontSize: FS.base, fontWeight: active && !isSignOut && !isDeleteAccount ? FW.semibold : FW.regular, color: (isSignOut || isDeleteAccount) ? K.red : active ? K.acc : K.t1 }}>{item.label}</span>
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
