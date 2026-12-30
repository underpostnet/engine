#!/bin/bash
set -euo pipefail
# The deploy of a deployment: it reconciles the colour of one verified deployment with its descriptor. It pulls no
# source and changes no route.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/../github-actions-logging.sh"
source "$SCRIPT_DIR/../host.sh"

DEPLOY_ID="${DEPLOY_ID:?deploy/target.sh names DEPLOY_ID}"
DEPLOY_ENV="${DEPLOY_ENV:-production}"
DEPLOYMENT_ID="${DEPLOYMENT_ID:-}"

main() {
    if [[ ! "$DEPLOYMENT_ID" =~ ^dep-[0-9]{8}T[0-9]{9}Z-[0-9a-f]{6}$ ]]; then
        echo "deploy.sh: DEPLOYMENT_ID \"$DEPLOYMENT_ID\" is not a deployment id dep-<time>-<hex>" >&2
        exit 2
    fi

    deploy_start "Starting remote deploy of $DEPLOYMENT_ID"

    deploy_step "Load host config" \
        sudo -n -- /bin/bash -lc "cd $ENGINE_ROOT && node bin host load"

    deploy_step "Deploy $DEPLOY_ID $DEPLOYMENT_ID" \
        sudo -n -- /bin/bash -lc \
        "cd $ENGINE_ROOT && node bin run deploy --deployment $DEPLOYMENT_ID --deploy-id $DEPLOY_ID --env $DEPLOY_ENV"
}

main "$@"
