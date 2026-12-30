#!/bin/bash
set -euo pipefail
# The first deployment of a generic deployment: the rollout of a target that routes no colour.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/../github-actions-logging.sh"
source "$SCRIPT_DIR/../host.sh"

DEPLOY_ID="${DEPLOY_ID:?deploy/target.sh names DEPLOY_ID}"
DEPLOY_ENV="${DEPLOY_ENV:-production}"

main() {
    deploy_start "Starting remote init deploy"

    prepare_fleet_host "$ENGINE_ROOT" "$DEPLOY_ID"

    require_deploy_state --init

    cluster_placement

    [ -z "${UNDERPOST_NODES_WORKLOADS:-}" ] || deploy_step "Wait for target node readiness" \
        cluster_wait_any_node "$UNDERPOST_NODES_WORKLOADS"

    deploy_step "Init $DEPLOY_ID $DEPLOY_ENV" \
        as_root /bin/bash -lc \
        "cd $ENGINE_ROOT && node bin run sync --init $(rollout_flags)"
}

main "$@"
