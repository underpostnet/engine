#!/bin/bash
# Checks that the EEPROM of this Pi holds the boot configuration of its Underpost bundle, after the restart that
# writes it. It changes nothing.
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

command -v vcgencmd > /dev/null || { echo "STOP: vcgencmd is absent: run this on Raspberry Pi OS" >&2; exit 1; }
settings() { tr -d '\r' | sed 's/[[:space:]]*$//' | grep -E '^[A-Z][A-Z0-9_]*=' | sort; }

if ! difference=$(diff <(settings < "$here/eeprom-boot.conf") <(vcgencmd bootloader_config | settings)); then
  echo "STOP: the EEPROM (>) is not eeprom-boot.conf (<):" >&2
  echo "$difference" >&2
  echo "Restart the Pi one time after apply-eeprom-config.sh. When it stays different, apply it again." >&2
  exit 1
fi
echo "bootloader: $(vcgencmd bootloader_version | head -n 1)"
echo "The EEPROM holds eeprom-boot.conf. Run sudo shutdown -h now, then remove the SD card."
