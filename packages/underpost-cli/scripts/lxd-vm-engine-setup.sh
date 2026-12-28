#!/bin/bash
# The engine checkout of a lab VM of `underpost lxd --vm-init`: Node.js 24 at a system path and the dependencies of the
# checkout that the host mirrored. It runs as root in the VM. A VM of a topology plan holds no checkout.
set -euo pipefail

[ "$(id -u)" -eq 0 ] || { echo "lxd-vm-engine-setup.sh runs as root." >&2; exit 1; }

ENGINE_ROOT="${1:?give the path of the mirrored engine}"
[ -n "$(ls -A "$ENGINE_ROOT" 2>/dev/null)" ] || { echo "ERROR: $ENGINE_ROOT holds no engine source" >&2; exit 1; }

dnf install -y policycoreutils policycoreutils-python-utils selinux-policy-targeted audit rsync

# A systemd unit cannot run a Node.js of a home directory under SELinux: only a system path counts.
system_node_path() {
    local candidate
    for candidate in /usr/bin/node /usr/local/bin/node /bin/node; do
        if [ -x "$candidate" ] && "$candidate" --version 2>/dev/null | grep -q '^v24'; then
            printf '%s' "$candidate"
            return 0
        fi
    done
    return 1
}

if ! system_node_path >/dev/null; then
    curl -fsSL https://rpm.nodesource.com/setup_24.x | bash -
    dnf install -y nodejs
fi

cd "$ENGINE_ROOT"
npm install
