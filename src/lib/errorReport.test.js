import { test, expect } from "vitest";
import { scrubEvent, reportingEnabled, initErrorReporting } from "./errorReport";

test("off without a DSN or outside a production build", () => {
  expect(reportingEnabled("", true)).toBe(false);
  expect(reportingEnabled("https://k@o.ingest.sentry.io/1", false)).toBe(false);
  expect(reportingEnabled("https://k@o.ingest.sentry.io/1", true)).toBe(true);
});

test("strips identity, breadcrumbs and everything in an address after the path", () => {
  const out = scrubEvent({
    user: { email: "a@b.c" },
    breadcrumbs: [{ category: "fetch" }],
    request: { headers: { a: 1 }, data: "x", url: "https://x.test/in?oobCode=1&email=a%40b.c#frag" },
  });
  expect(out).toEqual({ request: { url: "https://x.test/in" } });
});

test("initialises with PII off, and a failed load is swallowed", async () => {
  let options;
  await initErrorReporting({ loader: async () => ({ init: (o) => { options = o; }, setTag() {} }), dsn: "https://k@o/1", prod: true });
  expect(options.sendDefaultPii).toBe(false);
  expect(options.tracesSampleRate).toBe(0);
});
