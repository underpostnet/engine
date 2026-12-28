#!/bin/bash
set -euo pipefail
# The sync and deploy of a generic deployment: the rollout of the colour that takes no traffic.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/../github-actions-logging.sh"
source "$SCRIPT_DIR/../host.sh"

DEPLOY_ID="${DEPLOY_ID:?deploy/target.sh names DEPLOY_ID}"
DEPLOY_ENV="${DEPLOY_ENV:-production}"

main() {
    deploy_start "Starting remote sync deploy"

    prepare_fleet_host "$ENGINE_ROOT" "$DEPLOY_ID"

    require_deploy_state --sync

    deploy_step "Sync $DEPLOY_ID cluster" \
        as_root /bin/bash -lc \
        "cd $ENGINE_ROOT && node bin run sync $(rollout_flags)"
}

main "$@"
