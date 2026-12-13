#!/bin/bash
# Build the iOS app with Xcode 27 (Xcode 27.3 beta 2 today) — the toolchain every iPhone Duo build
# comes from (design-p15 D15.1). An iOS 26.x-SDK build runs letterboxed on the Duo in compatibility
# mode, and Xcode 26.6 cannot install onto the Duo at all; Xcode 26.6 stays the Mac's default
# (`xcode-select` is never touched) and the iPad / iPhone Air keep their Xcode 26.6 builds.
#
#   scripts/ios-x27.sh --sim                       a DEBUG simulator app (aarch64-sim)
#   scripts/ios-x27.sh --device [--release]        a device app (aarch64, --export-method debugging),
#                                                  DEBUG unless --release
#   scripts/ios-x27.sh --device … --allow-provisioning-updates
#                                                  let xcodebuild reach Apple's developer services
#                                                  (Tauri's archive always asks for it; this script
#                                                  drops it unless told, so a build signs with the
#                                                  profiles already on this Mac and reaches no one)
#
#   PF_X27_DEVELOPER_DIR  the Xcode 27 developer dir (default /Applications/Xcode-beta.app/Contents/Developer);
#                         refused below Xcode 27.1, which added the iPhone Duo
#   PF_X27_TARGET_DIR     the cargo target dir (default src-tauri/target/xcode27, ignored by src-tauri's
#                         `/target/`). An inherited CARGO_TARGET_DIR is NOT used: a worktree's usual one is
#                         the main tree's Xcode 26.6 cache, and rusqlite's bundled SQLite is C compiled
#                         against the active SDK — one cache across two SDKs mixes objects or rebuilds
#                         Ryan's cache back and forth.
#
# WHY A SHIM. Tauri's CLI (cargo-mobile2 0.22.5) runs `xcodebuild` — build, archive and export alike —
# with `full_env` (HOME, PATH, TERM, SSH_AUTH_SOCK and Tauri's own variables), which DROPS
# DEVELOPER_DIR: `/usr/bin/xcodebuild` then falls back to `xcode-select` and the build silently comes
# out of Xcode 26.6 / the iOS 26.5 SDK. PATH survives, so this script writes an `xcodebuild` shim into a
# temp dir, puts it first on PATH, and the shim pins DEVELOPER_DIR and runs Xcode 27's own xcodebuild.
# Every call it makes is listed in the hand-off dir's `xcodebuild-calls.txt`.
#
# Output: the build's own output goes to stderr (and build.log); stdout gets the SDK proof and, as
# its LAST line, the .app's path — `APP=$(scripts/ios-x27.sh --sim | tail -1)`. The app is handed on as
# a copy in src-tauri/gen/apple/build/x27/<sim-debug|device-debug|device-release>/PromptFlow.app
# (ignored with the rest of gen/apple/build/), beside `sdk-proof.txt` — so a later Xcode 26.6 build
# writing build/arm64-sim/ or the device .ipa (debug and release share ONE .ipa path) can never be
# mistaken for it. The hand-off dir is emptied before the build: a failed or refused build leaves
# nothing there.
#
# Exit 0 built, proven and handed on; 1 the build failed or left no product; 2 a refusal before
# building (an argument, no Xcode 27.1+); 3 the built app REFUSED — its DTSDKName older than 27.1 or not
# this mode's platform, its DTXcodeBuild not this Xcode's, or an LC_BUILD_VERSION sdk older than 27.1 —
# and nothing handed on.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
X27_DEV="${PF_X27_DEVELOPER_DIR:-/Applications/Xcode-beta.app/Contents/Developer}"
TARGET_DIR="${PF_X27_TARGET_DIR:-$REPO/src-tauri/target/xcode27}"
SDK_MIN_MAJOR=27
SDK_MIN_MINOR=1

die() { printf 'ios-x27: %s\n' "$*" >&2; exit 2; }
say() { printf '%s\n' "$*" >&2; }

MODE=""; RELEASE=""; ALLOW_PROV=""
for arg in "$@"; do
  case "$arg" in
    --sim) [ -z "$MODE" ] || die "give one of --sim and --device"; MODE=sim ;;
    --device) [ -z "$MODE" ] || die "give one of --sim and --device"; MODE=device ;;
    --release) RELEASE=1 ;;
    --allow-provisioning-updates) ALLOW_PROV=1 ;;
    -h|--help) sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown argument $arg (--sim | --device [--release] [--allow-provisioning-updates])" ;;
  esac
done
[ -n "$MODE" ] || die "say --sim or --device"
if [ "$MODE" = sim ]; then
  [ -z "$RELEASE" ] || die "--release is a device build's (the simulator build is DEBUG: the checks need the debug harness)"
  [ -z "$ALLOW_PROV" ] || die "--allow-provisioning-updates is a device build's (a simulator app is signed to run locally)"
fi

# ---- the toolchain: Xcode 27.1 or later, named by PF_X27_DEVELOPER_DIR ---------------------------
[ -x "$X27_DEV/usr/bin/xcodebuild" ] || die "no xcodebuild under $X27_DEV (PF_X27_DEVELOPER_DIR)"
XV=$(DEVELOPER_DIR="$X27_DEV" "$X27_DEV/usr/bin/xcodebuild" -version 2>/dev/null) || die "$X27_DEV/usr/bin/xcodebuild -version failed"
X_VERSION=$(printf '%s\n' "$XV" | sed -n 's/^Xcode \([0-9][0-9.]*\).*/\1/p' | head -1)
X_BUILD=$(printf '%s\n' "$XV" | sed -n 's/^Build version \(.*\)$/\1/p' | head -1)
[ -n "$X_VERSION" ] && [ -n "$X_BUILD" ] || die "could not read the Xcode version from: $XV"
# at_least VERSION — whether a dotted version is 27.1 or later.
at_least() {
  local maj min
  maj=${1%%.*}; min=${1#*.}; [ "$min" != "$1" ] || min=0; min=${min%%.*}
  [[ "$maj" =~ ^[0-9]+$ ]] && [[ "$min" =~ ^[0-9]+$ ]] || return 1
  [ "$maj" -gt "$SDK_MIN_MAJOR" ] || { [ "$maj" -eq "$SDK_MIN_MAJOR" ] && [ "$min" -ge "$SDK_MIN_MINOR" ]; }
}
at_least "$X_VERSION" || die "$X27_DEV is Xcode $X_VERSION — the iPhone Duo needs Xcode $SDK_MIN_MAJOR.$SDK_MIN_MINOR or later"
command -v npx >/dev/null || die "this needs npx"

case "$MODE" in
  sim) KIND=sim-debug; PLATFORM=iphonesimulator; VT_PLATFORM=IOSSIMULATOR ;;
  device) if [ -n "$RELEASE" ]; then KIND=device-release; else KIND=device-debug; fi; PLATFORM=iphoneos; VT_PLATFORM=IOS ;;
esac
GEN="$REPO/src-tauri/gen/apple"
HANDOFF="$GEN/build/x27/$KIND"
TMP=$(mktemp -d "${TMPDIR:-/tmp}/pf-ios-x27.XXXXXX")
TMP=$(cd "$TMP" && pwd -P)
trap 'rm -rf "$TMP"' EXIT

# ---- the shim -------------------------------------------------------------------------------------
mkdir -p "$TMP/bin"
{
  echo '#!/bin/sh'
  echo '# Written by scripts/ios-x27.sh: Tauri runs xcodebuild with an environment that drops'
  echo '# DEVELOPER_DIR, so this pins it and runs that Xcode'"'"'s own xcodebuild.'
  printf "export DEVELOPER_DIR='%s'\n" "$X27_DEV"
  if [ -z "$ALLOW_PROV" ]; then
    echo 'for a do'
    echo '  shift'
    printf "  if [ \"\$a\" = -allowProvisioningUpdates ]; then echo '(dropped -allowProvisioningUpdates)' >>'%s'; continue; fi\n" "$TMP/calls.txt"
    echo '  set -- "$@" "$a"'
    echo 'done'
  fi
  printf "printf 'DEVELOPER_DIR=%%s xcodebuild %%s\\\\n' \"\$DEVELOPER_DIR\" \"\$*\" >>'%s'\n" "$TMP/calls.txt"
  printf "exec '%s/usr/bin/xcodebuild' \"\$@\"\n" "$X27_DEV"
} >"$TMP/bin/xcodebuild"
chmod +x "$TMP/bin/xcodebuild"
: >"$TMP/calls.txt"

# ---- the build ------------------------------------------------------------------------------------
rm -rf "$HANDOFF"
mkdir -p "$HANDOFF" "$TARGET_DIR"
if [ -n "${CARGO_TARGET_DIR:-}" ] && [ "$CARGO_TARGET_DIR" != "$TARGET_DIR" ]; then
  say "ios-x27: not using the inherited CARGO_TARGET_DIR=$CARGO_TARGET_DIR (an Xcode 26.6 cache must not take Xcode 27 objects) — $TARGET_DIR instead (PF_X27_TARGET_DIR)"
fi
IPA_DIR="$GEN/build/arm64"
if [ "$MODE" = device ]; then
  # Debug and release write the SAME .ipa path: remove it first, so a failed build can never hand on
  # the other one's.
  rm -f "$IPA_DIR"/*.ipa
  ARGS=(ios build --target aarch64 --export-method debugging)
  [ -n "$RELEASE" ] || ARGS+=(--debug)
else
  ARGS=(ios build --debug --target aarch64-sim)
fi
: >"$TMP/start"
sleep 1
say "ios-x27: Xcode $X_VERSION ($X_BUILD) at $X27_DEV; CARGO_TARGET_DIR=$TARGET_DIR; npx tauri ${ARGS[*]}"
set +e
(
  cd "$REPO"
  for v in $(env | sed -n 's/^\(SIMCTL_CHILD_[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$v"; done
  export DEVELOPER_DIR="$X27_DEV" CARGO_TARGET_DIR="$TARGET_DIR" PATH="$TMP/bin:$PATH"
  npx tauri "${ARGS[@]}"
) 2>&1 | tee "$HANDOFF/build.log" >&2
rc=${PIPESTATUS[0]}
set -e
cp "$TMP/calls.txt" "$HANDOFF/xcodebuild-calls.txt"
if [ "$rc" != 0 ]; then
  say "ios-x27: the build FAILED (npx tauri exited $rc) — $HANDOFF/build.log; nothing handed on"
  rm -rf "$HANDOFF/PromptFlow.app"
  exit 1
fi
grep -q 'xcodebuild' "$TMP/calls.txt" || { say "ios-x27: the build never ran the shim's xcodebuild — refusing to trust it"; exit 1; }

# ---- the product ----------------------------------------------------------------------------------
if [ "$MODE" = sim ]; then
  BUILT="$GEN/build/arm64-sim/PromptFlow.app"
  [ -f "$BUILT/Info.plist" ] && [ "$BUILT/Info.plist" -nt "$TMP/start" ] || { say "ios-x27: no fresh $BUILT after the build"; exit 1; }
else
  IPA=""
  for f in "$IPA_DIR"/*.ipa; do [ -f "$f" ] && [ "$f" -nt "$TMP/start" ] && IPA=$f; done
  [ -n "$IPA" ] || { say "ios-x27: no fresh .ipa in $IPA_DIR after the build"; exit 1; }
  # Extract at once: the next device build (debug or release) overwrites this .ipa.
  mkdir -p "$TMP/ipa"
  ditto -x -k "$IPA" "$TMP/ipa" || { say "ios-x27: could not unpack $IPA"; exit 1; }
  BUILT="$TMP/ipa/Payload/PromptFlow.app"
  [ -f "$BUILT/Info.plist" ] || { say "ios-x27: $IPA has no Payload/PromptFlow.app"; exit 1; }
fi

# ---- the SDK proof, and the refusal ---------------------------------------------------------------
pl() { plutil -extract "$1" raw -o - "$BUILT/Info.plist" 2>/dev/null || echo "?"; }
SDK=$(pl DTSDKName); XB=$(pl DTXcodeBuild); XC=$(pl DTXcode); PV=$(pl DTPlatformVersion); MINOS=$(pl MinimumOSVersion)
EXE=$(pl CFBundleExecutable)
VT=$(DEVELOPER_DIR="$X27_DEV" xcrun vtool -show-build "$BUILT/$EXE" 2>&1) || VT="vtool failed: $VT"
VT_SDKS=$(printf '%s\n' "$VT" | awk '$1 == "sdk" { print $2 }' | tr '\n' ' ')
VT_PLATS=$(printf '%s\n' "$VT" | awk '$1 == "platform" { print $2 }' | tr '\n' ' ')
SHA=$(git -C "$REPO" rev-parse --short HEAD 2>/dev/null || echo unknown)
git -C "$REPO" diff --quiet HEAD 2>/dev/null || SHA="$SHA+dirty"
{
  echo "mode $KIND, built $(date '+%Y-%m-%d %H:%M:%S') from $SHA with Xcode $X_VERSION ($X_BUILD)"
  echo "DTSDKName $SDK"
  echo "DTPlatformVersion $PV"
  echo "DTXcode $XC"
  echo "DTXcodeBuild $XB"
  echo "MinimumOSVersion $MINOS"
  echo "vtool LC_BUILD_VERSION platform ${VT_PLATS% } sdk ${VT_SDKS% }"
} >"$TMP/proof.txt"
if [ "$MODE" = device ] && [ -f "$BUILT/embedded.mobileprovision" ]; then
  # The profile's plist, read out of its CMS envelope as text (no `security` call); names, dates and a
  # device count — never the certificates.
  python3 - "$BUILT/embedded.mobileprovision" >>"$TMP/proof.txt" <<'PY' || echo "profile: unreadable" >>"$TMP/proof.txt"
import plistlib, sys
b = open(sys.argv[1], "rb").read()
i, j = b.find(b"<?xml"), b.find(b"</plist>")
p = plistlib.loads(b[i:j + 8])
ent = p.get("Entitlements", {})
print(f"profile {p.get('Name')!s} (team {','.join(p.get('TeamIdentifier', []))}), "
      f"app id {ent.get('application-identifier')}, get-task-allow {ent.get('get-task-allow')}, "
      f"expires {p.get('ExpirationDate')}, {len(p.get('ProvisionedDevices', []))} provisioned device(s)")
PY
fi
cat "$TMP/proof.txt"

why=""
SDK_V=${SDK#"$PLATFORM"}
if [ "$SDK_V" = "$SDK" ]; then why="$why DTSDKName $SDK is not a $PLATFORM SDK;"
elif ! at_least "$SDK_V"; then why="$why DTSDKName $SDK is older than $PLATFORM$SDK_MIN_MAJOR.$SDK_MIN_MINOR;"; fi
[ "$XB" = "$X_BUILD" ] || why="$why DTXcodeBuild $XB is not this Xcode's ($X_BUILD);"
[ -n "${VT_SDKS// /}" ] || why="$why vtool read no LC_BUILD_VERSION sdk;"
for s in $VT_SDKS; do at_least "$s" || why="$why an LC_BUILD_VERSION sdk $s older than $SDK_MIN_MAJOR.$SDK_MIN_MINOR;"; done
for p in $VT_PLATS; do [ "$p" = "$VT_PLATFORM" ] || why="$why an LC_BUILD_VERSION platform $p, not $VT_PLATFORM;"; done
if [ -n "$why" ]; then
  say "ios-x27: REFUSED —$why nothing handed on"
  rm -rf "$HANDOFF/PromptFlow.app"
  exit 3
fi

ditto "$BUILT" "$HANDOFF/PromptFlow.app"
cp "$TMP/proof.txt" "$HANDOFF/sdk-proof.txt"
echo "$HANDOFF/PromptFlow.app"
