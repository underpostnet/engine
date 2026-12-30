#!/bin/bash
# Applies the EEPROM boot configuration of one Underpost node, from Raspberry Pi OS Lite on that Pi. It keeps the
# bootloader version: it gives rpi-eeprom-config the image of the version the Pi runs. Another version needs --image
# with --sha256, which approves that one file.
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
config="$here/eeprom-boot.conf"
manifest="$here/manifest.json"
MODEL_FILE=${MODEL_FILE:-/proc/device-tree/model}
FIRMWARE_ROOT=${FIRMWARE_ROOT:-/lib/firmware/raspberrypi/bootloader}
image='' digest='' dry_run=''

stop() {
  echo "STOP: $*" >&2
  exit 1
}

while [ $# -gt 0 ]; do
  case "$1" in
    --image) image=${2:-}; shift 2 ;;
    --sha256) digest=${2:-}; shift 2 ;;
    --dry-run) dry_run=1; shift ;;
    *) stop "unknown option $1: use --image <file> --sha256 <digest>, or --dry-run" ;;
  esac
done

field() {
  python3 -I -c '
import json, sys
value = json.load(open(sys.argv[1]))
for key in sys.argv[2].split("."):
    value = value[key]
print(value)' "$manifest" "$1"
}

sha256_of() { sha256sum "$1" | cut -d' ' -f1; }
version_of() { strings "$1" | sed -n 's/^BUILD_TIMESTAMP=//p' | head -n 1; }
date_of() { date -u -d "@$1" +%Y-%m-%d; }

for tool in python3 strings vcgencmd rpi-eeprom-config; do
  command -v "$tool" > /dev/null || stop "$tool is absent: run this on Raspberry Pi OS"
done
[ "$(id -u)" = 0 ] || stop "run this with sudo"
[ "$(sha256_of "$config")" = "$(field config.sha256)" ] || stop "eeprom-boot.conf is not the file of manifest.json"
model=$(tr -d '\0' < "$MODEL_FILE")
[[ "$model" == "$(field hardware.model)"* ]] || stop "this machine is a $model, not a $(field hardware.model)"

current=$(vcgencmd bootloader_version | awk '$1 == "timestamp" { print $2 }') || current=''
[[ "$current" =~ ^[0-9]+$ ]] || stop "vcgencmd gives no bootloader version"

images=()
while IFS= read -r file; do images+=("$file"); done < <(
  find "$FIRMWARE_ROOT-$(field hardware.chip)" "$FIRMWARE_ROOT" -name 'pieeprom-*.bin' -type f 2> /dev/null | sort -u
)
if [ -n "$image" ]; then
  [ -f "$image" ] || stop "$image is absent"
  [ "$(sha256_of "$image")" = "$digest" ] || stop "$image has SHA-256 $(sha256_of "$image"), not '$digest'"
else
  for file in ${images[@]+"${images[@]}"}; do
    [ "$(version_of "$file")" != "$current" ] || image=$file
  done
  if [ -z "$image" ]; then
    echo "This system holds no image of the bootloader version $(date_of "$current") that the Pi runs. It holds:"
    for file in ${images[@]+"${images[@]}"}; do
      echo "  $(date_of "$(version_of "$file")")  $file  $(sha256_of "$file")"
    done
    stop "to approve a firmware change, run this again with --image <file> --sha256 <digest>"
  fi
fi
target=$(version_of "$image")
[[ "$target" =~ ^[0-9]+$ ]] || stop "$image is no bootloader image"

echo "node:       $(field nodeId) ($model)"
echo "bootloader: $(date_of "$current") -> $(date_of "$target")$([ "$current" != "$target" ] || echo ' (no change)')"
echo "image:      $image"
echo "sha256:     $(sha256_of "$image")"
echo "configuration:"
sed 's/^/  /' "$config"
[ -z "$dry_run" ] || exit 0

[ -s "$here/previous-boot.conf" ] || rpi-eeprom-config > "$here/previous-boot.conf"
rpi-eeprom-config --apply "$config" "$image"
printf '{"config":"%s","image":"%s","imageSha256":"%s","from":%s,"to":%s,"at":"%s"}\n' "$(sha256_of "$config")" \
  "$image" "$(sha256_of "$image")" "$current" "$target" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$here/applied.json"
sync
echo "Disconnect the network cable, run sudo reboot, then run verify-eeprom-config.sh."
