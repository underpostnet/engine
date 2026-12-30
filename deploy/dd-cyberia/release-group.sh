#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/../lib/github-actions-logging.sh"
source "$SCRIPT_DIR/../lib/host.sh"

# One coordinated release of dd-cyberia: a release group, then the engine, the server and the client deploys in the
# order the group's dependency graph allows. Each component records its steps in the group; a promotion step refuses
# while a component differs from the identities the group pinned. The group is no transaction: the runtime-indexes
# Job cannot be undone, so a later failure leaves the group recovery-required for the operator.
DEPLOY_ID=dd-cyberia
DEPLOY_ENV="${DEPLOY_ENV:-production}"
CONTROL_PLANE_COMMIT="${CONTROL_PLANE_COMMIT:-}"
# The verified backup that restores the data of this release, and the operator who verified it.
RESTORE_POINT="${RESTORE_POINT:?name the verified backup of this release: RESTORE_POINT=<reference>}"
RESTORE_POINT_VERIFIED_BY="${RESTORE_POINT_VERIFIED_BY:?name who verified it: RESTORE_POINT_VERIFIED_BY=<operator>}"
RELEASE_GROUP=""
for value in "$RESTORE_POINT" "$RESTORE_POINT_VERIFIED_BY"; do
    [[ "$value" =~ ^[A-Za-z0-9_.:/@-]+$ ]] || { echo "'$value' is not a restore point name" >&2; exit 1; }
done

# One release group operation.
group() {
    sudo -n -- /bin/bash -lc "cd $ENGINE_ROOT && node bin deployment $*"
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
    prepare_control_plane "$ENGINE_ROOT" "$CONTROL_PLANE_COMMIT" "$DEPLOY_ID"
    RELEASE_GROUP="$(group group-plan "$DEPLOY_ID" --env "$DEPLOY_ENV" | tail -n 1)"
    case "$RELEASE_GROUP" in
        grp-*) ;;
        *) echo "No release group id: '$RELEASE_GROUP'" >&2; exit 1 ;;
    esac
    trap finish_group EXIT
    echo "$RUN_QUIET_NODE_TAG release-group=$RELEASE_GROUP"
    export RELEASE_GROUP
    deploy_step "Record the restore point of $RELEASE_GROUP" \
        group group-restore-point "$RELEASE_GROUP" --reference "'$RESTORE_POINT'" \
        --verified-by "'$RESTORE_POINT_VERIFIED_BY'"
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
