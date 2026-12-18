#!/usr/bin/env bash
# Builds dist/DrectAgent.exe (Windows, 64-bit) from macOS or Linux.
#
#   API_BASE=https://api.example.com VERSION=2.0.0 ./build.sh
#
# The API address is compiled in. OBFUSCATE sets how much the build is hidden:
#   off   (default) plain `go build`. Nothing is scrambled; the API address and the DPAPI entropy are readable in the
#                   exe. This is what Windows Defender and other antivirus trust: garble-obfuscated binaries are
#                   routinely flagged as a false positive (e.g. Trojan:Win32/Gracing) because encrypted strings and a
#                   decrypting stub look like a packer. Readability is not a security hole: the API address is already
#                   visible in network traffic, and agent.dat is protected by machine-scoped DPAPI, not by the entropy.
#   full            garble -literals -tiny: names scrambled, string literals (API address, DPAPI entropy) encrypted,
#                   symbols/paths/panic details stripped. Hardest to read, but the most likely to trip antivirus and
#                   SmartScreen. Use only with a code-signing certificate (SIGN_CERT/SIGN_KEY), which clears both.
#
# Needs: Go (https://go.dev/dl) and go-winres (go install github.com/tc-hib/go-winres@latest): the setup window's
#        Windows controls need its manifest. OBFUSCATE=full also needs garble (go install mvdan.cc/garble@latest).
# Optional: osslsigncode + an Authenticode certificate (SIGN_CERT/SIGN_KEY) to code-sign the exe (recommended, and
#           the real fix for antivirus / SmartScreen warnings on an unsigned exe).
set -euo pipefail
cd "$(dirname "$0")"

: "${API_BASE:?set API_BASE, e.g. API_BASE=https://api.example.com}"
VERSION="${VERSION:-2.0.0}"
OBFUSCATE="${OBFUSCATE:-off}"
case "$API_BASE" in
  https://*) ;;
  http://localhost*|http://127.0.0.1*) echo "WARNING: building against a local http API (testing only)" ;;
  *) echo "API_BASE must start with https://" >&2; exit 1 ;;
esac
case "$OBFUSCATE" in
  off|full) ;;
  *) echo "OBFUSCATE must be 'off' or 'full'" >&2; exit 1 ;;
esac
command -v go-winres >/dev/null || { echo "go-winres not found: go install github.com/tc-hib/go-winres@latest" >&2; exit 1; }
if [[ "$OBFUSCATE" == full ]]; then
  command -v garble >/dev/null || { echo "garble not found: go install mvdan.cc/garble@latest" >&2; exit 1; }
fi

go test ./...

mkdir -p dist
# Manifest (Common Controls v6 + DPI awareness, needed by the native setup window) and version info.
(cd cmd/drect-agent && go-winres simply --arch amd64 --manifest gui \
  --product-name "Drect HR Biometric Agent" --file-description "Drect HR Biometric Agent" \
  --product-version "$VERSION" --file-version "$VERSION" --original-filename DrectAgent.exe)
ls cmd/drect-agent/rsrc_windows_amd64.syso >/dev/null || { echo "ERROR: go-winres made no resource file" >&2; exit 1; }

# The API address goes in as a Go string literal (garble -literals encrypts those; -ldflags -X values stay readable).
gen=cmd/drect-agent/zz_apibase_gen.go
trap 'rm -f "$gen" cmd/drect-agent/rsrc_windows_*.syso' EXIT
printf 'package main\n\nfunc init() { apiBase = %s }\n' "$(printf '%s' "$API_BASE" | python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))')" > "$gen"

if [[ "$OBFUSCATE" == full ]]; then
  echo "Building with garble (OBFUSCATE=full); antivirus may flag an unsigned build."
  GOOS=windows GOARCH=amd64 CGO_ENABLED=0 garble -literals -tiny -seed=random \
    build -trimpath -ldflags "-s -w -buildid= -X main.version=${VERSION}" \
    -o dist/DrectAgent.exe ./cmd/drect-agent
else
  GOOS=windows GOARCH=amd64 CGO_ENABLED=0 \
    go build -trimpath -ldflags "-s -w -buildid= -X main.version=${VERSION}" \
    -o dist/DrectAgent.exe ./cmd/drect-agent
fi

if [[ -n "${SIGN_CERT:-}" && -n "${SIGN_KEY:-}" ]]; then
  osslsigncode sign -certs "$SIGN_CERT" -key "$SIGN_KEY" -n "Drect HR Biometric Agent" \
    -t http://timestamp.digicert.com -in dist/DrectAgent.exe -out dist/DrectAgent.signed.exe
  mv dist/DrectAgent.signed.exe dist/DrectAgent.exe
  echo "Signed."
else
  echo "NOTE: not code-signed (set SIGN_CERT and SIGN_KEY); Windows SmartScreen may warn on first run."
fi

strings dist/DrectAgent.exe > dist/.strings.txt
# With OBFUSCATE=full the API address must not be readable; with OBFUSCATE=off it is readable on purpose.
host="${API_BASE#*://}"; host="${host%%/*}"
if [[ "$OBFUSCATE" == full ]] && grep -qiF "$host" dist/.strings.txt; then
  rm -f dist/DrectAgent.exe dist/.strings.txt
  echo "ERROR: the API address is readable in the exe; build removed" >&2; exit 1
fi
# The setup is a native window: no web page may be inside the exe, in any mode.
if grep -qiE '<html|fetch\(|/api/activate' dist/.strings.txt; then
  rm -f dist/DrectAgent.exe dist/.strings.txt
  echo "ERROR: web page code found in the exe; build removed" >&2; exit 1
fi
rm -f dist/.strings.txt
shasum -a 256 dist/DrectAgent.exe
ls -lh dist/DrectAgent.exe
