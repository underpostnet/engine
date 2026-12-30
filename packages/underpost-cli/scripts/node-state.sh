#!/bin/bash
# The local state volume of an NFS-root node. It runs before sshd, WireGuard, CRI-O and the kubelet: it mounts the
# volume that /etc/underpost/state.json names, checks its label, file system, size, owner node and machine id, makes
# the SSH host key on it once, and binds the persistent paths of the node from it. It formats no disk: an absent,
# foreign or unsuitable volume fails the unit, and the services that need it do not start.
set -euo pipefail
umask 077

CONFIG=/etc/underpost/state.json
RESULT=/run/underpost

value() {
  python3 -c '
import json, sys
value = json.load(open(sys.argv[1]))[sys.argv[2]]
print(" ".join(value) if isinstance(value, list) else value)' "$CONFIG" "$1"
}

refuse() {
  install -d -m 755 "$RESULT"
  printf '%s\n' "$*" > "$RESULT/state.failed"
  echo "underpost-state: $*" >&2
  exit 1
}

bind() {
  local source=$1 target=$2
  mountpoint -q "$target" || mount --bind "$source" "$target"
}

device=$(value device)
label=$(value label)
fstype=$(value fsType)
mount_point=$(value mountPoint)
min_bytes=$(value minBytes)
node=$(value nodeId)
rm -f "$RESULT/state.failed" "$RESULT/state.json"

for _ in $(seq 60); do
  [ -b "$device" ] && break
  sleep 1
done
[ -b "$device" ] || refuse "no state volume $device: attach it, or name another one in the node document"
[ "$(blkid -s LABEL -o value "$device" || true)" = "$label" ] ||
  refuse "$device has no label $label: format it with mkfs.xfs -L $label on purpose, then boot again"
[ "$(blkid -s TYPE -o value "$device" || true)" = "$fstype" ] || refuse "$device is no $fstype file system"
size=$(blockdev --getsize64 "$device")
[ "$size" -ge "$min_bytes" ] || refuse "$device holds $size bytes: a state volume holds $min_bytes or more"

install -d -m 700 "$mount_point"
mountpoint -q "$mount_point" || mount -t "$fstype" -o nodev,nosuid "$device" "$mount_point"
[ "$(findmnt -n -o SOURCE --target "$mount_point")" = "$(readlink -f "$device")" ] ||
  refuse "$mount_point is not $device"

# The owner marker and the machine id: a volume of another node or of another root never binds here.
if [ -s "$mount_point/underpost-node" ]; then
  [ "$(cat "$mount_point/underpost-node")" = "$node" ] ||
    refuse "$device is the state volume of $(cat "$mount_point/underpost-node")"
else
  printf '%s\n' "$node" > "$mount_point/underpost-node"
fi
if [ -s "$mount_point/machine-id" ]; then
  [ "$(cat "$mount_point/machine-id")" = "$(cat /etc/machine-id)" ] ||
    refuse "the machine id of $device is not the machine id of this root"
else
  cp /etc/machine-id "$mount_point/machine-id"
fi

install -d -m 700 "$mount_point/ssh"
[ -s "$mount_point/ssh/ssh_host_ed25519_key" ] ||
  ssh-keygen -q -t ed25519 -N '' -C "$node" -f "$mount_point/ssh/ssh_host_ed25519_key"
for name in ssh_host_ed25519_key ssh_host_ed25519_key.pub; do
  [ -e "/etc/ssh/$name" ] || install -m 600 /dev/null "/etc/ssh/$name"
  bind "$mount_point/ssh/$name" "/etc/ssh/$name"
done

for path in $(value paths); do
  install -d -m 755 "$mount_point/paths/$path" "/$path"
  bind "$mount_point/paths/$path" "/$path"
done
[ ! -d "$mount_point/paths/etc/wireguard" ] || chmod 700 "$mount_point/paths/etc/wireguard"

install -d -m 755 "$RESULT"
python3 - "$CONFIG" "$(readlink -f "$device")" "$size" > "$RESULT/state.json" << 'PY'
import json, sys
config, source, size = json.load(open(sys.argv[1])), sys.argv[2], int(sys.argv[3])
print(json.dumps({"nodeId": config["nodeId"], "device": config["device"], "source": source, "label": config["label"],
                  "fsType": config["fsType"], "sizeBytes": size, "mountPoint": config["mountPoint"],
                  "paths": config["paths"]}, sort_keys=True))
PY
