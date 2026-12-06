# F-Droid

Both GitHub and F-Droid ship the same app with one signature. F-Droid builds the release from the tag and
publishes the project's own signed APK only if its build is the same file apart from the signature
(`Binaries:` and `AllowedAPKSigningKeys:` in `io.github.kaan88.selfpush.yml`). A user can then move between
the GitHub and the F-Droid build without reinstalling. The price: the build must be reproducible, and a
release whose build is not does not appear on F-Droid. There are no flavors: the app has no updater and no
Google library, so the one release build serves both.

## Each release

Do these with the normal release, on the same day. F-Droid finds a new `vX.Y.Z` tag by itself, usually within
a day, and its build fails if the signed APK of step 4 is not there yet.

1. Raise `appVersionCode` / `appVersionName` in `android/app/build.gradle.kts` and add
   `android/fastlane/metadata/android/en-US/changelogs/<versionCode>.txt` (what F-Droid shows as "What's new")
   before tagging.
2. Push the tag `vX.Y.Z`. The `Android` workflow (`.github/workflows/android.yml`) runs (also on every push to
   `main` touching `android/`, and by hand: `gh workflow run Android --ref main`):
   - `check`: unit tests and lint.
   - `reproducible` builds the unsigned release APK twice on Linux (two folders, Java 21 and 17), fails if the
     two differ and uploads it as `selfpush-unsigned-apk`.
   - `fdroid` runs F-Droid's own tool (fdroidserver) on the recipe here at this commit. It takes the version
     from the Gradle file, so the recipe here needs no edit per release.
   - `fdroid-match` fails unless one APK of the tool's output is byte for byte the `reproducible` one. Go on
     only when it is green.
3. Download that APK (`gh run download <run> -n selfpush-unsigned-apk`) and sign it locally with the release
   key (`android/keystore.properties`; CI has no signing secrets):
   `apksigner sign --ks <keystore> --ks-key-alias <alias> --alignment-preserved true --out selfpush-fdroid-X.Y.Z.apk app-release-unsigned.apk`
   It must be signed with `--alignment-preserved true`, or the signer changes the file and F-Droid's
   comparison fails. Check: `apksigner verify --print-certs selfpush-fdroid-X.Y.Z.apk` shows SHA-256
   `9de1e2f6bb183781d3a9d1e3bf1b80216333ae5bb34996986678dea56194adc5`.
4. Make a GitHub **pre-release** with the tag `vX.Y.Z-fdroid` on the same commit and attach the signed APK as
   `selfpush-fdroid-X.Y.Z.apk`:
   `gh release create vX.Y.Z-fdroid selfpush-fdroid-X.Y.Z.apk --prerelease --latest=false`.
   The normal release `vX.Y.Z` gets the normally signed APK (`./gradlew assembleRelease` with the keystore).
   Pre-releases are skipped by F-Droid's tag check (`UpdateCheckMode: Tags ^v[0-9.]+$`).
5. Nothing to do on fdroiddata for an ordinary release once the app is listed: its update check
   (`AutoUpdateMode: Version`, `UpdateCheckMode: Tags`) adds the new version by copying the last build entry.
   If a version is missing a few days later, the build log linked from https://monitor.f-droid.org says why.

## Getting listed

F-Droid does not take an app younger than three months. The merge request to
https://gitlab.com/fdroid/fdroiddata is opened around **early March 2027**, from a fork (`Kaan88/fdroiddata`,
a branch `io.github.kaan88.selfpush`), adding `metadata/io.github.kaan88.selfpush.yml`: the recipe here
brought up to date (the newest version in `CurrentVersion` and in the build entry, `commit:` its tag) plus
`UpdateCheckData: android/app/build.gradle.kts|appVersionCode = (\d+)|.|appVersionName = "([^"]+)"`.
Until then every release still runs the workflow and gets its `-fdroid` pre-release, so every version is ready.

## What can break it

- Renaming `appVersionCode` / `appVersionName` (F-Droid's update check reads them by name).
- A new Gradle wrapper version that F-Droid's Gradle launcher does not know yet.
- Any pre-built file (AAR/JAR in the repository) or a Maven repository other than Google's and Maven Central.
- Anything that makes the build depend on the machine: a timestamp, an absolute path, an unpinned version,
  the dependency-metadata blob (`dependenciesInfo` is off). The `reproducible` job is the check.
- A change of the `android/app` folder, the tag format, the pre-release APK address or the signing key: change
  `subdir:`, `UpdateCheckMode`, `Binaries`, `AllowedAPKSigningKeys` here and on fdroiddata.

If the builds differ, unpack both APKs and compare (`diffoscope`, or `unzip` and `diff -r`). A published
version cannot be repaired on F-Droid; fix the cause and release a new version.

Checked (2026-12-07): two `assembleRelease` builds on Windows from two different folders, without the
keystore, gave byte-identical unsigned APKs.
