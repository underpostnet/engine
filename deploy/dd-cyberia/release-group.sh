#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/../lib/github-actions-logging.sh"
source "$SCRIPT_DIR/../lib/host.sh"
source "$SCRIPT_DIR/../lib/content-release.sh"

# One coordinated release of dd-cyberia: a release group of one signed private release, then the engine, the server
# and the client deploys in the order the group's dependency graph allows. Each component takes its sources and image
# from the release manifest and records its steps in the group; a promotion step refuses while a component differs from
# the identities the group pinned. The group is no transaction: the runtime-indexes Job cannot be undone, so a later
# failure leaves the group recovery-required for the operator. Root of the control node runs it, through
# `node bin private-release deploy <release>`, sent from the root workstation to the control node.
DEPLOY_ID=dd-cyberia
DEPLOY_ENV=production
# The signed private release this group deploys (`node bin private-release plan|approve|acquire|build|transfer`).
RELEASE_ID="${RELEASE_ID:?name the verified private release: RELEASE_ID=rel-<id>}"
# The supervised operation of this deploy: its release group records it.
RELEASE_OPERATION="${RELEASE_OPERATION:?run it through node bin private-release deploy, which supervises it}"
# The verified backup that restores the data of this release, and the operator who verified it.
RESTORE_POINT="${RESTORE_POINT:?name the verified backup of this release: RESTORE_POINT=<reference>}"
RESTORE_POINT_VERIFIED_BY="${RESTORE_POINT_VERIFIED_BY:?name who verified it: RESTORE_POINT_VERIFIED_BY=<operator>}"
# How the target starts: `sync` from a colour that serves, `init` with no deployment, `recover` from a stopped or
# inconsistent target. A target that needs another start is refused before the group exists.
DEPLOY_START="${DEPLOY_START:-sync}"
# The pods of each component; a target that serves keeps its count without it.
REPLICAS="${REPLICAS:-}"
# 1 keeps the content release that serves, with its live changes: the group has no content step.
SKIP_CONTENT_RELEASE="${SKIP_CONTENT_RELEASE:-0}"
ENGINE_FIRST=0
RELEASE_GROUP=""
for value in "$RESTORE_POINT" "$RESTORE_POINT_VERIFIED_BY"; do
    [[ "$value" =~ ^[A-Za-z0-9_.:/@-]+$ ]] || { echo "'$value' is not a restore point name" >&2; exit 1; }
done
case "$SKIP_CONTENT_RELEASE" in
    0 | 1) ;;
    *) echo "SKIP_CONTENT_RELEASE is 0 or 1, not '$SKIP_CONTENT_RELEASE'" >&2; exit 1 ;;
esac

# One release group operation.
group() {
    release_cli "$ENGINE_ROOT" deployment "$@"
}

# A failed run closes its group from its steps: failed, rollback-started or recovery-required.
finish_group() {
    local status=$?
    trap - EXIT
    if [ "$status" -ne 0 ] && [ -n "$RELEASE_GROUP" ]; then
        group group-recover "$RELEASE_GROUP" || true
    fi
    exit "$status"
}

main() {
    deploy_start "Release group of $DEPLOY_ID $DEPLOY_ENV"
    prepare_release_host "$ENGINE_ROOT" "$RELEASE_ID"
    cluster_placement
    require_deploy_state "--$DEPLOY_START"
    local order=()
    if engine_first "$DEPLOY_START"; then
        ENGINE_FIRST=1
        order=(--engine-first)
    fi
    [ "$SKIP_CONTENT_RELEASE" = 0 ] || order+=(--skip-content-release)
    RELEASE_GROUP="$(group group-plan "$DEPLOY_ID" --env "$DEPLOY_ENV" --release "$RELEASE_ID" \
        --operation "$RELEASE_OPERATION" "${order[@]}" | tail -n 1)"
    case "$RELEASE_GROUP" in
        grp-*) ;;
        *) echo "No release group id: '$RELEASE_GROUP'" >&2; exit 1 ;;
    esac
    trap finish_group EXIT
    echo "$RUN_QUIET_NODE_TAG release-group=$RELEASE_GROUP"
    export RELEASE_GROUP RELEASE_ID DEPLOY_START REPLICAS ENGINE_FIRST SKIP_CONTENT_RELEASE
    deploy_step "Record the restore point of $RELEASE_GROUP" \
        group group-restore-point "$RELEASE_GROUP" --reference "$RESTORE_POINT" \
        --verified-by "$RESTORE_POINT_VERIFIED_BY"
    "$SCRIPT_DIR/sync-deploy.sh"
    "$SCRIPT_DIR/../cyberia-server/deploy.sh"
    "$SCRIPT_DIR/../cyberia-client/deploy.sh"
    deploy_step "Check $RELEASE_GROUP against its pins" group group-check "$RELEASE_GROUP"
    [ "$(group group-show "$RELEASE_GROUP" --field state | tail -n 1)" = verified ] || {
        echo "Release group $RELEASE_GROUP is not verified" >&2
        exit 1
    }
}

main "$@"
