#!/bin/bash
# The one K3s install of Underpost, for a Rocky Linux 9 host or VM. It runs as root, needs no engine checkout and
# repeats safely. `underpost cluster --k3s`, `underpost lxd --vm-init` and the topology of a hypervisor run it.
#
#   prepare                                        the firewall, swap, kernel module and sysctl settings of a K3s host
#   server --version=<v> [--node-ip=<ip>] [--pod-cidr=<cidr>] [--service-cidr=<cidr>] [--flannel-backend=<name>]
#          [--tls-san=<host>]                      installs a server and waits until it is ready
#   agent --version=<v> --server=<url> [--node-ip=<ip>]
#                                                  joins an agent; the join token is the standard input
#   token --agent=<node>                           on a server: prints a join token for 15 minutes
#   revoke --token-id=<id>                         on a server: deletes a join token
#   access                                         on a server: prints the kubeconfig of its administrator as JSON
#   status                                         prints the role, version, server and cluster fingerprint as JSON
set -euo pipefail

[ "$(id -u)" -eq 0 ] || { echo "k3s-node-setup.sh runs as root." >&2; exit 1; }

readonly CONFIG=/etc/rancher/k3s/config.yaml
readonly JOIN_TOKEN=/etc/rancher/k3s/join-token
readonly K3S=/usr/local/bin/k3s
readonly START_LIMIT=600

fail() { echo "ERROR: $*" >&2; exit 1; }

version='' node_ip='' pod_cidr='' service_cidr='' flannel_backend='' tls_san='' server='' agent='' token_id=''
action="${1:-}"
[ $# -eq 0 ] || shift
for argument in "$@"; do
  case "$argument" in
    --version=*) version="${argument#*=}" ;;
    --node-ip=*) node_ip="${argument#*=}" ;;
    --pod-cidr=*) pod_cidr="${argument#*=}" ;;
    --service-cidr=*) service_cidr="${argument#*=}" ;;
    --flannel-backend=*) flannel_backend="${argument#*=}" ;;
    --tls-san=*) tls_san="${argument#*=}" ;;
    --server=*) server="${argument#*=}" ;;
    --agent=*) agent="${argument#*=}" ;;
    --token-id=*) token_id="${argument#*=}" ;;
    *) fail "unknown argument ${argument%%=*}" ;;
  esac
done

installed_version() { [ ! -x "$K3S" ] || "$K3S" --version | awk 'NR==1 {print $3}'; }
unit_of() { if [ "$1" = server ]; then echo k3s; else echo k3s-agent; fi; }
role_of_host() {
  if [ -e /etc/systemd/system/k3s.service ]; then echo server
  elif [ -e /etc/systemd/system/k3s-agent.service ]; then echo agent; fi
}
joined_server() { [ ! -e "$CONFIG" ] || sed -n 's/^server: "\(.*\)"$/\1/p' "$CONFIG"; }
selinux_enabled() { command -v selinuxenabled >/dev/null 2>&1 && selinuxenabled; }

require_k3s_host() {
  if [ -e /etc/kubernetes/kubelet.conf ] || [ -e /etc/kubernetes/admin.conf ]; then
    fail "this node is a kubeadm cluster member: a K3s membership refuses it"
  fi
  command -v dnf >/dev/null 2>&1 || fail "a K3s node of Underpost is a RHEL or Rocky host; dnf was not found"
}

prepare() {
  # K3s writes its own packet rules, and firewalld closes the ports of its nodes.
  if systemctl is-active --quiet firewalld; then systemctl disable --now firewalld; fi
  swapoff -a
  [ ! -e /etc/fstab ] || sed -i '/^[^#].*\sswap\s/s/^/#/' /etc/fstab
  echo br_netfilter >/etc/modules-load.d/k3s-br_netfilter.conf
  modprobe br_netfilter || echo "WARNING: this kernel has no br_netfilter module" >&2
  cat >/etc/sysctl.d/99-k3s.conf <<'SYSCTL'
net.bridge.bridge-nf-call-iptables = 1
net.bridge.bridge-nf-call-ip6tables = 1
net.ipv4.ip_forward = 1
fs.inotify.max_user_instances = 1024
fs.inotify.max_user_watches = 1048576
fs.inotify.max_queued_events = 65536
SYSCTL
  sysctl --system >/dev/null
}

# One line of the K3s configuration, when it has a value.
setting() { [ -z "$2" ] || printf '%s: "%s"\n' "$1" "$2"; }

config_changed=true
write_config() {
  mkdir -p "$(dirname "$CONFIG")"
  (
    umask 077
    {
      setting node-ip "$node_ip"
      setting server "$server"
      if [ "$1" = server ]; then
        # Underpost gives the ingress and the load balancer of a cluster.
        printf 'disable:\n  - traefik\n  - servicelb\n'
        setting cluster-cidr "$pod_cidr"
        setting service-cidr "$service_cidr"
        setting flannel-backend "$flannel_backend"
        [ -z "$tls_san" ] || printf 'tls-san:\n  - "%s"\n' "$tls_san"
      else
        setting token-file "$JOIN_TOKEN"
      fi
      if selinux_enabled; then echo 'selinux: true'; fi
    } >"$CONFIG.new"
  )
  if cmp -s "$CONFIG.new" "$CONFIG"; then config_changed=false; fi
  mv "$CONFIG.new" "$CONFIG"
}

install_k3s() {
  local role=$1 held installer
  held=$(installed_version)
  [ -n "$version" ] || fail "$role needs --version"
  [ -z "$held" ] || [ "$held" = "$version" ] || fail "K3s $held is installed, not $version: an install is no upgrade"
  if [ "$held" = "$version" ] && [ "$config_changed" = false ] && systemctl is-active --quiet "$(unit_of "$role")"; then
    return
  fi
  installer=$(mktemp -d)
  # The installer of a release checks the digest of its binary.
  curl -fsSL -o "$installer/install.sh" \
    "https://raw.githubusercontent.com/k3s-io/k3s/${version/+/%2B}/install.sh"
  INSTALL_K3S_VERSION="$version" INSTALL_K3S_SKIP_START=true sh "$installer/install.sh" "$role" >&2
  rm -rf "$installer"
  timeout "$START_LIMIT" systemctl restart "$(unit_of "$role")" ||
    fail "$(unit_of "$role") did not start: $(journalctl -u "$(unit_of "$role")" -n 3 --no-pager -o cat | tr '\n' ' ')"
}

fingerprint() { "$K3S" kubectl get namespace kube-system -o 'jsonpath={.metadata.uid}'; }

setup_server() {
  [ "$(role_of_host)" != agent ] || fail "this node is an agent of $(joined_server)"
  prepare
  write_config server
  install_k3s server
  local waited=0
  until "$K3S" kubectl wait --for=condition=Ready node --all --timeout=10s >/dev/null 2>&1; do
    waited=$((waited + 10))
    [ "$waited" -lt "$START_LIMIT" ] || fail "the server is not ready after $START_LIMIT s"
    sleep 2
  done
}

setup_agent() {
  local held
  [ -n "$server" ] || fail "agent needs --server"
  [ "$(role_of_host)" != server ] || fail "this node is the server of another cluster"
  held=$(joined_server)
  [ -z "$held" ] || [ "$held" = "$server" ] || fail "this node is an agent of $held, not of $server"
  # The unit of an agent waits without a limit for a server that does not answer.
  [ "$(curl -ksS --max-time 10 "$server/ping")" = pong ] || fail "$server does not answer from this node"
  mkdir -p "$(dirname "$JOIN_TOKEN")"
  (umask 077; cat >"$JOIN_TOKEN.new")
  # The K10 prefix pins the certificate authority of the cluster.
  grep -Eq '^K10[0-9a-f]{64}::.+' "$JOIN_TOKEN.new" || { rm -f "$JOIN_TOKEN.new"; fail "the token names no cluster CA"; }
  mv "$JOIN_TOKEN.new" "$JOIN_TOKEN"
  prepare
  write_config agent
  install_k3s agent
}

print_status() {
  local role active=false uid=''
  role=$(role_of_host)
  if [ -n "$role" ] && systemctl is-active --quiet "$(unit_of "$role")"; then active=true; fi
  if [ "$role" = server ] && [ "$active" = true ]; then uid=$(fingerprint); fi
  printf '{"role":"%s","version":"%s","active":%s,"server":"%s","fingerprint":"%s"}\n' \
    "$role" "$(installed_version)" "$active" "$(joined_server)" "$uid"
}

case "$action" in
  prepare) require_k3s_host; prepare ;;
  server) require_k3s_host; setup_server ;;
  agent) require_k3s_host; setup_agent ;;
  token)
    [ -n "$agent" ] || fail "token needs --agent"
    "$K3S" token create --ttl 15m --description "join of $agent"
    ;;
  revoke)
    [ -n "$token_id" ] || fail "revoke needs --token-id"
    "$K3S" token delete "$token_id"
    ;;
  access) "$K3S" kubectl config view --raw --minify -o json ;;
  status) print_status ;;
  *) fail "give prepare, server, agent, token, revoke, access or status" ;;
esac
