// Only what errorReport.js uses, so the rest of the SDK (replay, tracing, feedback) is left out of the download.
export { init, setTag, withScope, captureException } from "@sentry/browser";
