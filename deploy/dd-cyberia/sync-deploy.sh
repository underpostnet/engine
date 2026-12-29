#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/../lib/github-actions-logging.sh"
source "$SCRIPT_DIR/../lib/host.sh"
source "$SCRIPT_DIR/../lib/release-sources.sh"
source "$SCRIPT_DIR/../lib/content-release.sh"

DEPLOY_ID=dd-cyberia
DEPLOY_ENV="${DEPLOY_ENV:-production}"
# The approved replica count of the capacity plan. Unset keeps the count of the colour that serves: a run never
# reduces replicas by omission.
REPLICAS="${REPLICAS:-}"
# How the target starts: `sync` from a colour that serves, `init` with no deployment, `recover` from a stopped or
# inconsistent target.
DEPLOY_START="${DEPLOY_START:-sync}"
# 1 when the engine rolls out before its content candidate (engine_first). release-group.sh sets it for its group.
ENGINE_FIRST="${ENGINE_FIRST:-}"
# 1 when the game server answers before the rollout: the content promotion then checks that it still does.
SERVER_SERVED=0
# The source channel of every repository the deploy fetches: `public`, or `private` for the private
# mirrors. A private release is the same production release. The executor of the host names it DEPLOY_SOURCE_CHANNEL.
CYBERIA_SOURCE_CHANNEL="${CYBERIA_SOURCE_CHANNEL:-${DEPLOY_SOURCE_CHANNEL:-private}}"
# A production deploy deploys one signed private release: its manifest pins the control plane, every source and the
# image, which the release built offline and transferred. The deploy changes no checkout and reads no public remote.
# A pod reads only the immutable ConfigMap and Secret of its deployment descriptor.
RELEASE_ID="${RELEASE_ID:-}"
# Another environment runs the control-plane checkout at ENGINE_ROOT at this commit and syncs the product checkouts.
CONTROL_PLANE_COMMIT="${CONTROL_PLANE_COMMIT:-}"
# The instances the deployment descriptor names.
DEPLOY_INSTANCES="${DEPLOY_INSTANCES:-mmo-server,mmo-client}"
# The release group this run belongs to (`node bin deployment group-plan`): it records each step and refuses a step
# whose dependencies are not done. release-group.sh beside this script plans it and runs the components in order.
RELEASE_GROUP="${RELEASE_GROUP:-}"
# The step of the release group this run began and did not end: a failure records it failed.
GROUP_STEP_OPEN=""

# Where a pod finds its client. Production: its image built it from the locked sources (`client: 'image'` in the
# catalog), so the host builds no bundle and a pod only runs. Another environment: BUNDLE_MODE=1 has the host build one
# immutable bundle, TypeDoc included, that every pod restores; BUNDLE_MODE=0 has the pod build from source.
if [ "$DEPLOY_ENV" = production ]; then BUNDLE_MODE="${BUNDLE_MODE:-0}"; else BUNDLE_MODE="${BUNDLE_MODE:-1}"; fi
BUNDLE_SPLIT="${BUNDLE_SPLIT:-8}"
# The control-plane commit the bundle builds from, and the workload source commit the image builds from.
ENGINE_REVISION=""
WORKLOAD_REVISION=""
# The image is built here and exists only in the node runtimes: it is never pulled.
IMAGE_PULL_POLICY=Never
# The bundle the host publishes: the reference every pod of this deploy restores.
CLIENT_BUNDLE=""
# The deployment descriptor of this run.
DEPLOYMENT_ID=""

# The instances a content release carries: every world the deploy topology serves, unless
# CONTENT_INSTANCES names others. The release id: the engine version and commit and the locked
# content revision, whatever channel they came from, so a rerun resumes the same release and new
# content makes a new one. CONTENT_RELEASE_ID overrides it.
CONTENT_INSTANCES="${CONTENT_INSTANCES:-}"
CONTENT_RELEASE_ID="${CONTENT_RELEASE_ID:-}"
# Releases kept beyond the protected ones: building, validated, active and the rollback target.
CONTENT_RELEASES_KEEP="${CONTENT_RELEASES_KEEP:-2}"
# Set SKIP_CONTENT_RELEASE=1 to deploy the runtimes only: no content candidate, no promotion. The new pod serves
# the release that is already active, with its live changes.
SKIP_CONTENT_RELEASE="${SKIP_CONTENT_RELEASE:-0}"
# Live changes of the active release that its build does not hold stop the deploy before the
# rollout. Export them to cyberia-content first, or name that active release in DISCARD_LIVE_CHANGES
# (`active` is the one the ledger names) and say why in DISCARD_REASON to stop serving them; the
# ledger records both.
DISCARD_LIVE_CHANGES="${DISCARD_LIVE_CHANGES:-}"
DISCARD_REASON="${DISCARD_REASON:-}"

# The routing a traffic switch applies: the sync and a switch back render the same routes.
ROUTING_FLAGS="--kubeadm --timeout-response 10000ms"

# What served before this deploy, and how far it got: `switched` from the rollout on, `promoting`
# once the release it replaces is known, `committed` once the new release serves. A failure
# before `committed` restores what served before.
PREVIOUS_COLOUR=""
PREVIOUS_RELEASE=""
RELEASE_STATE=""
# 1 once a stage may have loaded an image on a node, and once one may have written a Kubernetes object.
HOST_CHANGED=0
CLUSTER_CHANGED=0
# RECOVER_DEPLOYMENT=<deployment-id> closes a deployment whose run stopped, from its descriptor alone.
RECOVER_DEPLOYMENT="${RECOVER_DEPLOYMENT:-}"

# Public origins the readiness stage probes once the new colour serves.
CYBERIA_SERVER_ORIGIN="${CYBERIA_SERVER_ORIGIN:-https://server.cyberiaonline.com}"
READINESS_TIMEOUT="${READINESS_TIMEOUT:-300}"

engine_version() {
    engine_shell "cd $ENGINE_ROOT && node -p \"require('./package.json').version\"" | tr -d '\n'
}

engine_commit() {
    engine_shell "cd $ENGINE_ROOT && git rev-parse HEAD" | tr -d '\n'
}

# One operation on the deployment descriptor of this run.
#
# Usage: deployment <operation> [args...]
deployment() {
    local operation="$1"
    shift
    engine_shell "cd $ENGINE_ROOT && node bin deployment $operation $DEPLOYMENT_ID $*"
}

# One step of the release group of this run, when there is one: begin, done or failed.
#
# Usage: group_step <step> <begin|done|failed> [error]
group_step() {
    [ -n "$RELEASE_GROUP" ] || return 0
    engine_shell "cd $ENGINE_ROOT && node bin deployment group-step $RELEASE_GROUP --step $1 --$2 \
      ${3:+--error \"$3\"}"
    case "$2" in
        begin) GROUP_STEP_OPEN="$1" ;;
        *) GROUP_STEP_OPEN="" ;;
    esac
}

# Refuses a discard of live changes in a deploy that keeps them: only a promotion stops serving them.
require_content_for_discard() {
    if [ "$SKIP_CONTENT_RELEASE" = 1 ] && [ -n "$DISCARD_LIVE_CHANGES" ]; then
        echo "DISCARD_LIVE_CHANGES needs the content release: SKIP_CONTENT_RELEASE=1 keeps the one that serves" >&2
        exit 1
    fi
}

# Refuses a production deploy that would build a bundle beside the client of its image.
require_bundle_mode() {
    if [ "$DEPLOY_ENV" = production ] && [ "$BUNDLE_MODE" != 0 ]; then
        echo "BUNDLE_MODE=$BUNDLE_MODE: the production image holds the client it built; deploy with BUNDLE_MODE=0" >&2
        exit 1
    fi
}

# ── Stage A — Source synchronization ─────────────────────────────────────────────────────
#
# Production verifies the release and changes nothing. Another environment takes every product repository from the
# same channel: the deployment at its branch tip, and every other one at the exact revision the deployment lock pins.
stage_sources() {
    if [ "$DEPLOY_ENV" = production ]; then
        prepare_release_host "$ENGINE_ROOT" "$RELEASE_ID"
        return 0
    fi
    prepare_control_plane "$ENGINE_ROOT" "$CONTROL_PLANE_COMMIT" "$DEPLOY_ID"
    sync_release_sources "$CYBERIA_SOURCE_CHANNEL"
}

# ── Plan — The deployment descriptor ──────────────────────────────────────────────────────
#
# The descriptor is written before any production change and records every later stage. Resolving it
# reads the exact engine, engine-private and product commits, and refuses an engine checkout with changes.
stage_plan() {
    DEPLOYMENT_ID="$(engine_shell "cd $ENGINE_ROOT && node bin deployment plan $DEPLOY_ID \
      --env $DEPLOY_ENV --channel $CYBERIA_SOURCE_CHANNEL --instances $DEPLOY_INSTANCES \
      ${RELEASE_GROUP:+--group $RELEASE_GROUP} ${RELEASE_ID:+--release $RELEASE_ID}" | tail -n 1)"
    case "$DEPLOYMENT_ID" in
        dep-*) ;;
        *) echo "No deployment id: '$DEPLOYMENT_ID'" >&2; exit 1 ;;
    esac
    echo "$RUN_QUIET_NODE_TAG deployment=$DEPLOYMENT_ID"
    group_step engine.resolved begin
    deploy_step "Resolve $DEPLOYMENT_ID sources" deployment record --state resolved
    group_step engine.resolved done
}

# The catalog dependencies the host installs: the deploy manifest the descriptor records.
stage_install() {
    deploy_step "Install $DEPLOY_ID catalog dependencies" \
        engine_shell "cd $ENGINE_ROOT && node bin package $DEPLOY_ID --install"
    deploy_step "Clean build artifacts" \
        engine_shell "cd $ENGINE_ROOT && node bin discard $ENGINE_ROOT $ENGINE_ROOT/engine-private --root --force"
}

# ── Stage B — Immutable build artifacts ───────────────────────────────────────────────────
stage_build() {
    # The image is the deploy's identity, and every pod and Job runs it by digest. `deployment build` stages the
    # workload source and the locked product sources at their exact commits, with no .git, .env* or credential,
    # builds with no build secret, checks the image layer by layer, writes its SBOM and provenance, and loads it into
    # each workload node. It records the distribute intent, then `built` and `distributed`.
    local version
    version="$(engine_version)"
    ENGINE_REVISION="$(engine_commit)"
    WORKLOAD_REVISION="$(deployment show --field sources.workload.commit | tail -n 1)"
    group_step engine.built begin
    HOST_CHANGED=1
    deploy_step "Build and distribute the $DEPLOYMENT_ID image" \
        deployment build ${DEPLOY_SSH_KEY_PATH:+--ssh-key-path "$DEPLOY_SSH_KEY_PATH"}
    group_step engine.built done
    group_step engine.distributed begin
    group_step engine.distributed done
    DEPLOY_IMAGE="$(deployment show --field artifacts.image.reference | tail -n 1)"
    case "$DEPLOY_IMAGE" in
        *@sha256:*) ;;
        *) echo "No image digest for $DEPLOYMENT_ID: '$DEPLOY_IMAGE'" >&2; exit 1 ;;
    esac
    ENGINE_API_PATH="$(engine_api_path)"
    CYBERIA_API_ORIGIN="$(engine_api_origin)"
    # A deploy that keeps the content release records the one that serves: empty while the workspace serves.
    if [ "$SKIP_CONTENT_RELEASE" = 1 ]; then
        CONTENT_RELEASE_ID="$(served_content_release "$CYBERIA_API_ORIGIN/$ENGINE_API_PATH")" || {
            echo "SKIP_CONTENT_RELEASE=1 keeps the content release that serves: the engine at $CYBERIA_API_ORIGIN does not name it" >&2
            exit 1
        }
    else
        local content_revision
        content_revision="$(checkout_revision cyberia-content)"
        CONTENT_RELEASE_ID="${CONTENT_RELEASE_ID:-v${version}-${ENGINE_REVISION:0:7}-${content_revision:0:8}}"
        CONTENT_RELEASE_ID="$(printf '%s' "$CONTENT_RELEASE_ID" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9-' '-')"
    fi
    echo "$RUN_QUIET_NODE_TAG image=$DEPLOY_IMAGE workload=$WORKLOAD_REVISION release=$CONTENT_RELEASE_ID engine=$ENGINE_REVISION"
}

# ── Stage C — Configuration ───────────────────────────────────────────────────────────────
stage_configuration() {
    CLUSTER_CHANGED=1
    deploy_step "Load $DEPLOY_ID $DEPLOY_ENV environment" \
        engine_shell \
        "cd $ENGINE_ROOT && node bin app load --env $DEPLOY_ENV --args deploy-id=$DEPLOY_ID"
    # A release validates in its execution context and pins built game checkouts; another environment builds them here.
    if [ "$DEPLOY_ENV" = production ]; then
        deploy_step "Validate $DEPLOY_ID domain configuration" \
            release_cli "$ENGINE_ROOT" private-release host-operation "$RELEASE_ID" --host-operation validate-domains
    else
        deploy_step "Validate $DEPLOY_ID domain configuration" \
            engine_shell "cd $ENGINE_ROOT && node bin/cyberia run-workflow validate-domains --env $DEPLOY_ENV"
        deploy_step "Build the game checkouts" \
            engine_shell "cd $ENGINE_ROOT && node bin/cyberia release build cyberia-server cyberia-client --dev --no-graphify"
    fi

    # Follows the game build: the client renders from the conf.ssr.json that build reads, so a
    # bundle built before it would ship the previous SSR views. A build, TypeDoc, check or upload
    # that fails stops the deploy here, before any pod starts.
    if [ "$BUNDLE_MODE" = "1" ]; then
        # The public website lists the worlds of the content artifact the lock pins.
        deploy_step "Build the locked content artifact" build_locked_content_artifact
        deploy_step "Build and publish $DEPLOY_ID client bundle" \
            engine_shell \
            "cd $ENGINE_ROOT && node bin pwa bundle push --deploy-id $DEPLOY_ID --split $BUNDLE_SPLIT --release $CONTENT_RELEASE_ID --image '$DEPLOY_IMAGE'"
        CLIENT_BUNDLE="$(client_bundle_reference)"
        echo "$RUN_QUIET_NODE_TAG client-bundle=$CLIENT_BUNDLE"
    fi
    deploy_step "Record $DEPLOYMENT_ID artifacts" \
        deployment record ${CLIENT_BUNDLE:+--bundle "'$CLIENT_BUNDLE'"} \
        ${CONTENT_RELEASE_ID:+--content-release "$CONTENT_RELEASE_ID"}

    # The configuration repository at its exact head and the sealed environments at the resolved engine-private
    # commit become one immutable ConfigMap, one immutable Secret and the immutable data-release Secret of the Release
    # Jobs. Nothing is written to GitHub.
    group_step engine.configured begin
    deploy_step "Materialize $DEPLOYMENT_ID configuration" deployment configure
    group_step engine.configured done
}

# The bundle `pwa bundle push` published, as the deployment conf names it.
client_bundle_reference() {
    engine_shell "cd $ENGINE_ROOT && node -p \"require('./engine-private/conf/$DEPLOY_ID/client-bundle.json').reference\"" | tr -d '\n'
}

# Whether the content release stages are off. Prints the reason to the log.
content_release_skipped() {
    [ "$SKIP_CONTENT_RELEASE" = "1" ] || return 1
    echo "$RUN_QUIET_NODE_TAG SKIP_CONTENT_RELEASE=1: $1 skipped"
}

# Sets DISCARD_FLAGS, the words that let the check and the promotion stop serving the live changes. A discard says why in
# one word of the Release Job: letters, digits, spaces and ._:/=,@+-
DISCARD_FLAGS=()
require_discard_reason() {
    [ -n "$DISCARD_LIVE_CHANGES" ] || return 0
    case "$DISCARD_REASON" in
    "" | -* | *[!A-Za-z0-9._:/=,@+\ -]*)
        echo "$RUN_QUIET_NODE_TAG DISCARD_LIVE_CHANGES needs DISCARD_REASON: why the live changes stop serving, in letters, digits, spaces and ._:/=,@+- and with no leading -" >&2
        exit 1
        ;;
    esac
    DISCARD_FLAGS=(--discard-live-changes "$DISCARD_LIVE_CHANGES" --discard-reason "$DISCARD_REASON")
}

# ── Stage D — Data ───────────────────────────────────────────────────────────────────────
#
# The data-release credentials go to their Secret, then two Release Jobs run on the deployed image
# before the new code serves. The first makes the indexes of the runtime records the ones its models
# declare: it deletes the records without a required field of a unique key, then syncs the indexes.
# Two complete records that share a unique key stop the deploy, and the error names the key. The second
# builds the content candidate: the host fetches the locked content revision into a read-only
# release workspace, and the Job builds it with the repository's own commands, ingests it into the
# candidate database and validates it there, against the Object Layer authority. Players keep the
# active release. A rerun resumes the same release, and a validated one is left as it is.
stage_runtime_indexes() {
    JOB_STEP=data.runtime-indexes deploy_step "Sync runtime indexes" \
        release_job "runtime-indexes" "$DEPLOY_IMAGE" runtime-indexes --apply
}

stage_content_candidate() {
    ! content_release_skipped "content candidate" || return 0
    if [ "$DEPLOY_ENV" = production ]; then
        deploy_step "Prepare content release $CONTENT_RELEASE_ID" \
            release_cli "$ENGINE_ROOT" source-release workspace "$CONTENT_RELEASE_ID" \
            --private-release "$RELEASE_ID" --source cyberia-content
    else
        deploy_step "Prepare content release $CONTENT_RELEASE_ID" \
            engine_shell \
            "cd $ENGINE_ROOT && node bin/cyberia content release prepare $CONTENT_RELEASE_ID --channel $CYBERIA_SOURCE_CHANNEL"
    fi
    JOB_STEP=content.candidate deploy_step "Build content release $CONTENT_RELEASE_ID" \
        content_release_job "$CONTENT_RELEASE_ID" "$DEPLOY_IMAGE" \
        build "$CONTENT_RELEASE_ID" --from source ${CONTENT_INSTANCES:+--instances "$CONTENT_INSTANCES"}
    deploy_step "No live change the promotion stops serving" \
        content_release_job "content-release-live-changes" "$DEPLOY_IMAGE" live-changes "${DISCARD_FLAGS[@]}" || {
        echo "$RUN_QUIET_NODE_TAG Capture a baseline with \`cyberia content baseline capture\`, export it on a development host with \`cyberia content source export-live\`, commit it to cyberia-content, then deploy again; or set DISCARD_LIVE_CHANGES to the active release id, or to active, and say why in DISCARD_REASON" >&2
        exit 1
    }
}

# ── Stage E — Application rollout ──────────────────────────────────────────────────────

stage_rollout() {
    local sync_flags=""
    [ "$DEPLOY_START" = sync ] || sync_flags="--$DEPLOY_START"
    # The production image or the bundle carries the SSR views: the host renders none again.
    if [ "$DEPLOY_ENV" = production ] || [ "$BUNDLE_MODE" = 1 ]; then sync_flags="$sync_flags --skip-full-build"; fi
    # The pod command, its image digest, ConfigMap and Secret come from the descriptor; the pod clones nothing. The
    # rollout records its states in the descriptor: applied with both colours, ready when each pod matches it, promoted.
    group_step engine.candidate-ready begin
    RELEASE_STATE=switched
    deploy_step "Sync $DEPLOY_ID cluster" \
        engine_shell \
        "cd $ENGINE_ROOT && node bin run sync \
          --deploy-id $DEPLOY_ID \
          --deployment $DEPLOYMENT_ID \
          ${REPLICAS:+--replicas $REPLICAS} \
          $ROUTING_FLAGS \
          --deploy-id-cron-jobs none \
          --ssh-key-path ${DEPLOY_SSH_KEY_PATH} \
          --image-pull-policy $IMAGE_PULL_POLICY \
          ${sync_flags}"
}

# ── Stage F — Readiness ───────────────────────────────────────────────────────────────────
stage_readiness() {
    deploy_step "Engine API ready" \
        wait_for_http "$CYBERIA_API_ORIGIN/$ENGINE_API_PATH/cyberia-instance?limit=1" "$READINESS_TIMEOUT"
    deploy_step "Object Layer authority ready" \
        wait_for_http "$OBJECT_LAYER_API_ORIGIN/$ENGINE_API_PATH/object-layer?limit=1" "$READINESS_TIMEOUT"
    if [ "$BUNDLE_MODE" = "1" ]; then
        deploy_step "Client bundle served" wait_for_client_bundle "$CLIENT_BUNDLE" "$READINESS_TIMEOUT"
    fi
    group_step engine.candidate-ready done
}

# ── Stage G — Promotion ───────────────────────────────────────────────────────────────────
stage_promotion() {
    if content_release_skipped "content promotion"; then
        [ -z "$CONTENT_RELEASE_ID" ] || deploy_step "Runtime still serves $CONTENT_RELEASE_ID" \
            wait_for_content_release "$CYBERIA_API_ORIGIN/$ENGINE_API_PATH" "$CONTENT_RELEASE_ID" "$READINESS_TIMEOUT"
    else
        PREVIOUS_RELEASE="$(served_content_release "$CYBERIA_API_ORIGIN/$ENGINE_API_PATH")"
        deploy_step "Record $DEPLOYMENT_ID content release before promotion" \
            deployment record --previous-content-release "'$PREVIOUS_RELEASE'"
        RELEASE_STATE=promoting
        JOB_STEP=content.promoted deploy_step "Promote content release $CONTENT_RELEASE_ID" \
            content_release_job "content-release-promote" "$DEPLOY_IMAGE" promote \
            "$CONTENT_RELEASE_ID" "${DISCARD_FLAGS[@]}"
        deploy_step "Runtime serves $CONTENT_RELEASE_ID" \
            wait_for_content_release "$CYBERIA_API_ORIGIN/$ENGINE_API_PATH" "$CONTENT_RELEASE_ID" "$READINESS_TIMEOUT"
    fi
    if [ "$SERVER_SERVED" = 1 ]; then
        deploy_step "Cyberia server ready" \
            wait_for_http "$CYBERIA_SERVER_ORIGIN/api/v1/health/ready" "$READINESS_TIMEOUT"
    fi
    RELEASE_STATE=committed
    group_step engine.verified begin
    deploy_step "Record $DEPLOYMENT_ID verified" deployment record --state verified
    group_step engine.verified done
    ! content_release_skipped "content release prune" || return 0
    deploy_step "Prune content releases" \
        content_release_job "content-release-prune" "$DEPLOY_IMAGE" prune --keep "$CONTENT_RELEASES_KEEP"
    deploy_step "Prune the release store" \
        engine_shell "cd $ENGINE_ROOT && node bin source-release prune $CONTENT_RELEASE_ID"
}

# Keeps the bundles both colours restore, this deploy's among them, and the newest published ones.
stage_bundle_retention() {
    [ "$BUNDLE_MODE" = "1" ] || return 0
    local keep
    keep="$(deployed_client_bundles)"
    deploy_step "Prune client bundles" \
        engine_shell \
        "cd $ENGINE_ROOT && node bin pwa bundle prune --deploy-id $DEPLOY_ID --bundle ${CLIENT_BUNDLE}${keep:+,$keep}"
}

# ── Finish ────────────────────────────────────────────────────────────────────────────────
#
# The exit of a planned deploy records its end in the descriptor. A failure before the rollout leaves the serving
# colour as it was. A failure after the rollout and before the release commits restores what served before it.
finish_deployment() {
    local status=$?
    trap - EXIT
    if [ "$status" -ne 0 ] && [ -n "$GROUP_STEP_OPEN" ]; then
        group_step "$GROUP_STEP_OPEN" failed "exit $status" || true
    fi
    if [ "$status" -ne 0 ] && [ -n "$DEPLOYMENT_ID" ]; then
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
    exit "$status"
}

# Records a state of the rollback while the descriptor is open: a rollout that stopped before its promotion closed it.
#
# Usage: record_rollback <state> [record options...]
record_rollback() {
    case "$(deployment show --field state | tail -n 1)" in
        promoted | rollback-started | rollback-failed | recovery-required) deployment record --state "$@" || true ;;
    esac
}

# Restores the content release, when this deploy's release became the active one, then the colour. The previous
# colour's pods still run the previous deployment's image, ConfigMap and Secret; its descriptor verifies them. With no
# previous colour there is no route to restore: the descriptor waits for an operator.
#
# Usage: revert_release <exit-status>
revert_release() {
    local failed=0
    [ -z "$PREVIOUS_COLOUR" ] || record_rollback rollback-started --error "'exit $1 during $RELEASE_STATE'"
    if [ "$RELEASE_STATE" = promoting ] && [ -n "$PREVIOUS_RELEASE" ] &&
        [ "$PREVIOUS_RELEASE" != "$CONTENT_RELEASE_ID" ]; then
        deploy_step "Roll back content release $CONTENT_RELEASE_ID" \
            content_release_job "content-release-rollback" "$DEPLOY_IMAGE" rollback --from "$CONTENT_RELEASE_ID" \
            || { failed=1; echo "Content rollback failed: run deploy/$DEPLOY_ID/content-release.sh rollback" >&2; }
    fi
    # The promotion verifies the pods of the previous deployment and closes the rollout that stopped. It changes no
    # route when the previous colour serves and no operation stopped.
    if [ -z "$PREVIOUS_COLOUR" ]; then
        echo "No colour served before $DEPLOYMENT_ID: its colour stays as it is, and an operator closes the record" >&2
        deployment recover || true
        return 0
    fi
    deploy_step "Route $DEPLOY_ID back to $PREVIOUS_COLOUR" \
        engine_shell \
        "cd $ENGINE_ROOT && node bin run promote --deployment $DEPLOYMENT_ID --rollback --recover $ROUTING_FLAGS" \
        || { failed=1; echo "Traffic revert failed: route $DEPLOY_ID to $PREVIOUS_COLOUR by hand" >&2; }
    if [ "$failed" = 0 ]; then
        record_rollback rolled-back
    else
        record_rollback rollback-failed
    fi
}

# Closes the deployment RECOVER_DEPLOYMENT names after its run stopped: `deployment recover` records it failed, or
# records `rollback-started` and prints the rollback inputs, which revert_release then restores.
recover_deployment() {
    local key value output
    DEPLOYMENT_ID="$RECOVER_DEPLOYMENT"
    output="$(deployment recover)"
    while IFS='=' read -r key value; do
        case "$key" in
            PREVIOUS_COLOUR | RELEASE_STATE | CONTENT_RELEASE_ID | PREVIOUS_RELEASE | DEPLOY_IMAGE)
                printf -v "$key" '%s' "$value"
                ;;
        esac
    done <<<"$output"
    if [ -n "$RELEASE_STATE" ]; then revert_release "recovered"; fi
}

main() {
    if [ -n "$RECOVER_DEPLOYMENT" ]; then
        deploy_start "Recovering deployment $RECOVER_DEPLOYMENT"
        cluster_placement
        recover_deployment
        return 0
    fi
    require_bundle_mode
    require_discard_reason
    require_content_for_discard
    deploy_start "Starting remote sync and deploy"
    stage_sources
    # Read once: every later stage and its subshells take the placement of this shell.
    cluster_placement
    require_deploy_state "--$DEPLOY_START"
    if [ -z "$ENGINE_FIRST" ]; then
        if engine_first "$DEPLOY_START"; then ENGINE_FIRST=1; else ENGINE_FIRST=0; fi
    fi
    # A release installs nothing: the control host installed its dependencies when it moved onto the release.
    [ "$DEPLOY_ENV" = production ] || stage_install
    trap finish_deployment EXIT
    stage_plan
    stage_build
    stage_configuration
    stage_runtime_indexes
    PREVIOUS_COLOUR="$(serving_colour || true)"
    if curl -fsS -o /dev/null --max-time 10 "$CYBERIA_SERVER_ORIGIN/api/v1/health/ready"; then SERVER_SERVED=1; fi
    if [ "$ENGINE_FIRST" = 1 ]; then
        stage_rollout
        stage_readiness
        stage_content_candidate
    else
        stage_content_candidate
        stage_rollout
        stage_readiness
    fi
    stage_promotion
    stage_bundle_retention
}

main "$@"
