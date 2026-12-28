#!/bin/bash
# Builds build/lampa-native.apk and build/lampa-native-mic.apk (mic/: the microphone's helper, Mic.java says why) with
# plain SDK tools (no Gradle).
# Optional, in the environment or app/local.env (not in git):
#   HOME_SERVER=host:port   a computer at home running worker/home-server/voice-claude.py (Claude for voice search
#                           and a film's notes): plain http to that host only. Without it both are off (Story so far's
#                           recap comes from the worker's /recap).
#   UPDATE_REPO=owner/name  whose GitHub releases Settings → Update offers: only for a build signed with those releases'
#                           key (release.yml sets it; a rebuild to compare with a release needs the same). Without it the
#                           app never asks GitHub and has no Update row.
#   KEYSTORE, KS_PASS, KEY_ALIAS   release signing; else the local debug key (made when missing).
# DEBUGGABLE=1: for the emulator (tools/emulator.sh), whose user build has no root: run-as copies the sign-in in.
set -euo pipefail
cd "$(dirname "$0")"
# shellcheck source=/dev/null
[ -f local.env ] && . ./local.env
SDK="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
BT="$SDK/build-tools/36.1.0"
JAR="$SDK/platforms/android-36/android.jar"
HOME_SERVER=${HOME_SERVER:-}
if [ -n "$HOME_SERVER" ] && [[ ! $HOME_SERVER =~ ^[A-Za-z0-9.-]+:[0-9]{1,5}$ ]]; then
    echo "HOME_SERVER must be host:port, e.g. 192.168.1.20:8790" >&2
    exit 1
fi
UPDATE_REPO=${UPDATE_REPO:-}
if [ -n "$UPDATE_REPO" ] && [[ ! $UPDATE_REPO =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]]; then
    echo "UPDATE_REPO must be owner/name" >&2
    exit 1
fi

rm -rf build && mkdir -p build/classes build/gen build/mic/classes
cp -R res build/gen/res
sed "s|android:name=\"home_server\" android:value=\"\"|android:name=\"home_server\" android:value=\"$HOME_SERVER\"|
s|android:name=\"update_repo\" android:value=\"\"|android:name=\"update_repo\" android:value=\"$UPDATE_REPO\"|" \
    AndroidManifest.xml > build/gen/AndroidManifest.xml
if [ -n "$HOME_SERVER" ]; then # plain http to the home server only; the rest stays https
    sed -i.orig "s|</network-security-config>|<domain-config cleartextTrafficPermitted=\"true\"><domain includeSubdomains=\"false\">${HOME_SERVER%:*}</domain></domain-config></network-security-config>|" \
        build/gen/res/xml/net.xml
    rm build/gen/res/xml/net.xml.orig
fi
# Version: minutes since 2020 at the commit (its committer time: a commit dated before the last release's would
# not update it), and its tag or hash.
at=$(git log -1 --format=%ct 2>/dev/null || date +%s)
version=(--target-sdk-version 30 --replace-version --version-code $(((at - 1577836800) / 60))
    --version-name "$(git describe --tags --always 2>/dev/null || echo dev)" ${DEBUGGABLE:+--debug-mode})
"$BT/aapt2" compile --dir build/gen/res -o build/res.zip
"$BT/aapt2" link -o build/unsigned.apk -I "$JAR" --manifest build/gen/AndroidManifest.xml -R build/res.zip "${version[@]}"
"$BT/aapt2" link -o build/mic/unsigned.apk -I "$JAR" --manifest mic/AndroidManifest.xml "${version[@]}"
javac -encoding UTF-8 --release 21 -classpath "$JAR" -d build/classes src/local/lampanative/*.java
javac -encoding UTF-8 --release 21 -classpath "$JAR" -d build/mic/classes mic/src/local/lampanative/mic/*.java
"$BT/d8" --release --min-api 30 --lib "$JAR" --output build build/classes/local/lampanative/*.class
"$BT/d8" --release --min-api 30 --lib "$JAR" --output build/mic build/mic/classes/local/lampanative/mic/*.class
if [ -n "${KEYSTORE:-}" ]; then
    sign=(--ks "$KEYSTORE" --ks-pass env:KS_PASS ${KEY_ALIAS:+--ks-key-alias "$KEY_ALIAS"})
else
    debug="$HOME/.android/debug.keystore"
    if [ ! -f "$debug" ]; then # as Android Studio makes it
        mkdir -p "$(dirname "$debug")"
        keytool -genkeypair -keystore "$debug" -storepass android -keypass android -alias androiddebugkey \
            -keyalg RSA -keysize 2048 -validity 10000 -dname "CN=Android Debug,O=Android,C=US" > /dev/null
    fi
    sign=(--ks "$debug" --ks-pass pass:android)
fi
# The same commit gives the same APK: classes.dex dated at the commit, no extra file attributes, no v1 signature
# (its entries carry the signing time). TZ: zip stores local time. Both signed alike: the helper serves only this key.
stamp=$(date -u -r "$at" +%Y%m%d%H%M.%S 2>/dev/null || date -u -d "@$at" +%Y%m%d%H%M.%S)
apk() { # $1: the directory with unsigned.apk and classes.dex, $2: the APK made
    (cd "$1" && TZ=UTC touch -t "$stamp" classes.dex && TZ=UTC zip -qX unsigned.apk classes.dex)
    "$BT/zipalign" -f 4 "$1/unsigned.apk" "$1/aligned.apk"
    "$BT/apksigner" sign "${sign[@]}" --v1-signing-enabled false --v4-signing-enabled false --out "$2" "$1/aligned.apk"
}
apk build build/lampa-native.apk
apk build/mic build/lampa-native-mic.apk
echo "Built build/lampa-native.apk and build/lampa-native-mic.apk"
