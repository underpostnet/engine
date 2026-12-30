#!/bin/bash
set -euo pipefail

# ---------------------------------------------------------------------------
# Underpost Kubeadm Node Setup (bare-metal physical node)
#
# Mirrors packages/underpost-cli/scripts/k3s-node-setup.sh but for kubeadm on real hardware. It runs on an
# enrolled node: its engine checkout and engine-private came from the authority at enrollment. It installs the
# system Node.js of the Rocky AppStream module and drives the cluster bring-up through `node bin cluster`
# (packages/underpost-cli/src/cli/cluster.js).
#
# Modes:
#   --control                 Initialize the first kubeadm control plane (default).
#   --prepare                 Prepare the host of a new member: the pinned packages and the host configuration. It
#                             takes minutes and needs no token, so the token is made after it.
#   --worker                  Join an existing cluster as a worker, on a prepared host.
#   --control-plane-join      Join an existing cluster as another control-plane node, on a prepared host.
#
# A preparation and a join read --join-file=<file>: a root-only file of KEY=VALUE lines the executor writes from one
# typed `cluster-join` request. Keys: KUBERNETES_VERSION and CRIO_VERSION (the package pins), and for a join ENDPOINT
# (the cluster-info endpoint, <host>:<port>), TOKEN, CA_HASH, NODE_NAME, for a worker TAINT (<key>:NoSchedule, from
# its join until its commissioning is ready), and for a control-plane join CERTIFICATE_KEY and ADVERTISE_ADDRESS. No
# command line carries a token. A join never edits /etc/hosts: an endpoint that resolves to a loopback address or does
# not answer stops it.
#
# Options:
#   --engine-root=<path>      The enrolled engine checkout (default /home/dd/engine).
#   --no-contour              Control mode: skip the Contour ingress install.
# ---------------------------------------------------------------------------

ROLE="control"
JOIN_FILE=""
INSTALL_CONTOUR="1"
ENGINE_ROOT="/home/dd/engine"
CRI_SOCKET="unix:///var/run/crio/crio.sock"

for arg in "$@"; do
    case $arg in
        --control)                          ROLE="control" ;;
        --prepare)                          ROLE="prepare" ;;
        --worker)                           ROLE="worker" ;;
        --control-plane-join)               ROLE="control-plane-join" ;;
        --join-file=*)                      JOIN_FILE="${arg#*=}" ;;
        --engine-root=*)                    ENGINE_ROOT="${arg#*=}" ;;
        --no-contour)                       INSTALL_CONTOUR="0" ;;
        *) echo "ERROR: unknown option ${arg%%=*}" >&2; exit 2 ;;
    esac
done

log() { echo "$(date): [kubeadm-setup] $*"; }

# join_value <key> <pattern>: one value of the join file that matches its pattern; exit 1 when it does not.
join_value() {
    local value
    value=$(sed -n "s/^$1=//p" "$JOIN_FILE" | head -n 1)
    [[ "$value" =~ ^$2$ ]] || { echo "ERROR: $1 of the join file is missing or malformed" >&2; return 1; }
    printf '%s' "$value"
}

# join_file_problems: why the join file is absent or not root-only.
join_file_problems() {
    [ -f "${JOIN_FILE:-/nonexistent}" ] || { echo "ERROR: a join needs --join-file=<file>" >&2; return 1; }
    [ "$(stat -c '%u %a' "$JOIN_FILE")" = "0 600" ] || { echo "ERROR: the join file is not root-only" >&2; return 1; }
}

# endpoint_problems <host:port>: why this node cannot reach the API server at the cluster endpoint.
endpoint_problems() {
    local host=${1%:*} port=${1##*:} addresses
    addresses=$(getent ahostsv4 "$host" | awk '{ print $1 }' | sort -u)
    [ -n "$addresses" ] || { echo "ERROR: the cluster endpoint $host does not resolve on this node" >&2; return 1; }
    if grep -q '^127\.' <<< "$addresses"; then
        echo "ERROR: the cluster endpoint $host resolves to a loopback address on this node" >&2
        return 1
    fi
    timeout 5 bash -c "exec 3<>/dev/tcp/$host/$port" 2>/dev/null ||
        { echo "ERROR: TCP $host:$port does not answer on the management network" >&2; return 1; }
}

# k3s_problems: a kubeadm membership never runs on a K3s node.
k3s_problems() {
    if [ -e /etc/rancher/k3s ] || command -v k3s >/dev/null 2>&1; then
        echo "ERROR: this node is a K3s node: a kubeadm membership refuses it" >&2
        return 1
    fi
}

# package_problems <kubernetes-version> <crio-version>: why the installed packages are not the pins.
package_problems() {
    local name version expected
    for name in kubeadm kubelet cri-o; do
        expected=$1
        [ "$name" != cri-o ] || expected=$2
        version=$(rpm -q --qf '%{VERSION}' "$name" 2>/dev/null || true)
        [ "$version" = "$expected" ] || { echo "ERROR: $name is ${version:-absent}, not the pin $expected" >&2; return 1; }
    done
}

# resume_membership <endpoint> <node-name>: whether the kubelet state is of this node in this cluster, in the persistent
# state of an NFS root. A new release of the root keeps that state and needs no second join.
resume_membership() {
    [ -f /run/underpost/state.json ] || return 1
    sudo grep -qE "^[[:space:]]*server: https://${1//./\\.}/?\$" /etc/kubernetes/kubelet.conf || return 1
    sudo openssl x509 -noout -subject -in /var/lib/kubelet/pki/kubelet-client-current.pem |
        grep -qE "CN ?= ?system:node:${2//./\\.}\$" || return 1
    sudo systemctl enable --now kubelet
}

# cluster_join: one kubeadm join from the join file. A failed join is fatal: the node keeps the state of the failed
# attempt for inspection, and only an explicit reset removes it.
cluster_join() {
    local endpoint token ca_hash node_name api_version config control_plane='' taints=''
    join_file_problems
    endpoint=$(join_value ENDPOINT '[A-Za-z0-9.-]{1,253}:[0-9]{1,5}')
    token=$(join_value TOKEN '[a-z0-9]{6}\.[a-z0-9]{16}')
    ca_hash=$(join_value CA_HASH 'sha256:[0-9a-f]{64}')
    node_name=$(join_value NODE_NAME '[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?')
    if [ "$ROLE" = "control-plane-join" ]; then
        control_plane=$(printf '  certificateKey: "%s"\n  localAPIEndpoint:\n    advertiseAddress: "%s"\n' \
            "$(join_value CERTIFICATE_KEY '[0-9a-f]{64}')" \
            "$(join_value ADVERTISE_ADDRESS '[0-9]{1,3}(\.[0-9]{1,3}){3}')")
    else
        taints=$(join_value TAINT '[a-z0-9./-]{1,253}:NoSchedule')
        taints=$(printf '  taints:\n    - key: "%s"\n      effect: "%s"\n' "${taints%:*}" "${taints##*:}")
    fi
    if [ -f /etc/kubernetes/kubelet.conf ]; then
        if resume_membership "$endpoint" "$node_name"; then
            log "The node keeps its membership of the cluster at $endpoint as $node_name."
            return 0
        fi
        echo "ERROR: this node holds the state of an earlier join: run node bin baremetal --unenroll with its plan first" >&2
        return 1
    fi
    command -v kubeadm >/dev/null 2>&1 || { echo "ERROR: kubeadm is not installed" >&2; return 1; }
    endpoint_problems "$endpoint"

    api_version=$(kubeadm config print join-defaults | awk '$1 == "apiVersion:" { print $2; exit }')
    [ -n "$api_version" ] || { echo "ERROR: kubeadm prints no JoinConfiguration version" >&2; return 1; }
    config=$(mktemp /run/underpost-join.XXXXXX)
    chmod 600 "$config"
    printf 'apiVersion: %s\nkind: JoinConfiguration\ndiscovery:\n  bootstrapToken:\n    apiServerEndpoint: "%s"\n    token: "%s"\n    caCertHashes: ["%s"]\nnodeRegistration:\n  name: "%s"\n  criSocket: "%s"\n' \
        "$api_version" "$endpoint" "$token" "$ca_hash" "$node_name" "$CRI_SOCKET" > "$config"
    [ -z "$taints" ] || printf '%s\n' "$taints" >> "$config"
    [ -z "$control_plane" ] || printf 'controlPlane:\n%s\n' "$control_plane" >> "$config"
    log "Joining the cluster at $endpoint as $node_name ($ROLE)..."
    if ! sudo kubeadm join --config "$config"; then
        rm -f "$config"
        log "FATAL: kubeadm join failed: the node keeps the state of the attempt; inspect it, then run baremetal --unenroll with its plan"
        return 1
    fi
    rm -f "$config"
    log "The node joined the cluster."
}

k3s_problems

# A member installs the package versions of the cluster it joins: the pins of its join file.
PINS=()
if [ "$ROLE" != "control" ]; then
    join_file_problems
    KUBERNETES_VERSION=$(join_value KUBERNETES_VERSION '1\.[0-9]{1,2}\.[0-9]{1,3}')
    CRIO_VERSION=$(join_value CRIO_VERSION '1\.[0-9]{1,2}\.[0-9]{1,3}')
    PINS=("--kubernetes-version=$KUBERNETES_VERSION" "--crio-version=$CRIO_VERSION")
fi

# A join runs on a prepared host only: nothing slow comes between the token and its use.
if [ "$ROLE" = "worker" ] || [ "$ROLE" = "control-plane-join" ]; then
    package_problems "$KUBERNETES_VERSION" "$CRIO_VERSION"
    cluster_join
    log "kubeadm ${ROLE} setup complete."
    exit 0
fi

# ---------------------------------------------------------------------------
# 0. Base prerequisites.
# ---------------------------------------------------------------------------
# RHEL/Rocky only. An underpost node is an SELinux-Enforcing RHEL host: the storage labeling, the
# systemd units and the CRI bring-up below are all written against that policy.
if ! command -v dnf >/dev/null 2>&1; then
    echo "ERROR: underpost nodes are RHEL/Rocky only; dnf was not found" >&2
    exit 1
fi

log "Installing base prerequisites..."
sudo dnf install -y tar xz gzip bzip2 git curl rsync ca-certificates which findutils policycoreutils policycoreutils-python-utils selinux-policy-targeted audit 2>/dev/null \
|| dnf install -y tar xz gzip bzip2 git curl rsync ca-certificates which findutils policycoreutils policycoreutils-python-utils selinux-policy-targeted audit

# ---------------------------------------------------------------------------
# 1. System-wide Node.js. Home-directory runtimes cannot be used by hardened
#    systemd services under SELinux.
# ---------------------------------------------------------------------------
# `command -v node` is not the question this step asks: an nvm runtime under $HOME answers it and
# is exactly what a unit cannot execute. Only a Node 24 at a system path counts.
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

if node_path="$(system_node_path)"; then
    log "System-wide Node.js $("$node_path" --version) already installed at $node_path"
else
    log "Installing system-wide Node.js 24 from the signed AppStream module..."
    sudo dnf -y module reset nodejs
    sudo dnf -y module enable nodejs:24
    sudo dnf -y install nodejs npm
    system_node_path >/dev/null || { echo "ERROR: no Node.js 24 at a system path after the install" >&2; exit 1; }
fi

echo "
██╗░░░██╗███╗░░██╗██████╗░███████╗██████╗░██████╗░░█████╗░░██████╗████████╗
██║░░░██║████╗░██║██╔══██╗██╔════╝██╔══██╗██╔══██╗██╔══██╗██╔════╝╚══██╔══╝
██║░░░██║██╔██╗██║██║░░██║█████╗░░██████╔╝██████╔╝██║░░██║╚█████╗░░░░██║░░░
██║░░░██║██║╚████║██║░░██║██╔══╝░░██╔══██╗██╔═══╝░██║░░██║░╚═══██╗░░░██║░░░
╚██████╔╝██║░╚███║██████╔╝███████╗██║░░██║██║░░░░░╚█████╔╝██████╔╝░░░██║░░░
░╚═════╝░╚═╝░░╚══╝╚═════╝░╚══════╝╚═╝░░╚═╝╚═╝░░░░░░╚════╝░╚═════╝░░░░╚═╝░░░

Bringing up underpost kubeadm node (role=$ROLE) from $ENGINE_ROOT
"

# ---------------------------------------------------------------------------
# 2. The enrolled engine checkout: the authority sent it at enrollment, with engine-private. This script
#    clones nothing.
# ---------------------------------------------------------------------------
for checkout in "$ENGINE_ROOT" "$ENGINE_ROOT/engine-private"; do
    git -c safe.directory='*' -C "$checkout" rev-parse --verify -q HEAD >/dev/null 2>&1 || {
        echo "ERROR: $checkout is no enrolled checkout: enroll the node first (node bin baremetal --enroll)" >&2
        exit 1
    }
done

cd "$ENGINE_ROOT"

# Cluster Secret administration is not part of node bring-up: it is a control-plane capability, projected by
# `cron --setup-start --apply` on the control node.
bash "$ENGINE_ROOT/packages/underpost-cli/scripts/core-install.sh" "$ENGINE_ROOT"

# ---------------------------------------------------------------------------
# 3. Host prerequisites (Docker, CRI-O, kubelet/kubeadm/kubectl, ...) via cluster.js
# ---------------------------------------------------------------------------
log "Installing Kubernetes host prerequisites (underpost cluster --init-host --kubeadm ${PINS[*]})..."
node bin cluster --dev --init-host --kubeadm "${PINS[@]}"
[ "$ROLE" = "control" ] || package_problems "$KUBERNETES_VERSION" "$CRIO_VERSION"

# ---------------------------------------------------------------------------
# 4. Role-specific bring-up, fully delegated to packages/underpost-cli/src/cli/cluster.js
# ---------------------------------------------------------------------------
if [ "$ROLE" = "control" ]; then
    if [ "$INSTALL_CONTOUR" = "1" ]; then
        log "Initializing kubeadm control-plane + Contour (underpost cluster --kubeadm --contour)..."
        node bin cluster --dev --kubeadm --contour
    else
        log "Initializing kubeadm control-plane (underpost cluster --kubeadm)..."
        node bin cluster --dev --kubeadm
    fi
    log "Control-plane ready: nodes join through the typed cluster-join operation."
else
    # The host configuration of cluster.js (SELinux, swap, sysctl, firewall) comes before the join.
    log "Applying host configuration (underpost cluster --config)..."
    node bin cluster --dev --config
fi

log "kubeadm ${ROLE} setup complete."
