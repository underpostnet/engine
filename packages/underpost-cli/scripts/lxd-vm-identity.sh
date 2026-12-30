#!/bin/bash
# The identity of a VM of a hypervisor: its machine id, its WireGuard key and its tunnel. It runs as root in the VM and
# repeats safely. The private key never leaves the VM.
#
#   identity   makes what is missing, then prints the machine id, the public key and the release as JSON
#   tunnel     takes the wg-quick configuration as its standard input, then prints the last handshake as JSON
set -euo pipefail

[ "$(id -u)" -eq 0 ] || { echo "lxd-vm-identity.sh runs as root." >&2; exit 1; }

readonly KEY=/etc/wireguard/wg0.key
readonly CONFIG=/etc/wireguard/wg0.conf

print_identity() {
  command -v wg-quick >/dev/null 2>&1 || dnf install -y wireguard-tools >&2
  [ -s /etc/machine-id ] || systemd-machine-id-setup >&2
  if [ ! -s "$KEY" ]; then
    (umask 077; mkdir -p "$(dirname "$KEY")"; wg genkey >"$KEY.new")
    mv "$KEY.new" "$KEY"
  fi
  # shellcheck disable=SC1091
  printf '{"hostname":"%s","machineId":"%s","publicKey":"%s","release":"%s"}\n' \
    "$(hostname)" "$(cat /etc/machine-id)" "$(wg pubkey <"$KEY")" "$(. /etc/os-release && echo "$ID $VERSION_ID")"
}

apply_tunnel() {
  (umask 077; cat >"$CONFIG.new")
  if cmp -s "$CONFIG.new" "$CONFIG"; then
    rm -f "$CONFIG.new"
    systemctl enable --now wg-quick@wg0 >&2
  else
    mv "$CONFIG.new" "$CONFIG"
    systemctl enable wg-quick@wg0 >&2
    systemctl restart wg-quick@wg0 >&2
  fi
  # The keepalive starts the handshake.
  local at=0
  for _ in $(seq 1 15); do
    at=$(wg show wg0 latest-handshakes | awk '{print $2; exit}')
    [ "${at:-0}" = 0 ] || break
    sleep 2
  done
  printf '{"handshakeAt":%s}\n' "${at:-0}"
}

case "${1:-}" in
  identity) print_identity ;;
  tunnel) apply_tunnel ;;
  *) echo "ERROR: give identity or tunnel" >&2; exit 1 ;;
esac
