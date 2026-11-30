#!/usr/bin/env bash
# Run JVM unit checks for Android large-screen T9 layout, wide/narrow schema memory, and unified height.
set -euo pipefail

android_root="$(cd "$(dirname "$0")" && pwd)"
sdk="${ANDROID_SDK_ROOT:-${ANDROID_HOME:-$HOME/Library/Android/sdk}}"
checkout="${YANMO_ANDROID_BUILD_CHECKOUT:-$HOME/.cache/codex/yanmo-android/cyime-build-1.15.94}"
gradle_cache="${GRADLE_USER_HOME:-$HOME/.gradle}/caches/modules-2/files-2.1"

test -f "$checkout/gradlew"

classes_dir="$checkout/app/build/tmp/kotlin-classes/debug"
javac_dir="$checkout/app/build/intermediates/javac/debug/compileDebugJavaWithJavac/classes"
if [[ ! -d "$classes_dir/dev/yanmo/ime" ]]; then
    ANDROID_HOME="$sdk" ANDROID_SDK_ROOT="$sdk" "$checkout/gradlew" -p "$checkout" \
        :app:compileDebugKotlin \
        -x :app:prepareJapaneseDictionaries \
        -x :app:prepareAzooKeyLibraries
fi

find_jar() {
    local group_path="$1"
    local pattern="$2"
    find "$gradle_cache/$group_path" -name "$pattern" ! -name "*-sources.jar" ! -name "*-javadoc.jar" 2>/dev/null \
        | sort -V \
        | tail -n 1
}

compiler_jar="$(find_jar "org.jetbrains.kotlin/kotlin-compiler-embeddable" "kotlin-compiler-embeddable-2.4.*.jar")"
if [[ -z "$compiler_jar" ]]; then
    compiler_jar="$(find_jar "org.jetbrains.kotlin/kotlin-compiler-embeddable" "kotlin-compiler-embeddable-*.jar")"
fi
stdlib_jar="$(find_jar "org.jetbrains.kotlin/kotlin-stdlib" "kotlin-stdlib-2.4.*.jar")"
if [[ -z "$stdlib_jar" ]]; then
    stdlib_jar="$(find_jar "org.jetbrains.kotlin/kotlin-stdlib" "kotlin-stdlib-*.jar")"
fi
script_jar="$(find_jar "org.jetbrains.kotlin/kotlin-script-runtime" "kotlin-script-runtime-2.4.*.jar")"
if [[ -z "$script_jar" ]]; then
    script_jar="$(find_jar "org.jetbrains.kotlin/kotlin-script-runtime" "kotlin-script-runtime-*.jar")"
fi
reflect_jar="$(find_jar "org.jetbrains.kotlin/kotlin-reflect" "kotlin-reflect-*.jar")"
coro_jar="$(find_jar "org.jetbrains.kotlinx/kotlinx-coroutines-core-jvm" "kotlinx-coroutines-core-jvm-*.jar")"
junit_jar="$(find_jar "junit/junit" "junit-*.jar")"
hamcrest_jar="$(find_jar "org.hamcrest/hamcrest-core" "hamcrest-core-*.jar")"
android_jar="$sdk/platforms/android-36/android.jar"
if [[ ! -f "$android_jar" ]]; then
    android_jar="$(find "$sdk/platforms" -maxdepth 2 -name "android.jar" 2>/dev/null | sort -V | tail -n 1)"
fi

for req in "$compiler_jar" "$stdlib_jar" "$reflect_jar" "$junit_jar" "$hamcrest_jar" "$android_jar"; do
    test -f "$req" || { echo "Missing required test dependency: $req" >&2; exit 1; }
done

tmp_out="$(mktemp -d)"
trap 'rm -rf "$tmp_out"' EXIT

compiler_cp="$compiler_jar:$stdlib_jar:$reflect_jar"
[[ -n "$script_jar" ]] && compiler_cp="$compiler_cp:$script_jar"
[[ -n "$coro_jar" ]] && compiler_cp="$compiler_cp:$coro_jar"

test_cp="$classes_dir"
[[ -d "$javac_dir" ]] && test_cp="$test_cp:$javac_dir"
test_cp="$test_cp:$stdlib_jar:$junit_jar:$hamcrest_jar:$android_jar"

java -cp "$compiler_cp" org.jetbrains.kotlin.cli.jvm.K2JVMCompiler \
    -classpath "$test_cp" \
    -Xfriend-paths="$classes_dir" \
    -d "$tmp_out" \
    -no-stdlib \
    "$android_root/tools/YanmoLargeScreenTest.kt"

java -cp "$tmp_out:$test_cp" org.junit.runner.JUnitCore dev.yanmo.ime.YanmoLargeScreenTest
