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
# The source channel of every repository the deploy fetches: `public`, or `private` for the private
# mirrors. A private release is the same production release.
CYBERIA_SOURCE_CHANNEL="${CYBERIA_SOURCE_CHANNEL:-private}"
# The control plane: the canonical engine checkout at ENGINE_ROOT, at the commit the operator approved. The deploy runs
# it and never replaces it. The workload source the image builds from is the private source channel, at the exact
# commit the descriptor resolves; it was generated from this control-plane commit. A pod reads only the immutable
# ConfigMap and Secret of its deployment descriptor.
CONTROL_PLANE_COMMIT="${CONTROL_PLANE_COMMIT:-}"
# The instances the deployment descriptor names.
DEPLOY_INSTANCES="${DEPLOY_INSTANCES:-mmo-server,mmo-client}"
# The release group this run belongs to (`node bin deployment group-plan`): it records each step and refuses a step
# whose dependencies are not done. release-group.sh beside this script plans it and runs the components in order.
RELEASE_GROUP="${RELEASE_GROUP:-}"
# The step of the release group this run began and did not end: a failure records it failed.
GROUP_STEP_OPEN=""

# Bundle mode: the host builds the client once, TypeDoc included, and publishes one immutable
# bundle; every pod restores that exact bundle and never compiles the client. A production deploy
# runs only in bundle mode. BUNDLE_MODE=0 has a development pod build from source.
BUNDLE_MODE="${BUNDLE_MODE:-1}"
BUNDLE_SPLIT="${BUNDLE_SPLIT:-8}"
# The control-plane commit the bundle builds from, and the workload source commit the image builds from.
ENGINE_REVISION=""
WORKLOAD_REVISION=""
# The image is built here and exists only in the node runtimes: it is never pulled.
IMAGE_PULL_POLICY=Never
# The bundle the host publishes: the reference every pod of this deploy restores.
CLIENT_BUNDLE=""
# The deployment descriptor of this run, and the colour it deploys.
DEPLOYMENT_ID=""
CANDIDATE_COLOUR=""

# The instances a content release carries: every world the deploy topology serves, unless
# CONTENT_INSTANCES names others. The release id: the engine version and commit and the locked
# content revision, whatever channel they came from, so a rerun resumes the same release and new
# content makes a new one. CONTENT_RELEASE_ID overrides it.
CONTENT_INSTANCES="${CONTENT_INSTANCES:-}"
CONTENT_RELEASE_ID="${CONTENT_RELEASE_ID:-}"
# Releases kept beyond the protected ones: building, validated, active and the rollback target.
CONTENT_RELEASES_KEEP="${CONTENT_RELEASES_KEEP:-2}"
# Set SKIP_CONTENT_RELEASE=1 to deploy the runtimes only: no content candidate, no promotion.
# The new pod serves the release that is already active.
SKIP_CONTENT_RELEASE="${SKIP_CONTENT_RELEASE:-0}"
# Live changes of the active release that its build does not hold stop the deploy before the
# rollout. Export them to cyberia-content first, or name that active release in DISCARD_LIVE_CHANGES
# (`active` reads it from the engine) and say why in DISCARD_REASON to stop serving them; the release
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
    sudo -n -- /bin/bash -lc "cd $ENGINE_ROOT && node -p \"require('./package.json').version\"" | tr -d '\n'
}

engine_commit() {
    sudo -n -- /bin/bash -lc "cd $ENGINE_ROOT && git rev-parse HEAD" | tr -d '\n'
}

# One operation on the deployment descriptor of this run.
#
# Usage: deployment <operation> [args...]
deployment() {
    local operation="$1"
    shift
    sudo -n -- /bin/bash -lc "cd $ENGINE_ROOT && node bin deployment $operation $DEPLOYMENT_ID $*"
}

# One step of the release group of this run, when there is one: begin, done or failed.
#
# Usage: group_step <step> <begin|done|failed> [error]
group_step() {
    [ -n "$RELEASE_GROUP" ] || return 0
    sudo -n -- /bin/bash -lc "cd $ENGINE_ROOT && node bin deployment group-step $RELEASE_GROUP --step $1 --$2 \
      ${3:+--error \"$3\"}"
    case "$2" in
        begin) GROUP_STEP_OPEN="$1" ;;
        *) GROUP_STEP_OPEN="" ;;
    esac
}

# Refuses a release group with no content release: its steps depend on the content candidate.
require_group_content() {
    if [ -n "$RELEASE_GROUP" ] && [ "$SKIP_CONTENT_RELEASE" = 1 ]; then
        echo "RELEASE_GROUP=$RELEASE_GROUP needs the content release: unset SKIP_CONTENT_RELEASE" >&2
        exit 1
    fi
}

# Refuses a production deploy whose pods would build the client from source.
require_bundle_mode() {
    if [ "$DEPLOY_ENV" = production ] && [ "$BUNDLE_MODE" != 1 ]; then
        echo "BUNDLE_MODE=$BUNDLE_MODE: a production pod never builds the client; deploy with BUNDLE_MODE=1" >&2
        exit 1
    fi
}

# ── Stage A — Source synchronization ─────────────────────────────────────────────────────
#
# Every product repository from the same channel: the deployment at its branch tip, and every other
# one at the exact revision the deployment lock pins.
stage_sources() {
    prepare_control_plane "$ENGINE_ROOT" "$CONTROL_PLANE_COMMIT" "$DEPLOY_ID"
    sync_release_sources "$CYBERIA_SOURCE_CHANNEL"
}

# ── Plan — The deployment descriptor ──────────────────────────────────────────────────────
#
# The descriptor is written before any production change and records every later stage. Resolving it
# reads the exact engine, engine-private and product commits, and refuses an engine checkout with changes.
stage_plan() {
    DEPLOYMENT_ID="$(sudo -n -- /bin/bash -lc "cd $ENGINE_ROOT && node bin deployment plan $DEPLOY_ID \
      --env $DEPLOY_ENV --channel $CYBERIA_SOURCE_CHANNEL --instances $DEPLOY_INSTANCES \
      ${RELEASE_GROUP:+--group $RELEASE_GROUP} \
      ${UNDERPOST_NODES_WORKLOADS:+--nodes '${UNDERPOST_NODES_WORKLOADS// /,}'}" | tail -n 1)"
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
        sudo -n -- /bin/bash -lc "cd $ENGINE_ROOT && node bin package $DEPLOY_ID --install"
    deploy_step "Clean build artifacts" \
        sudo -n -- /bin/bash -lc "cd $ENGINE_ROOT && node bin discard $ENGINE_ROOT $ENGINE_ROOT/engine-private --root --force"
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
    local content_revision
    content_revision="$(checkout_revision cyberia-content)"
    CONTENT_RELEASE_ID="${CONTENT_RELEASE_ID:-v${version}-${ENGINE_REVISION:0:7}-${content_revision:0:8}}"
    CONTENT_RELEASE_ID="$(printf '%s' "$CONTENT_RELEASE_ID" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9-' '-')"
    ENGINE_API_PATH="$(engine_api_path)"
    CYBERIA_API_ORIGIN="$(engine_api_origin)"
    echo "$RUN_QUIET_NODE_TAG image=$DEPLOY_IMAGE workload=$WORKLOAD_REVISION release=$CONTENT_RELEASE_ID engine=$ENGINE_REVISION"
}

# ── Stage C — Configuration ───────────────────────────────────────────────────────────────
stage_configuration() {
    CLUSTER_CHANGED=1
    deploy_step "Load $DEPLOY_ID $DEPLOY_ENV environment" \
        sudo -n -- /bin/bash -lc \
        "cd $ENGINE_ROOT && node bin app load --env $DEPLOY_ENV --args deploy-id=$DEPLOY_ID"
    deploy_step "Validate $DEPLOY_ID domain configuration" \
        sudo -n -- /bin/bash -lc \
        "cd $ENGINE_ROOT && node bin/cyberia run-workflow validate-domains --env $DEPLOY_ENV"
    # The code graphs are release preparation: the pinned checkouts already carry them.
    deploy_step "Build the game checkouts" \
        sudo -n -- /bin/bash -lc "cd $ENGINE_ROOT && node bin/cyberia release build cyberia-server cyberia-client --no-graphify"

    # Follows the game build: the client renders from the conf.ssr.json that build reads, so a
    # bundle built before it would ship the previous SSR views. A build, TypeDoc, check or upload
    # that fails stops the deploy here, before any pod starts.
    if [ "$BUNDLE_MODE" = "1" ]; then
        # The public website lists the worlds of the content artifact the lock pins.
        deploy_step "Build the locked content artifact" build_locked_content_artifact
        deploy_step "Build and publish $DEPLOY_ID client bundle" \
            sudo -n -- /bin/bash -lc \
            "cd $ENGINE_ROOT && node bin pwa bundle push --deploy-id $DEPLOY_ID --split $BUNDLE_SPLIT --release $CONTENT_RELEASE_ID --image '$DEPLOY_IMAGE'"
        CLIENT_BUNDLE="$(client_bundle_reference)"
        echo "$RUN_QUIET_NODE_TAG client-bundle=$CLIENT_BUNDLE"
    fi
    deploy_step "Record $DEPLOYMENT_ID artifacts" \
        deployment record ${CLIENT_BUNDLE:+--bundle "'$CLIENT_BUNDLE'"} --content-release "$CONTENT_RELEASE_ID"

    # The configuration repository at its exact head and the sealed environments at the resolved engine-private
    # commit become one immutable ConfigMap, one immutable Secret and the immutable data-release Secret of the Release
    # Jobs. Nothing is written to GitHub.
    group_step engine.configured begin
    deploy_step "Materialize $DEPLOYMENT_ID configuration" deployment configure
    group_step engine.configured done
}

# The bundle `pwa bundle push` published, as the deployment conf names it.
client_bundle_reference() {
    sudo -n -- /bin/bash -lc "cd $ENGINE_ROOT && node -p \"require('./engine-private/conf/$DEPLOY_ID/client-bundle.json').reference\"" | tr -d '\n'
}

# Whether the content release stages are off. Prints the reason to the log.
content_release_skipped() {
    [ "$SKIP_CONTENT_RELEASE" = "1" ] || return 1
    echo "$RUN_QUIET_NODE_TAG SKIP_CONTENT_RELEASE=1: $1 skipped"
}

# A discard says why in one argument the promotion passes quoted: no quote, $, backtick or backslash.
require_discard_reason() {
    [ -n "$DISCARD_LIVE_CHANGES" ] || return 0
    case "$DISCARD_REASON" in
    "" | *[\"\'\$\`\\]*)
        echo "$RUN_QUIET_NODE_TAG DISCARD_LIVE_CHANGES needs DISCARD_REASON: why the live changes stop serving, without quotes, \$, backticks or backslashes" >&2
        exit 1
        ;;
    esac
}

# The flags that let a promotion stop serving the live changes of the active release DISCARD_LIVE_CHANGES names.
discard_flags() {
    [ -z "$DISCARD_LIVE_CHANGES" ] ||
        printf '%s' "--discard-live-changes $DISCARD_LIVE_CHANGES --discard-reason \"$DISCARD_REASON\""
}

# Replaces DISCARD_LIVE_CHANGES=active with the id of the release the engine serves, once for the
# check and the promotion. With no active release there is nothing to discard.
resolve_discard_release() {
    [ "$DISCARD_LIVE_CHANGES" = active ] || return 0
    DISCARD_LIVE_CHANGES="$(served_content_release "$CYBERIA_API_ORIGIN/$ENGINE_API_PATH")"
    echo "$RUN_QUIET_NODE_TAG DISCARD_LIVE_CHANGES=active: ${DISCARD_LIVE_CHANGES:-no active release}"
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
        release_job "runtime-indexes" "$DEPLOY_IMAGE" "node bin/cyberia runtime-indexes --apply"
}

stage_content_candidate() {
    ! content_release_skipped "content candidate" || return 0
    deploy_step "Prepare content release $CONTENT_RELEASE_ID" \
        sudo -n -- /bin/bash -lc \
        "cd $ENGINE_ROOT && node bin/cyberia content release prepare $CONTENT_RELEASE_ID --channel $CYBERIA_SOURCE_CHANNEL"
    JOB_STEP=content.candidate deploy_step "Build content release $CONTENT_RELEASE_ID" \
        content_release_job "$CONTENT_RELEASE_ID" "$DEPLOY_IMAGE" \
        build "$CONTENT_RELEASE_ID" --from source ${CONTENT_INSTANCES:+--instances "$CONTENT_INSTANCES"}
    resolve_discard_release
    deploy_step "No live change the promotion stops serving" \
        content_release_job "content-release-live-changes" "$DEPLOY_IMAGE" live-changes $(discard_flags) || {
        echo "$RUN_QUIET_NODE_TAG Capture a baseline with \`node bin/cyberia content baseline capture\`, export it on a development host with \`node bin/cyberia content source export-live\`, commit it to cyberia-content, then deploy again; or set DISCARD_LIVE_CHANGES to the active release id, or to active, and say why in DISCARD_REASON" >&2
        exit 1
    }
}

# ── Stage E — Application rollout ──────────────────────────────────────────────────────

stage_rollout() {
    local sync_flags=""
    # The bundle carries the SSR views: the host renders none again.
    [ "$BUNDLE_MODE" = "1" ] && sync_flags="--skip-full-build"
    # The pod command, its image digest, ConfigMap and Secret come from the descriptor; the pod clones nothing.
    group_step engine.candidate-ready begin
    deploy_step "Record $DEPLOYMENT_ID rollout" \
        deployment record --state applied --colour "$CANDIDATE_COLOUR" ${PREVIOUS_COLOUR:+--previous-colour "$PREVIOUS_COLOUR"}
    RELEASE_STATE=switched
    deploy_step "Sync $DEPLOY_ID cluster" \
        sudo -n -- /bin/bash -lc \
        "cd $ENGINE_ROOT && node bin run sync \
          --deploy-id $DEPLOY_ID \
          --deployment $DEPLOYMENT_ID \
          ${REPLICAS:+--replicas $REPLICAS} \
          $ROUTING_FLAGS \
          --deploy-id-cron-jobs none \
          --ssh-key-path ${DEPLOY_SSH_KEY_PATH} \
          --image-pull-policy $IMAGE_PULL_POLICY \
          ${sync_flags}"
    # Each pod of the colour runs the descriptor's image digest and mounts its ConfigMap and Secret.
    deploy_step "Verify $CANDIDATE_COLOUR pods of $DEPLOYMENT_ID" deployment verify --colour "$CANDIDATE_COLOUR"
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
        deploy_step "Record $DEPLOYMENT_ID promotion" deployment record --state promoted
        RELEASE_STATE=committed
        deploy_step "Record $DEPLOYMENT_ID verified" deployment record --state verified
        return 0
    fi
    PREVIOUS_RELEASE="$(served_content_release "$CYBERIA_API_ORIGIN/$ENGINE_API_PATH")"
    deploy_step "Record $DEPLOYMENT_ID content release before promotion" \
        deployment record --previous-content-release "'$PREVIOUS_RELEASE'"
    RELEASE_STATE=promoting
    JOB_STEP=content.promoted deploy_step "Promote content release $CONTENT_RELEASE_ID" \
        content_release_job "content-release-promote" "$DEPLOY_IMAGE" promote \
        "$CONTENT_RELEASE_ID" $(discard_flags)
    deploy_step "Runtime serves $CONTENT_RELEASE_ID" \
        wait_for_content_release "$CYBERIA_API_ORIGIN/$ENGINE_API_PATH" "$CONTENT_RELEASE_ID" "$READINESS_TIMEOUT"
    deploy_step "Cyberia server ready" \
        wait_for_http "$CYBERIA_SERVER_ORIGIN/api/v1/health/ready" "$READINESS_TIMEOUT"
    deploy_step "Record $DEPLOYMENT_ID promotion" deployment record --state promoted
    RELEASE_STATE=committed
    group_step engine.verified begin
    deploy_step "Record $DEPLOYMENT_ID verified" deployment record --state verified
    group_step engine.verified done
    deploy_step "Prune content releases" \
        content_release_job "content-release-prune" "$DEPLOY_IMAGE" prune --keep "$CONTENT_RELEASES_KEEP"
    deploy_step "Prune the release store" \
        sudo -n -- /bin/bash -lc "cd $ENGINE_ROOT && node bin source-release prune $CONTENT_RELEASE_ID"
}

# Keeps the bundles both colours restore, this deploy's among them, and the newest published ones.
stage_bundle_retention() {
    [ "$BUNDLE_MODE" = "1" ] || return 0
    local keep
    keep="$(deployed_client_bundles)"
    deploy_step "Prune client bundles" \
        sudo -n -- /bin/bash -lc \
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

# Restores the content release, when this deploy's release became the active one, then the colour. The previous
# colour's pods still run the previous deployment's image, ConfigMap and Secret; its descriptor verifies them.
#
# Usage: revert_release <exit-status>
revert_release() {
    local failed=0
    deployment record --state rollback-started --error "'exit $1 during $RELEASE_STATE'" || true
    if [ "$RELEASE_STATE" = promoting ] && [ "$PREVIOUS_RELEASE" != "$CONTENT_RELEASE_ID" ]; then
        deploy_step "Roll back content release $CONTENT_RELEASE_ID" \
            content_release_job "content-release-rollback" "$DEPLOY_IMAGE" rollback --from "$CONTENT_RELEASE_ID" \
            || { failed=1; echo "Content rollback failed: run deploy/$DEPLOY_ID/content-release.sh rollback" >&2; }
    fi
    # The promotion verifies the pods of the previous deployment and closes the rollout that stopped. It changes no
    # route when the previous colour serves and no operation stopped.
    if [ -n "$PREVIOUS_COLOUR" ]; then
        deploy_step "Route $DEPLOY_ID back to $PREVIOUS_COLOUR" \
            sudo -n -- /bin/bash -lc \
            "cd $ENGINE_ROOT && node bin run promote --deployment $DEPLOYMENT_ID --rollback --recover $ROUTING_FLAGS" \
            || { failed=1; echo "Traffic revert failed: route $DEPLOY_ID to $PREVIOUS_COLOUR by hand" >&2; }
    fi
    if [ "$failed" = 0 ]; then
        deployment record --state rolled-back || true
    else
        deployment record --state rollback-failed || true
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
            PREVIOUS_COLOUR | CANDIDATE_COLOUR | RELEASE_STATE | CONTENT_RELEASE_ID | PREVIOUS_RELEASE | \
                DEPLOY_IMAGE) printf -v "$key" '%s' "$value" ;;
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
    require_group_content
    deploy_start "Starting remote sync and deploy"
    stage_sources
    # Read once: every later stage and its subshells take the placement of this shell.
    cluster_placement
    require_deploy_state --sync
    stage_install
    trap finish_deployment EXIT
    stage_plan
    stage_build
    stage_configuration
    stage_runtime_indexes
    stage_content_candidate
    PREVIOUS_COLOUR="$(serving_colour || true)"
    # The colour run sync deploys: the one the traffic Service does not route to. The descriptor records it.
    if [ "$(live_colour || true)" = green ]; then CANDIDATE_COLOUR=blue; else CANDIDATE_COLOUR=green; fi
    stage_rollout
    stage_readiness
    stage_promotion
    stage_bundle_retention
}

main "$@"
