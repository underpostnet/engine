#!/bin/bash
# The forced command of the one-time commissioning key of a node, installed on its disk or in its NFS root: `status`
# reads the first-boot evidence, with the persistent state and the boot proof of an NFS root, `space` the free
# space for the first source pair and its packages, `enroll` installs the trust anchor and the source pair of the signed
# plan, runs `auth reconcile`, makes the WireGuard key of this node and removes the commissioning key. The anchor, the
# commits and the repositories come from the plan, never from the request. A command that fails fails the request: empty
# output is never evidence. The answer goes to stdout, and the progress of `enroll` to stderr.
# `space` and `enroll` first remove what an interrupted run left: its processes, its bundles, its Git locks and its partial
# packages. The identity of the node stays: its SSH host key, its WireGuard key and its persistent state.
set -euo pipefail
umask 022

STATE=/etc/underpost/commissioning
PLAN="$STATE/plan.json"
ENGINE=/home/dd/engine
EXECUTOR=/usr/local/libexec/underpost/exec
BUNDLE_DIR=/var/lib/underpost/source-bundles/enroll
POLICY_NAMESPACE=underpost-identity-policy
SELF=/usr/local/libexec/underpost/commission
WIREGUARD_PAIR=/etc/wireguard/wg0
NODE_STATE=/run/underpost/state.json
LOCK=/run/underpost-enroll.lock

refuse() {
  echo "underpost: $*" >&2
  exit 3
}

# A step fails when nobody reads it: a run that lost its connection stops there.
step() { printf 'underpost: %s\n' "$*" >&2; }

# json_field <file> <dotted key>
json_field() {
  python3 -c '
import json, sys
value = json.load(open(sys.argv[1]))
for key in sys.argv[2].split("."):
    value = value[key]
print(value)' "$1" "$2"
}

field() { json_field "$PLAN" "$1"; }

git_at() { git -c safe.directory='*' -C "$@"; }

[ -f "$PLAN" ] || refuse "this node holds no commissioning plan"
[ "$(sha256sum "$PLAN" | cut -d' ' -f1)" = "$(cat "$STATE/plan.digest")" ] || refuse "the plan of this node changed"

status() {
  python3 - "$PLAN" "$(cat "$STATE/plan.digest")" "$EXECUTOR" "$STATE/boot_token" << 'PY'
import glob, hashlib, hmac, json, os, platform, subprocess, sys, time

plan, digest, executor, token_file = json.load(open(sys.argv[1])), sys.argv[2], sys.argv[3], sys.argv[4]


def run(*args, codes=(0,)):
    done = subprocess.run(args, capture_output=True, text=True)
    if done.returncode not in codes or not done.stdout.strip():
        sys.exit(f"underpost: {args[0]} exited {done.returncode} with no answer: {done.stderr.strip()[-300:]}")
    return done.stdout.strip()



def fs_type(path):
    return run("stat", "-f", "-c", "%T", path)


def node_state():
    # The state script of an NFS root writes this file; a disk install has none.
    if not os.path.exists("/run/underpost/state.json"):
        return None
    held = json.load(open("/run/underpost/state.json"))
    state = {"phase": held["phase"], **held["config"]}
    state["source"] = run("findmnt", "-n", "-o", "SOURCE", "--mountpoint", state["mountPoint"])
    state["mounts"] = {path: fs_type("/" + path) for path in state["identityPaths"] + state["runtimePaths"]}
    key = "etc/ssh/ssh_host_ed25519_key"
    state["hostKeyInState"] = os.path.samefile("/" + key, os.path.join(state["mountPoint"], key))
    return state


def model():
    # The DMI table of UEFI, or the device tree of a board with none.
    for path in ("/sys/class/dmi/id/product_name", "/proc/device-tree/model"):
        if os.path.exists(path):
            return open(path).read().strip("\0\n ")
    return ""


meminfo = dict(line.split(":", 1) for line in open("/proc/meminfo").read().splitlines() if ":" in line)
release = dict(line.split("=", 1) for line in open("/etc/os-release").read().splitlines() if "=" in line)
sshd = dict(line.split(" ", 1) for line in run("sshd", "-T", "-C", "user=root,host=localhost,addr=127.0.0.1").splitlines()
            if " " in line)
addresses = [entry["local"] + "/" + str(entry["prefixlen"])
             for link in json.loads(run("ip", "-j", "addr") or "[]") for entry in link.get("addr_info", [])
             if entry.get("family") == "inet" and not entry["local"].startswith("127.")]
host_keys = sorted(" ".join(open(path).read().split()[:2]) for path in glob.glob("/etc/ssh/ssh_host_*_key.pub"))
# Only the NFS root of the plan holds its token: the proof binds the plan and the host keys of this node to it.
proof = ""
if os.path.exists(token_file):
    message = "\n".join(["underpost-commissioning-proof", digest, ""] + host_keys)
    proof = hmac.new(bytes.fromhex(open(token_file).read().strip()), message.encode(), hashlib.sha256).hexdigest()
print(json.dumps({
    "nodeId": plan["nodeId"],
    "planId": plan["planId"],
    "planDigest": digest,
    "hostname": platform.node(),
    "os": {"id": release.get("ID", "").strip('"'), "versionId": release.get("VERSION_ID", "").strip('"')},
    "kernel": platform.release(),
    "bootId": open("/proc/sys/kernel/random/boot_id").read().strip(),
    "selinux": run("getenforce"),
    "firewalld": run("systemctl", "is-active", "firewalld", codes=(0, 3)),
    "sshd": {key: sshd.get(key, "") for key in ("port", "permitrootlogin", "passwordauthentication",
                                                  "kbdinteractiveauthentication", "allowtcpforwarding")},
    "hostKeys": host_keys,
    "bootProof": proof,
    "machineId": open("/etc/machine-id").read().strip(),
    "runtime": {
        "architecture": platform.machine(),
        "model": model(),
        "cpus": os.cpu_count(),
        "memoryBytes": int(meminfo["MemTotal"].split()[0]) * 1024,
        "swapBytes": int(meminfo["SwapTotal"].split()[0]) * 1024,
        "cgroup": fs_type("/sys/fs/cgroup"),
        "rootFsType": fs_type("/"),
    },
    "state": node_state(),
    "addresses": sorted(addresses),
    "node": run("node", "--version"),
    "enrolled": os.path.exists("/etc/underpost/auth/trust_anchor") and os.access(executor, os.X_OK),
    "time": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
}, sort_keys=True))
PY
}

# group_of <pid>: the process group of a process; empty when it ended.
group_of() { { sed 's/.*) //' "/proc/$1/stat" 2> /dev/null || true; } | cut -d' ' -f3; }

# holders_of <file>: the processes that hold a file open. A process that ends during the scan is no error.
holders_of() { { find /proc/[0-9]*/fd -lname "$1" -printf '%h\n' 2> /dev/null || true; } | cut -d/ -f3 | sort -u; }

# exclusive: takes the lock of the enrollment. The authority runs one enrollment of a node at a time, so a process that
# holds the lock lost its connection: it ends with its group. The kernel frees the lock of a process that ended.
exclusive() {
  local signal pid group
  exec 9<> "$LOCK"
  for signal in TERM KILL; do
    ! flock -n 9 || return 0
    step "ends an enrollment that lost its connection"
    for pid in $(holders_of "$LOCK"); do
      group=$(group_of "$pid")
      [ -z "$group" ] || [ "$group" = "$(group_of $$)" ] || kill "-$signal" -- "-$group" 2> /dev/null || true
    done
    ! flock -w 20 9 || return 0
  done
  refuse "an enrollment that lost its connection does not end: restart this node, then run --enroll again"
}

# free_of <column> <directory>: one column of df: the free bytes (avail) or the free inodes (iavail).
free_of() { df --output="$1" -B1 "$2" | tail -n 1 | tr -d ' '; }

space() {
  install -d -m 755 -o root -g root /var/lib/underpost /home/dd "$ENGINE"
  install -d -m 700 -o root -g root /var/lib/underpost/source-bundles "$BUNDLE_DIR"
  rm -rf "${BUNDLE_DIR:?}"/* "$ENGINE/.git/underpost-core-install"
  printf '{"free":%s,"engine":{"free":%s,"inodes":%s}}\n' \
    "$(free_of avail "$BUNDLE_DIR")" "$(free_of avail "$ENGINE")" "$(free_of iavail "$ENGINE")"
}

# The archive on stdin: enroll.json and the two bundles, regular files only, within their size limits, each bundle
# checked by size and SHA-256. The program comes on descriptor 3.
receive() {
  python3 /dev/fd/3 "$BUNDLE_DIR" 3<< 'PY'
import hashlib, json, os, sys, tarfile

directory = sys.argv[1]
limits = {"enroll.json": 64 << 10, "engine.bundle": 4 << 30, "enginePrivate.bundle": 4 << 30}
total_limit = 6 << 30
seen, total = set(), 0
with tarfile.open(fileobj=sys.stdin.buffer, mode="r|") as archive:
    for member in archive:
        if member.name not in limits or member.name in seen or not member.isreg():
            sys.exit(f"underpost: the archive holds {member.name!r}, which enroll does not take")
        total += member.size
        if member.size > limits[member.name] or total > total_limit:
            sys.exit(f"underpost: {member.name} exceeds the size limit of the enrollment")
        seen.add(member.name)
        source = archive.extractfile(member)
        with open(os.path.join(directory, member.name), "wb", opener=lambda path, flags: os.open(path, flags, 0o600)) as target:
            while chunk := source.read(1 << 20):
                target.write(chunk)
if seen != set(limits):
    sys.exit(f"underpost: the archive lacks {', '.join(sorted(set(limits) - seen))}")
request = json.load(open(os.path.join(directory, "enroll.json")))
for name in ("engine", "enginePrivate"):
    path = os.path.join(directory, f"{name}.bundle")
    hash = hashlib.sha256()
    with open(path, "rb") as source:
        while chunk := source.read(1 << 20):
            hash.update(chunk)
    digest = hash.hexdigest()
    expected = request["bundles"][name]
    if os.path.getsize(path) != expected["size"] or digest != expected["sha256"]:
        sys.exit(f"underpost: {name}.bundle is not the bundle of the request")
PY
}

clean_checkout() {
  local dir=$1 key remote url
  for key in $(git_at "$dir" config --name-only --get-regexp '^http\..*\.extraheader$' || true); do
    git_at "$dir" config --unset-all "$key"
  done
  for remote in $(git_at "$dir" remote); do
    url=$(git_at "$dir" remote get-url "$remote")
    [[ "$url" =~ ^https?://[^/@]+@ ]] || continue
    git_at "$dir" remote set-url "$remote" "$(printf '%s' "$url" | sed -E 's#^(https?://)[^/@]+@#\1#')"
  done
}

# checkout <dir> <bundle> <repository> <branch> <commit>: the pinned commit of a bundle, detached, origin on GitHub. The
# bundle holds the commit with no history, so the commit is a shallow boundary.
checkout() {
  local dir=$1 bundle=$2 repository=$3 branch=$4 commit=$5
  git init --quiet "$dir"
  # A Git command that was killed leaves its lock files, and only this request uses the checkout.
  find "$dir/.git" -name '*.lock' -type f -delete
  printf '%s\n' "$commit" > "$dir/.git/shallow"
  git_at "$dir" bundle verify -q "$bundle" > /dev/null 2>&1 || refuse "$bundle does not apply to $dir"
  git_at "$dir" fetch --quiet --no-tags --force "$bundle" "+refs/heads/$branch:refs/remotes/origin/$branch"
  git_at "$dir" cat-file -e "$commit^{commit}" 2> /dev/null || refuse "$bundle holds no commit $commit"
  [ "$(git_at "$dir" rev-parse "refs/remotes/origin/$branch")" = "$commit" ] || refuse "$branch of $bundle is not at $commit"
  clean_checkout "$dir"
  if git_at "$dir" remote get-url origin > /dev/null 2>&1; then
    git_at "$dir" remote set-url origin "https://github.com/$repository.git"
  else
    git_at "$dir" remote add origin "https://github.com/$repository.git"
  fi
  git_at "$dir" checkout --quiet --force --detach "$commit"
}

# The WireGuard key pair of this node, made once, at the paths of the CLI: it prints the public key. The private key
# stays here. A new node has no session for the CLI to make it, so the signed plan authorizes it. The persistent state of
# an enrolled NFS-root node holds a key: a lost one is restored, never made again.
wireguard_key() {
  if [ ! -s "$WIREGUARD_PAIR.key" ] || [ ! -s "$WIREGUARD_PAIR.pub" ]; then
    [ ! -f "$NODE_STATE" ] || [ "$(json_field "$NODE_STATE" phase)" = new ] ||
      refuse "the persistent state of this node lost its WireGuard key: restore it on the NFS target"
    install -d -m 700 "${WIREGUARD_PAIR%/*}"
    (umask 077 && wg genkey > "$WIREGUARD_PAIR.key" && wg pubkey < "$WIREGUARD_PAIR.key" > "$WIREGUARD_PAIR.pub")
    chmod 644 "$WIREGUARD_PAIR.pub"
  fi
  cat "$WIREGUARD_PAIR.pub"
}

enroll() {
  local anchor key branch public_key
  [ "$(hostname)" = "$(field nodeId)" ] || refuse "this host is $(hostname), not $(field nodeId)"
  receive
  step "installs the source pair of the plan"
  key=$(field spec.auth.authority.publicKey | cut -d' ' -f1,2)
  anchor="authority namespaces=\"$POLICY_NAMESPACE\" $key"
  install -d -m 755 -o root -g root /etc/underpost /etc/underpost/auth
  if [ -f /etc/underpost/auth/trust_anchor ]; then
    grep -qxF "$anchor" /etc/underpost/auth/trust_anchor || refuse "another authority is trusted here"
  else
    printf '%s\n' "$anchor" > /etc/underpost/auth/trust_anchor.next
    chmod 644 /etc/underpost/auth/trust_anchor.next
    mv -f /etc/underpost/auth/trust_anchor.next /etc/underpost/auth/trust_anchor
  fi
  branch=$(field spec.sources.engine.branch)
  [ "$(field spec.sources.enginePrivate.branch)" = "$branch" ] || refuse "the pair of the plan has two branches"
  install -d -m 755 -o root -g root /home/dd "$ENGINE"
  checkout "$ENGINE" "$BUNDLE_DIR/engine.bundle" "$(field spec.sources.engine.repository)" "$branch" \
    "$(field spec.sources.engine.commit)"
  checkout "$ENGINE/engine-private" "$BUNDLE_DIR/enginePrivate.bundle" \
    "$(field spec.sources.enginePrivate.repository)" "$branch" "$(field spec.sources.enginePrivate.commit)"
  rm -f "$BUNDLE_DIR"/*
  # The volume directory holds the data of pods: its owners stay.
  find "$ENGINE" -path "$ENGINE/volume" -prune -o -exec chown -h root:root {} +
  find "$ENGINE" -path "$ENGINE/volume" -prune -o ! -type l -perm /022 -exec chmod go-w {} +
  cd "$ENGINE"
  [ -f package-lock.json ] || refuse "the engine pair has no package-lock.json"
  step "installs the npm packages, with one line for each package"
  npm_config_loglevel=http bash packages/underpost-cli/scripts/core-install.sh "$ENGINE"
  step "applies the identity policy"
  node bin auth reconcile >&2 || refuse "auth reconcile did not converge this node"
  public_key=$(wireguard_key)
  [[ "$public_key" =~ ^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw480]=$ ]] || refuse "this node made no WireGuard key"
  [ -x "$EXECUTOR" ] || refuse "reconcile installed no executor at $EXECUTOR"
  sshd -t
  [ "$(sshd -T -C user=root,host=localhost,addr=127.0.0.1 | awk '$1 == "permitrootlogin" { print $2 }')" = \
    forced-commands-only ] || refuse "root logs in with more than forced commands"
  grep -q '^restrict,command="'"$EXECUTOR"'"' /root/.ssh/authorized_keys || refuse "root holds no executor key"
  # The next run needs the key, so it goes only while the authority still listens.
  step "removes the commissioning key"
  grep -v ' underpost:commissioning$' /root/.ssh/authorized_keys > /root/.ssh/authorized_keys.next || true
  chmod 600 /root/.ssh/authorized_keys.next
  mv -f /root/.ssh/authorized_keys.next /root/.ssh/authorized_keys
  rm -f "$STATE/boot_token"
  ! command -v selinuxenabled > /dev/null || ! selinuxenabled ||
    restorecon -R /root/.ssh /etc/underpost /usr/local/libexec/underpost
  printf '{"enrolled":true,"nodeId":"%s","engine":"%s","enginePrivate":"%s","wireguard":{"publicKey":"%s"}}\n' \
    "$(field nodeId)" "$(git_at "$ENGINE" rev-parse HEAD)" "$(git_at "$ENGINE/engine-private" rev-parse HEAD)" \
    "$public_key"
  rm -f "$SELF"
}

read -r -a request <<< "${SSH_ORIGINAL_COMMAND:-}"
case "${request[0]:-}" in
  status) status ;;
  space | enroll)
    exclusive
    "${request[0]}"
    ;;
  *) refuse "unknown request '${request[0]:-}'" ;;
esac
