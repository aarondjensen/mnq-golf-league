# Releasing the Android app

The app ships to league members through Google Play's **closed testing** track.
Members install it from the Play Store app and get updates automatically, even
though the app is not publicly listed.

## Why closed testing, not internal

Both tracks distribute the real app to real devices without a public listing.
The difference is that this is a personal developer account created after
13 Nov 2023, so production access requires **12 testers opted in to a closed
test, continuously, for 14 days**. Internal testing does not count toward that
gate. Closed testing does the same distribution job *and* banks the clock, so
there is no reason to use internal here.

Tester lists are per-track. Promoting a release from internal to closed moves
the build but not the testers — everyone has to opt in again through the closed
track's own opt-in link, and the 14-day clock only starts once 12 of them have.

## Signing

Release builds are signed from `android/keystore.properties`, which is
untracked. Create it locally:

```properties
storeFile=/absolute/path/to/mnq-upload.jks
storePassword=...
keyAlias=upload
keyPassword=...
```

Without that file the release build still succeeds, but comes out unsigned and
Play will reject it.

**Back up the keystore and its passwords somewhere durable** — a password
manager, not just the laptop. If the upload key is lost, the only recovery is a
key reset request to Google, which stalls releases for days.

Note that Play re-signs the uploaded bundle with its own app signing key. That
key's SHA-1 must be registered in the Firebase project alongside the upload
key's, or Google and Apple sign-in fail for every user at once. Play Console
shows it under **Setup → App signing**.

## Building an uploadable bundle

```sh
npm run build            # vite build → dist/
npx cap sync android     # copy web assets and plugin config into android/
cd android
./gradlew bundleRelease  # → app/build/outputs/bundle/release/app-release.aab
```

## Version numbering

Play rejects any upload that reuses a `versionCode`. Bump it in
`android/app/build.gradle` for every build you upload, to any track. Bump
`versionName` when the change is worth showing to members.

`versionCode 1` was consumed by the first testing upload.
