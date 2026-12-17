#!/usr/bin/env bash
# Builds dist/DrectAgent.exe (Windows, 64-bit) from macOS or Linux.
#
#   API_BASE=https://api.example.com VERSION=2.0.0 ./build.sh
#
# The API address is compiled in. garble obfuscates the build: names are scrambled, string literals (including the
# API address and the DPAPI entropy) are encrypted, and symbols, file paths and panic details are removed.
# Needs: Go (https://go.dev/dl) and garble (go install mvdan.cc/garble@latest).
# Optional: go-winres (go install github.com/tc-hib/go-winres@latest) for version info in the exe's Properties,
#           osslsigncode + an Authenticode certificate (SIGN_CERT/SIGN_KEY) to code-sign the exe.
set -euo pipefail
cd "$(dirname "$0")"

: "${API_BASE:?set API_BASE, e.g. API_BASE=https://api.example.com}"
VERSION="${VERSION:-2.0.0}"
case "$API_BASE" in
  https://*) ;;
  http://localhost*|http://127.0.0.1*) echo "WARNING: building against a local http API (testing only)" ;;
  *) echo "API_BASE must start with https://" >&2; exit 1 ;;
esac
command -v garble >/dev/null || { echo "garble not found: go install mvdan.cc/garble@latest" >&2; exit 1; }

go test ./...

mkdir -p dist
if command -v go-winres >/dev/null; then
  (cd cmd/drect-agent && go-winres simply --arch amd64 \
    --product-name "Drect HR Biometric Agent" --file-description "Drect HR Biometric Agent" \
    --product-version "$VERSION" --file-version "$VERSION" --original-filename DrectAgent.exe)
fi

# The API address goes in as a Go string literal (garble -literals encrypts those; -ldflags -X values stay readable).
gen=cmd/drect-agent/zz_apibase_gen.go
trap 'rm -f "$gen" cmd/drect-agent/rsrc_windows_*.syso' EXIT
printf 'package main\n\nfunc init() { apiBase = %s }\n' "$(printf '%s' "$API_BASE" | python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))')" > "$gen"

GOOS=windows GOARCH=amd64 CGO_ENABLED=0 garble -literals -tiny -seed=random \
  build -trimpath -ldflags "-s -w -buildid= -X main.version=${VERSION}" \
  -o dist/DrectAgent.exe ./cmd/drect-agent

if [[ -n "${SIGN_CERT:-}" && -n "${SIGN_KEY:-}" ]]; then
  osslsigncode sign -certs "$SIGN_CERT" -key "$SIGN_KEY" -n "Drect HR Biometric Agent" \
    -t http://timestamp.digicert.com -in dist/DrectAgent.exe -out dist/DrectAgent.signed.exe
  mv dist/DrectAgent.signed.exe dist/DrectAgent.exe
  echo "Signed."
else
  echo "NOTE: not code-signed (set SIGN_CERT and SIGN_KEY); Windows SmartScreen may warn on first run."
fi

# The API address must not be readable in the exe.
host="${API_BASE#*://}"; host="${host%%/*}"
strings dist/DrectAgent.exe > dist/.strings.txt
if grep -qiF "$host" dist/.strings.txt; then
  rm -f dist/DrectAgent.exe dist/.strings.txt
  echo "ERROR: the API address is readable in the exe; build removed" >&2; exit 1
fi
rm -f dist/.strings.txt
shasum -a 256 dist/DrectAgent.exe
ls -lh dist/DrectAgent.exe
