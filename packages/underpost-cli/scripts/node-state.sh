#!/bin/bash
# The persistent state of an NFS-root node, from its own directory on the NFS target. It runs before sshd, WireGuard,
# CRI-O and the kubelet. It mounts the directory that /etc/underpost/state.json names, checks its owner, its layout and
# the identity in it, mounts the runtime image of the node, and binds each persistent path. It makes an SSH host key
# only while the NFS target says that the state is new. It waits for a target that does not answer. Any other failure
# stops the services that need the state, and leaves its code in FAILURE for the NFS target to read.
set -euo pipefail
umask 077

CONFIG=${CONFIG:-/etc/underpost/state.json}
RESULT=/run/underpost
FAILURE=/var/lib/underpost/state.failed
RETRY_SECONDS=${RETRY_SECONDS:-10}

# load <array> <file>: the values of a JSON object. A program start is slow on an NFS root, so each file is read once.
# shellcheck disable=SC2034
load() {
  local -n values=$1
  local key value text
  text=$(python3 -I -S -c '
import json, sys
for key, value in json.load(open(sys.argv[1])).items():
    if not isinstance(value, dict):
        print(key, " ".join(value) if isinstance(value, list) else value)' "$2")
  while read -r key value; do values[$key]=$value; done <<< "$text"
}

report() {
  install -d -m 755 "${FAILURE%/*}"
  printf '%s\n' "$*" > "$FAILURE"
  echo "underpost-state: $*" >&2
}

# refuse <code> <reason>
refuse() {
  local code=$1
  shift
  report "$code: $*"
  exit 1
}

bind() {
  mountpoint -q "$2" || mount --bind "$1" "$2"
}

declare -A config owner
load config "$CONFIG"
node=${config[nodeId]}
state=${config[mountPoint]}
runtime=${config[runtimeMountPoint]}
image=${config[runtimeImage]}
source="${config[server]}:${config[path]}"
machine_id=$(< /etc/machine-id)
rm -f "$RESULT/state.json" "$FAILURE"

install -d -m 700 "$state" "$runtime"
until mountpoint -q "$state"; do
  error=$(mount -t nfs -o "${config[options]}" "$source" "$state" 2>&1) && break
  report "STATE_UNREACHABLE: $source does not mount, and the node waits for it: $error"
  sleep "$RETRY_SECONDS"
done
[ "$(findmnt -n -o SOURCE --mountpoint "$state")" = "$source" ] || refuse STATE_FOREIGN "$state is not $source"

[ -s "$state/owner.json" ] || refuse STATE_MISSING "$source holds no state of a node: run --commission of $node"
load owner "$state/owner.json"
[ "${owner[nodeId]}" = "$node" ] || refuse STATE_FOREIGN "$source is the state of ${owner[nodeId]}, not of $node"
[ "${owner[machineId]}" = "$machine_id" ] && [ "$(< "$state/etc/machine-id")" = "$machine_id" ] ||
  refuse STATE_FOREIGN "the machine id of $source is not the one of this root"
[ "${owner[layout]}" = "${config[layout]}" ] ||
  refuse STATE_LAYOUT "$source has layout ${owner[layout]}, and this release needs ${config[layout]}"

key="$state/etc/ssh/ssh_host_ed25519_key"
if [ "${owner[phase]}" = new ]; then
  [ -s "$key" ] || ssh-keygen -q -t ed25519 -N '' -C "$node" -f "$key"
else
  for file in "$key" "$key.pub" "$state/etc/wireguard/wg0.key" "$state/etc/wireguard/wg0.pub"; do
    [ -s "$file" ] || refuse STATE_IDENTITY_LOST "$source lost ${file#"$state/"}: restore it on the NFS target"
  done
fi
for name in ssh_host_ed25519_key ssh_host_ed25519_key.pub; do
  [ -e "/etc/ssh/$name" ] || install -m 600 /dev/null "/etc/ssh/$name"
  bind "$state/etc/ssh/$name" "/etc/ssh/$name"
done
for path in ${config[identityPaths]}; do
  install -d -m 755 "/$path"
  bind "$state/$path" "/$path"
done

[ -s "$state/$image" ] || refuse STATE_RUNTIME "$source holds no $image: restore it on the NFS target"
mountpoint -q "$runtime" || error=$(mount -t "${config[runtimeFsType]}" -o loop "$state/$image" "$runtime" 2>&1) ||
  refuse STATE_RUNTIME "$image does not mount: check it on the NFS target with xfs_repair -n: $error"
for path in ${config[runtimePaths]}; do
  install -d -m 755 "$runtime/$path" "/$path"
  bind "$runtime/$path" "/$path"
done

rm -f "$FAILURE"
install -d -m 755 "$RESULT"
printf '{"phase":"%s","config":%s}\n' "${owner[phase]}" "$(< "$CONFIG")" > "$RESULT/state.json"
chmod 644 "$RESULT/state.json"
