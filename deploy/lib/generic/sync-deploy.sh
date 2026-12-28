#!/bin/bash
set -euo pipefail
# The sync and deploy of a generic deployment: the rollout of the colour that takes no traffic.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/../github-actions-logging.sh"
source "$SCRIPT_DIR/../host.sh"

DEPLOY_ID="${DEPLOY_ID:?deploy/target.sh names DEPLOY_ID}"
DEPLOY_ENV="${DEPLOY_ENV:-production}"
# The source the sync reconciles this host with; prepare_host pulls the pair.
ENGINE_SRC_REPO="${ENGINE_SRC_REPO:-$(engine_source_repo "$DEPLOY_ID" private)}"
ENGINE_SRC_PRIVATE_REPO="${ENGINE_SRC_PRIVATE_REPO:-underpostnet/engine-private}"

main() {
    deploy_start "Starting remote sync deploy"

    prepare_host "$ENGINE_ROOT"

    require_deploy_state --sync

    deploy_step "Sync $DEPLOY_ID cluster" \
        sudo -n -- /bin/bash -lc \
        "cd $ENGINE_ROOT && node bin run sync $(rollout_flags)"
}

main "$@"
