#!/usr/bin/env bash
# Verify Android domain, VAD, sync crypto, and correction-window contracts against shared contracts/.
set -euo pipefail
cd "$(dirname "$0")/.."
sdk="${ANDROID_SDK_ROOT:-${ANDROID_HOME:-$HOME/Library/Android/sdk}}"
platform="$sdk/platforms/android-36/android.jar"
java_bin="${JAVA_HOME:+$JAVA_HOME/bin/}"
test -f "$platform"

version=0.0.20131108.vaadin1
jar_path="com/vaadin/external/google/android-json/$version/android-json-$version.jar"
json_jar="$HOME/.m2/repository/$jar_path"
test -f "$json_jar" || { echo "Missing $json_jar; run android/check-polish.sh first"; exit 1; }

bcprov_jar="$(find "$HOME/.gradle/caches/modules-2/files-2.1/org.bouncycastle/bcprov-jdk18on/1.79" -name 'bcprov-jdk18on-1.79.jar' | head -n1)"
test -f "$bcprov_jar" || { echo "Missing bcprov-jdk18on-1.79.jar in Gradle cache"; exit 1; }

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

"${java_bin}javac" --release 17 -encoding UTF-8 -classpath "$json_jar:$bcprov_jar:$platform" -d "$work" \
    android/src/main/java/dev/yanmo/ime/{SyncCrypto,SyncModels,AdaptiveVad,AudioHighPassFilter,Lexicon,PhoneticMatcher,Polish,EditorContext,CorrectionWindow,VoiceSession,VoiceFailureHistory,LocalAsr,Manuscripts,ScreenCapture}.java \
    android/tools/AndroidContractsCheck.java

"${java_bin}java" -classpath "$work:$json_jar:$bcprov_jar:$platform" dev.yanmo.ime.AndroidContractsCheck contracts
