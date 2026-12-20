# Reproducible Android APK/AAB Builder for NexDrive Mobile (Capacitor 6)
# Usage:
#   docker compose -f docker/docker-compose.mobile-build.yml run --rm android-builder
#
# Installs JDK 17 (Eclipse Temurin), Node.js 20 LTS, and Android SDK 34/35 + Build-Tools.

FROM eclipse-temurin:17-jdk-jammy

ENV DEBIAN_FRONTEND=noninteractive \
    ANDROID_HOME=/opt/android-sdk \
    ANDROID_SDK_ROOT=/opt/android-sdk \
    GRADLE_USER_HOME=/gradle-cache \
    PATH="/opt/android-sdk/cmdline-tools/latest/bin:/opt/android-sdk/platform-tools:/opt/android-sdk/build-tools/34.0.0:${PATH}"

ARG CMDLINE_TOOLS_URL="https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip"
ARG NODE_MAJOR="20"

# Base build utilities + Node.js 20 LTS
RUN apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates \
        curl \
        git \
        unzip \
        xz-utils \
    && curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && rm -rf /var/lib/apt/lists/*

# Android SDK Command-Line Tools + Platforms 34/35 + Build-Tools 34/35
RUN mkdir -p "${ANDROID_HOME}/cmdline-tools" "${GRADLE_USER_HOME}" \
    && curl -fsSL "${CMDLINE_TOOLS_URL}" -o /tmp/cmdline-tools.zip \
    && unzip -q /tmp/cmdline-tools.zip -d "${ANDROID_HOME}/cmdline-tools" \
    && mv "${ANDROID_HOME}/cmdline-tools/cmdline-tools" "${ANDROID_HOME}/cmdline-tools/latest" \
    && rm -f /tmp/cmdline-tools.zip \
    && yes | sdkmanager --licenses > /dev/null \
    && sdkmanager --install \
        "platform-tools" \
        "platforms;android-34" \
        "platforms;android-35" \
        "build-tools;34.0.0" \
        "build-tools;35.0.0" \
    && rm -rf "${ANDROID_HOME}/.temp" /tmp/*

WORKDIR /workspace

# Default command builds frontend, syncs Capacitor Android, and assembles debug APK.
# Override via docker compose command for assembleRelease / bundleRelease.
CMD ["bash", "-lc", "\
  set -euo pipefail && \
  cd /workspace/frontend && npm ci && npm run build && \
  cd /workspace/mobile && npm ci && npx cap sync android && \
  cd /workspace/mobile/android && chmod +x gradlew && ./gradlew assembleDebug && \
  mkdir -p /workspace/mobile/out && \
  cp -f app/build/outputs/apk/debug/app-debug.apk /workspace/mobile/out/nexdrive-debug.apk && \
  echo 'APK ready: mobile/out/nexdrive-debug.apk' \
"]
