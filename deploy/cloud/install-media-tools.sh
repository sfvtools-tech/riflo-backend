#!/bin/bash
set -euo pipefail
python_bin=${PYTHON_BIN:-python3}
command -v "$python_bin" >/dev/null
"$python_bin" -c 'import sys; assert sys.version_info >= (3, 11), "yt-dlp requires Python 3.11 or newer"'
"$python_bin" -m venv /opt/riflo-tools
/opt/riflo-tools/bin/pip install 'yt-dlp[default]==2026.10.26' 'yt-dlp-ejs==0.8.0'
archive=ffmpeg-n9.0.2-39-g7adfbe40dc-linux64-gpl-9.0.tar.xz
# Upstream prunes daily builds after about two weeks; only month-end builds are retained.
url=https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-10-31-12-59
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
curl -fL "$url/$archive" -o "$stage/$archive"
printf "%s  %s\n" 73e29a56974ae5a651133a04584c7483b21afe941e17dc91d79814a758b608d3 "$stage/$archive" | sha256sum -c -
tar -xJf "$stage/$archive" -C "$stage"
install -m0755 "$stage/${archive%.tar.xz}/bin/ffmpeg" /usr/local/bin/ffmpeg
install -m0755 "$stage/${archive%.tar.xz}/bin/ffprobe" /usr/local/bin/ffprobe
/usr/local/bin/ffmpeg -hide_banner -h protocol=http 2>&1 | grep -E 'request_size|multiple_requests|short_seek_size'
# The graphics overlay is VP9 with alpha.
/usr/local/bin/ffmpeg -hide_banner -encoders 2>&1 | grep -q libvpx-vp9
/opt/riflo-tools/bin/yt-dlp --version
# Short-video graphics: pinned chrome-headless-shell for @hyperframes/producer (PRODUCER_HEADLESS_SHELL_PATH).
export DEBIAN_FRONTEND=noninteractive
apt-get update
asound=libasound2t64
apt-cache show "$asound" >/dev/null 2>&1 || asound=libasound2
apt-get install -y unzip libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 libxkbcommon0 libatspi2.0-0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 libpango-1.0-0 libcairo2 "$asound"
chrome_version=158.0.8127.107
curl -fL "https://storage.googleapis.com/chrome-for-testing-public/$chrome_version/linux64/chrome-headless-shell-linux64.zip" -o "$stage/chrome.zip"
printf "%s  %s\n" a471489f6d63a8bf235009d2a74f4465e9adff3c79eb8620602775a284b999af "$stage/chrome.zip" | sha256sum -c -
rm -rf "/opt/chrome-headless-shell/$chrome_version"
install -d -m0755 "/opt/chrome-headless-shell/$chrome_version"
unzip -q "$stage/chrome.zip" -d "/opt/chrome-headless-shell/$chrome_version"
chrome="/opt/chrome-headless-shell/$chrome_version/chrome-headless-shell-linux64/chrome-headless-shell"
if ldd "$chrome" | grep 'not found'; then exit 1; fi
