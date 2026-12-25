#!/usr/bin/env bash
# Run on the signing host. GnuPG asks for the backup passphrase in pinentry.
set -euo pipefail
umask 077
mobile=$(cd "$(dirname "$0")/.." && pwd)
channel=${PILOG_SIGNING_CHANNEL:-server}
case "$channel" in
  server) fingerprint="$mobile/signing-certificate.sha256" ;;
  github) fingerprint="$mobile/signing-certificate-github.sha256" ;;
  *) echo "Unknown signing channel" >&2; exit 1 ;;
esac
key=${PILOG_ANDROID_KEYSTORE:-"$HOME/.android/debug.keystore"}
export PILOG_STORE_PASSWORD=${PILOG_STORE_PASSWORD:-android}
alias_name=${PILOG_KEY_ALIAS:-androiddebugkey}
actual=$(keytool -exportcert -keystore "$key" -storepass:env PILOG_STORE_PASSWORD -alias "$alias_name" | sha256sum | cut -d ' ' -f1)
[[ "$actual" == "$(cat "$fingerprint")" ]] || { echo "Signing certificate mismatch" >&2; exit 1; }
dir="$HOME/.local/share/pilog-write/backups"
mkdir -p "$dir"
dest="$dir/pilog-write-$channel-$(date -u +%Y%m%dT%H%M%SZ).keystore.gpg"
temp=$(mktemp -d "$dir/.backup.XXXXXXXX")
trap 'rm -f "$temp/key.gpg"; rmdir "$temp"' EXIT
gpg --symmetric --cipher-algo AES256 --output "$temp/key.gpg" "$key"
gpg --quiet --decrypt "$temp/key.gpg" | cmp - "$key"
ln "$temp/key.gpg" "$dest"
printf '%s\n' "$dest"
