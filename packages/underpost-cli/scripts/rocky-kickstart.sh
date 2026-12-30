# shellcheck shell=bash
# The %pre body of a Rocky commissioning boot, from the commissioning medium or from the signed iPXE boot of the plan.
# kickstart.js writes the banner, env and lib.sh of /run/underpost first. It keeps the session token of the boot
# medium, verifies the signed plan with the signer of the kickstart, then starts an sshd that takes the controller
# key of the plan only, from the controller address of the plan only, with one forced command. No disk write happens
# before the controller names the selected disk: there is no timer.
set -uo pipefail
# shellcheck source=/dev/null
. /run/underpost/env
# shellcheck source=rocky-commission-lib.sh
. /run/underpost/lib.sh

fail() {
  trap - EXIT
  progress failed "$*"
  exit 1
}
ended() {
  local status=$?
  [ -f "$UNDERPOST_RUN/rebooting" ] || progress failed "the kickstart ended with status $status: read $KS_LOG on the machine"
}
trap ended EXIT

show_banner
progress ephemeral-booted "the commissioning environment of $NODE_ID is up"
token=$(boot_arg underpost.token) || fail "the boot medium carries no session token"
[[ "$token" =~ ^[0-9a-f]{64}$ ]] || fail "the session token of the boot medium is malformed"
(umask 077 && printf '%s\n' "$token" > "$UNDERPOST_RUN/boot_token")
mount_medium || log "no commissioning medium labelled $MEDIUM_LABEL: the plan comes from $PLAN_BASE_URL"
problems=$(load_plan "$(boot_arg underpost.plan || true)") ||
  fail "the plan of this boot approves nothing here: $(tr '\n' ';' <<< "$problems")"
CONTROLLER_ADDRESS=$(json_get "$PLAN_DIR/plan.json" controller.address) || fail "the plan names no controller"
CONTROLLER_KEY=$(json_get "$PLAN_DIR/plan.json" controller.publicKey) || fail "the plan names no controller key"
SSH_PORT=$(json_get "$PLAN_DIR/plan.json" spec.ssh.port) || fail "the plan names no SSH port"
release_lvm
inventory_json > /dev/null || fail "no inventory of this machine"

cat > "$UNDERPOST_RUN/ephemeral" << 'DISPATCH'
#!/bin/bash
. /run/underpost/env
. /run/underpost/lib.sh
read -r -a request <<< "${SSH_ORIGINAL_COMMAND:-}"
ephemeral_main "${request[0]:-}" "${request[1]:-}"
DISPATCH
chmod 755 "$UNDERPOST_RUN/ephemeral"

rm -f "$UNDERPOST_RUN/ssh_host_ed25519_key" "$UNDERPOST_RUN/ssh_host_ed25519_key.pub"
ssh-keygen -q -t ed25519 -N '' -C "$NODE_ID-commissioning" -f "$UNDERPOST_RUN/ssh_host_ed25519_key" ||
  fail "no SSH host key: the installer image has no ssh-keygen"
printf 'restrict,from="%s",command="%s/ephemeral" %s underpost:controller\n' \
  "$CONTROLLER_ADDRESS" "$UNDERPOST_RUN" "$CONTROLLER_KEY" > "$UNDERPOST_RUN/authorized_keys"
chmod 600 "$UNDERPOST_RUN/authorized_keys"
# The installer image has no unix_chkpwd, which the PAM account check needs under SELinux: this sshd uses no PAM.
cat > "$UNDERPOST_RUN/sshd_config" << SSHD
Port $SSH_PORT
HostKey $UNDERPOST_RUN/ssh_host_ed25519_key
PidFile $UNDERPOST_RUN/sshd.pid
AuthorizedKeysFile $UNDERPOST_RUN/authorized_keys
AllowUsers root
PermitRootLogin forced-commands-only
PubkeyAuthentication yes
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitEmptyPasswords no
StrictModes yes
UsePAM no
AllowTcpForwarding no
AllowAgentForwarding no
AllowStreamLocalForwarding no
X11Forwarding no
PermitTunnel no
PermitUserEnvironment no
SSHD
/usr/sbin/sshd -t -f "$UNDERPOST_RUN/sshd_config" || fail "the commissioning sshd configuration is invalid"
if systemctl is-active -q firewalld 2> /dev/null; then
  firewall-cmd -q --add-port="$SSH_PORT/tcp" || fail "firewalld does not open port $SSH_PORT"
fi
/usr/sbin/sshd -f "$UNDERPOST_RUN/sshd_config" || fail "the commissioning sshd does not start"

fingerprint=$(ssh-keygen -l -E sha256 -f "$UNDERPOST_RUN/ssh_host_ed25519_key.pub" | awk '{ print $2 }')
progress bootstrap-ready "sshd on port $SSH_PORT for the controller key"
printf '[underpost] %s: commissioning sshd on %s port %s\r\n[underpost] host key %s\r\n' "$NODE_ID" \
  "$(ip -4 -o addr show scope global | awk '{ print $4 }' | tr '\n' ' ')" "$SSH_PORT" "$fingerprint" \
  > /dev/console 2> /dev/null || true

while :; do
  if [ ! -f "$UNDERPOST_RUN/rebooting" ] && ! kill -0 "$(cat "$UNDERPOST_RUN/sshd.pid" 2> /dev/null || echo 0)" 2> /dev/null; then
    log "the commissioning sshd stopped: it starts again"
    /usr/sbin/sshd -f "$UNDERPOST_RUN/sshd_config" || log "the commissioning sshd does not start"
  fi
  sleep 15
done
