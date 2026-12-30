#!/bin/bash
# The forced command of the one-time commissioning key of a node, installed on its disk or in its NFS root: `status`
# reads the first-boot evidence, with the local state volume and the boot proof of an NFS root, `space` the free
# bytes for the first source pair, `enroll` installs the trust anchor and the source pair of the signed plan, runs
# `auth reconcile`, makes the WireGuard key of this node and removes the commissioning key. The anchor, the commits
# and the repositories come from the plan, never from the request. A command that fails fails the request: empty
# output is never evidence.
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

refuse() {
  echo "underpost: $*" >&2
  exit 3
}

field() {
  python3 -c '
import json, sys
value = json.load(open(sys.argv[1]))
for key in sys.argv[2].split("."):
    value = value[key]
print(value)' "$PLAN" "$1"
}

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


def local_state():
    # An NFS root binds its persistent paths from its local state volume; a disk install has none.
    if os.path.exists("/run/underpost/state.failed"):
        return {"failed": open("/run/underpost/state.failed").read().strip()}
    if not os.path.exists("/run/underpost/state.json"):
        return None
    state = json.load(open("/run/underpost/state.json"))
    state["mounts"] = {path: fs_type("/" + path) for path in state["paths"]}
    state["hostKeyOnVolume"] = os.path.exists(os.path.join(state["mountPoint"], "ssh", "ssh_host_ed25519_key"))
    return state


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
        "cpus": os.cpu_count(),
        "memoryBytes": int(meminfo["MemTotal"].split()[0]) * 1024,
        "swapBytes": int(meminfo["SwapTotal"].split()[0]) * 1024,
        "cgroup": fs_type("/sys/fs/cgroup"),
        "rootFsType": fs_type("/"),
    },
    "state": local_state(),
    "addresses": sorted(addresses),
    "node": run("node", "--version"),
    "enrolled": os.path.exists("/etc/underpost/auth/trust_anchor") and os.access(executor, os.X_OK),
    "time": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
}, sort_keys=True))
PY
}

space() {
  install -d -m 755 -o root -g root /var/lib/underpost
  install -d -m 700 -o root -g root /var/lib/underpost/source-bundles "$BUNDLE_DIR"
  rm -f "$BUNDLE_DIR"/*
  printf '{"free":%s}\n' "$(df --output=avail -B1 "$BUNDLE_DIR" | tail -n 1 | tr -d ' ')"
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
  [ -d "$dir/.git" ] || git init --quiet "$dir"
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
# stays here. A new node has no session for the CLI to make it, so the signed plan authorizes it.
wireguard_key() {
  if [ ! -s "$WIREGUARD_PAIR.key" ] || [ ! -s "$WIREGUARD_PAIR.pub" ]; then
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
  chown -hR root:root "$ENGINE"
  chmod -R go-w "$ENGINE"
  cd "$ENGINE"
  [ -f package-lock.json ] || refuse "the engine pair has no package-lock.json"
  npm ci --no-audit --no-fund --no-update-notifier > /dev/null
  node bin auth reconcile > /dev/null || refuse "auth reconcile did not converge this node"
  public_key=$(wireguard_key)
  [[ "$public_key" =~ ^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw480]=$ ]] || refuse "this node made no WireGuard key"
  [ -x "$EXECUTOR" ] || refuse "reconcile installed no executor at $EXECUTOR"
  sshd -t
  [ "$(sshd -T -C user=root,host=localhost,addr=127.0.0.1 | awk '$1 == "permitrootlogin" { print $2 }')" = \
    forced-commands-only ] || refuse "root logs in with more than forced commands"
  grep -q '^restrict,command="'"$EXECUTOR"'"' /root/.ssh/authorized_keys || refuse "root holds no executor key"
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
  space) space ;;
  enroll) enroll ;;
  *) refuse "unknown request '${request[0]:-}'" ;;
esac
