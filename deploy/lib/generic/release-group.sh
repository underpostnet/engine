#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/../github-actions-logging.sh"
source "$SCRIPT_DIR/../host.sh"

# The Express baseline of a private release: a release group that carries the engine of one signed release. The engine
# deployment resolves, builds, distributes and configures from the manifest, rolls out to the colour that takes no
# traffic and takes the traffic once its pods match the deployment; then every public route of the deploy must answer.
# A failure after the traffic switch routes back to the colour that served. Root of the control node runs it, through
# `node bin private-release deploy <release>` and `deploy/target.sh <deploy-id> release-group`.
DEPLOY_ID="${DEPLOY_ID:?deploy/target.sh names DEPLOY_ID}"
DEPLOY_ENV=production
RELEASE_ID="${RELEASE_ID:?name the verified private release: RELEASE_ID=rel-<id>}"
RELEASE_OPERATION="${RELEASE_OPERATION:?run it through node bin private-release deploy, which supervises it}"
# The verified backup the group records, and who verified it. Empty for none: every step here can be undone, and no
# rollback reads a backup.
RESTORE_POINT="${RESTORE_POINT:-}"
RESTORE_POINT_VERIFIED_BY="${RESTORE_POINT_VERIFIED_BY:-}"
# `sync` from a colour that serves, `init` with no deployment, `recover` from a stopped or inconsistent target.
DEPLOY_START="${DEPLOY_START:-sync}"
# The pods of the colour; a target that serves keeps its count without it.
REPLICAS="${REPLICAS:-}"
READINESS_TIMEOUT="${READINESS_TIMEOUT:-300}"
# The image is built on the control host and exists only in the node runtimes: it is never pulled.
IMAGE_PULL_POLICY=Never
ROUTING_FLAGS="--kubeadm"
RELEASE_GROUP=""
DEPLOYMENT_ID=""
# The step this run began and did not end: a failure records it failed.
GROUP_STEP_OPEN=""
# The colour that served before this deploy, and `switched` once the traffic may route to the new one.
PREVIOUS_COLOUR=""
RELEASE_STATE=""
# 1 once a stage may have loaded an image on a node, and once one may have written a Kubernetes object.
HOST_CHANGED=0
CLUSTER_CHANGED=0

[[ "$DEPLOY_ID" =~ ^dd-[a-z0-9]+(-[a-z0-9]+)*$ ]] || { echo "'$DEPLOY_ID' is not a deploy id" >&2; exit 1; }
for value in "$RESTORE_POINT" "$RESTORE_POINT_VERIFIED_BY"; do
    [[ "$value" =~ ^[A-Za-z0-9_.:/@-]*$ ]] || { echo "'$value' is not a restore point name" >&2; exit 1; }
done
if [ "${SKIP_CONTENT_RELEASE:-0}" != 0 ] || [ -n "${DISCARD_LIVE_CHANGES:-}" ]; then
    echo "$DEPLOY_ID carries no content release: deploy it without --skip-content-release or --discard-live-changes" >&2
    exit 1
fi

# The engine CLI of the release.
cli() {
    release_cli "$ENGINE_ROOT" "$@"
}

# One operation on the deployment descriptor of this run.
deployment() {
    local operation="$1"
    shift
    cli deployment "$operation" "$DEPLOYMENT_ID" "$@"
}

# One step of the release group: begin, done or failed.
#
# Usage: group_step <step> <begin|done|failed> [error]
group_step() {
    cli deployment group-step "$RELEASE_GROUP" --step "$1" "--$2" ${3:+--error "$3"}
    case "$2" in
        begin) GROUP_STEP_OPEN="$1" ;;
        *) GROUP_STEP_OPEN="" ;;
    esac
}

# Every public URL of the deploy: one per host and path of its server configuration.
public_routes() {
    (cd "$ENGINE_ROOT" && node -p "Object.entries(require('./engine-private/conf/$DEPLOY_ID/conf.server.json'))
      .flatMap(([host, paths]) => Object.keys(paths).map((path) => 'https://' + host + path)).join('\n')")
}

stage_plan() {
    DEPLOYMENT_ID="$(cli deployment plan "$DEPLOY_ID" --env "$DEPLOY_ENV" --channel private \
        --group "$RELEASE_GROUP" --release "$RELEASE_ID" | tail -n 1)"
    case "$DEPLOYMENT_ID" in
        dep-*) ;;
        *) echo "No deployment id: '$DEPLOYMENT_ID'" >&2; exit 1 ;;
    esac
    echo "$RUN_QUIET_NODE_TAG deployment=$DEPLOYMENT_ID"
    group_step engine.resolved begin
    deploy_step "Resolve $DEPLOYMENT_ID sources" deployment record --state resolved
    group_step engine.resolved done
}

# The image is the identity of the deployment: every pod runs it by digest.
stage_build() {
    group_step engine.built begin
    HOST_CHANGED=1
    deploy_step "Build and distribute the $DEPLOYMENT_ID image" \
        deployment build ${DEPLOY_SSH_KEY_PATH:+--ssh-key-path "$DEPLOY_SSH_KEY_PATH"}
    group_step engine.built done
    group_step engine.distributed begin
    group_step engine.distributed done
    local image
    image="$(deployment show --field artifacts.image.reference | tail -n 1)"
    case "$image" in
        *@sha256:*) echo "$RUN_QUIET_NODE_TAG image=$image" ;;
        *) echo "No image digest for $DEPLOYMENT_ID: '$image'" >&2; exit 1 ;;
    esac
}

# The configuration repository and the sealed environments become one immutable ConfigMap and one immutable Secret.
stage_configuration() {
    CLUSTER_CHANGED=1
    deploy_step "Load $DEPLOY_ID $DEPLOY_ENV environment" cli app load --env "$DEPLOY_ENV" --args "deploy-id=$DEPLOY_ID"
    deploy_step "Record $DEPLOYMENT_ID artifacts" deployment record
    group_step engine.configured begin
    deploy_step "Materialize $DEPLOYMENT_ID configuration" deployment configure
    group_step engine.configured done
}

# The rollout checks each pod against the deployment before it moves the traffic to the new colour.
stage_rollout() {
    local start=()
    [ "$DEPLOY_START" = sync ] || start=("--$DEPLOY_START")
    group_step engine.candidate-ready begin
    RELEASE_STATE=switched
    deploy_step "Sync $DEPLOY_ID cluster" \
        cli run sync --deploy-id "$DEPLOY_ID" --deployment "$DEPLOYMENT_ID" ${REPLICAS:+--replicas "$REPLICAS"} \
        $ROUTING_FLAGS --deploy-id-cron-jobs none ${DEPLOY_SSH_KEY_PATH:+--ssh-key-path "$DEPLOY_SSH_KEY_PATH"} \
        --image-pull-policy "$IMAGE_PULL_POLICY" --skip-full-build "${start[@]}"
    group_step engine.candidate-ready done
}

stage_verification() {
    local route
    group_step engine.verified begin
    while IFS= read -r route; do
        [ -n "$route" ] || continue
        deploy_step "Route $route answers" wait_for_http "$route" "$READINESS_TIMEOUT"
    done < <(public_routes)
    RELEASE_STATE=committed
    deploy_step "Record $DEPLOYMENT_ID verified" deployment record --state verified
    group_step engine.verified done
}

# Records a state of the rollback while the descriptor is open: a rollout that stopped before its promotion closed it.
#
# Usage: record_rollback <state> [record options...]
record_rollback() {
    case "$(deployment show --field state | tail -n 1)" in
        promoted | rollback-started | rollback-failed | recovery-required) deployment record --state "$@" || true ;;
    esac
}

# Routes back to the colour that served: its pods still run the previous deployment. With no previous colour, or no
# verified deployment that proves its pods, there is no route to restore, and an operator closes the record. A deployment
# that closed before its promotion moved no traffic.
revert_release() {
    case "$(deployment show --field state | tail -n 1)" in
        failed-before-*) echo "$DEPLOYMENT_ID moved no traffic: nothing to route back" >&2; return 0 ;;
    esac
    if [ -z "$PREVIOUS_COLOUR" ] || ! deployment show --field previous.deploymentId > /dev/null; then
        echo "No verified deployment served before $DEPLOYMENT_ID: its colour stays, and an operator closes the record" >&2
        deployment recover || true
        return 0
    fi
    record_rollback rollback-started --error "'exit $1 after the traffic switch'"
    if deploy_step "Route $DEPLOY_ID back to $PREVIOUS_COLOUR" \
        cli run promote --deployment "$DEPLOYMENT_ID" --rollback --recover $ROUTING_FLAGS; then
        record_rollback rolled-back
    else
        echo "Traffic revert failed: route $DEPLOY_ID to $PREVIOUS_COLOUR by hand" >&2
        record_rollback rollback-failed
    fi
}

# The exit of a run records its end in the descriptor, then closes its group from its steps.
finish() {
    local status=$?
    trap - EXIT
    if [ "$status" -ne 0 ]; then
        [ -z "$GROUP_STEP_OPEN" ] || group_step "$GROUP_STEP_OPEN" failed "exit $status" || true
        if [ -n "$DEPLOYMENT_ID" ]; then
            if [ -z "$RELEASE_STATE" ] && [ "$HOST_CHANGED" = 0 ]; then
                deployment record --state failed-before-host-change --error "'exit $status before a host change'" || true
            elif [ -z "$RELEASE_STATE" ] && [ "$CLUSTER_CHANGED" = 0 ]; then
                deployment record --state failed-before-kubernetes-change \
                    --error "'exit $status before a Kubernetes change'" || true
            elif [ -z "$RELEASE_STATE" ]; then
                deployment record --state failed-before-promotion --error "'exit $status before the rollout'" || true
            elif [ "$RELEASE_STATE" = committed ]; then
                deployment record --error "'exit $status after the release committed'" || true
            else
                revert_release "$status"
            fi
        fi
        [ -z "$RELEASE_GROUP" ] || cli deployment group-recover "$RELEASE_GROUP" || true
    fi
    exit "$status"
}

main() {
    deploy_start "Release group of $DEPLOY_ID $DEPLOY_ENV"
    prepare_release_host "$ENGINE_ROOT" "$RELEASE_ID"
    cluster_placement
    require_deploy_state "--$DEPLOY_START"
    RELEASE_GROUP="$(cli deployment group-plan "$DEPLOY_ID" --env "$DEPLOY_ENV" --release "$RELEASE_ID" \
        --operation "$RELEASE_OPERATION" | tail -n 1)"
    case "$RELEASE_GROUP" in
        grp-*) ;;
        *) echo "No release group id: '$RELEASE_GROUP'" >&2; exit 1 ;;
    esac
    trap finish EXIT
    echo "$RUN_QUIET_NODE_TAG release-group=$RELEASE_GROUP"
    [ -z "$RESTORE_POINT" ] || deploy_step "Record the restore point of $RELEASE_GROUP" \
        cli deployment group-restore-point "$RELEASE_GROUP" --reference "$RESTORE_POINT" \
        --verified-by "$RESTORE_POINT_VERIFIED_BY"
    PREVIOUS_COLOUR="$(serving_colour || true)"
    stage_plan
    stage_build
    stage_configuration
    stage_rollout
    stage_verification
    deploy_step "Check $RELEASE_GROUP against its pins" cli deployment group-check "$RELEASE_GROUP"
    [ "$(cli deployment group-show "$RELEASE_GROUP" --field state | tail -n 1)" = verified ] || {
        echo "Release group $RELEASE_GROUP is not verified" >&2
        exit 1
    }
}

main "$@"
