# The deployment of one instance family of a workload, from its deployment descriptor: plan, resolve the locked product
# commit, build its image from a staged context, create the immutable Secret of each instance, roll the candidate
# colour out, promote, verify. A failure before the promotion leaves the live colour serving; a failure after it routes
# each instance back to its previous colour. With RELEASE_GROUP, the group records each step and refuses one whose
# dependencies are not done.
#
# Requires: DEPLOY_ID, DEPLOY_ENV, INSTANCE_ID, GROUP_COMPONENT, CYBERIA_SOURCE_CHANNEL, ENGINE_ROOT; RELEASE_ID in
# production. Optional: REPLICAS, RELEASE_GROUP, INSTANCE_HEALTH_URL, READINESS_TIMEOUT, DEPLOY_SSH_KEY_PATH,
# DEPLOY_START (`recover` closes a rollout of the family that stopped).

INSTANCE_DEPLOYMENT_ID=""
# The last stage this run started: resolved, built, configured, rollout, promotion or verified.
INSTANCE_STAGE=""
# The step of the release group this run began and did not end.
INSTANCE_GROUP_STEP=""

# One operation on the instance deployment descriptor of this run.
instance_deployment() {
    local operation="$1"
    shift
    engine_shell "cd $ENGINE_ROOT && node bin deployment $operation $INSTANCE_DEPLOYMENT_ID $*"
}

# One step of the release group, when there is one.
#
# Usage: instance_group_step <step suffix> <begin|done|failed> [error]
instance_group_step() {
    [ -n "${RELEASE_GROUP:-}" ] || return 0
    local step="$GROUP_COMPONENT.$1"
    [ "$1" = "${1#*.}" ] || step="$1"
    engine_shell "cd $ENGINE_ROOT && node bin deployment group-step $RELEASE_GROUP --step $step --$2 \
      ${3:+--error \"$3\"}"
    case "$2" in
        begin) INSTANCE_GROUP_STEP="$step" ;;
        *) INSTANCE_GROUP_STEP="" ;;
    esac
}

# Whether the descriptor names a colour of the family that a rollback returns to.
instance_has_previous() {
    instance_deployment show --field "rollout.instances.$INSTANCE_ID.previous" 2>/dev/null |
        tail -n 1 | grep -qxE 'blue|green'
}

# Routes each instance back to the previous colour of the descriptor and records the result.
instance_rollback() {
    instance_deployment record --state rollback-started --error "'exit $1 during $INSTANCE_STAGE'" || true
    if engine_shell "cd $ENGINE_ROOT && node bin run instance-promote \
          --deployment $INSTANCE_DEPLOYMENT_ID --rollback --recover"; then
        instance_deployment record --state rolled-back || true
    else
        echo "Instance rollback failed: route $DEPLOY_ID/$INSTANCE_ID to its previous colours by hand" >&2
        instance_deployment record --state rollback-failed || true
    fi
}

# The exit of an instance deployment records its end: the last change that did not happen, or the rollback.
finish_instance_deployment() {
    local status=$?
    trap - EXIT
    if [ "$status" -ne 0 ] && [ -n "$INSTANCE_GROUP_STEP" ]; then
        instance_group_step "$INSTANCE_GROUP_STEP" failed "exit $status" || true
    fi
    if [ "$status" -ne 0 ] && [ -n "$INSTANCE_DEPLOYMENT_ID" ]; then
        case "$INSTANCE_STAGE" in
            resolved)
                instance_deployment record --state failed-before-host-change \
                    --error "'exit $status before a host change'" || true ;;
            built)
                instance_deployment record --state failed-before-kubernetes-change \
                    --error "'exit $status before a Kubernetes change'" || true ;;
            configured)
                instance_deployment record --state failed-before-promotion \
                    --error "'exit $status before the rollout'" || true ;;
            rollout | promotion)
                case "$(instance_deployment show --field state | tail -n 1)" in
                    configured | applied | ready)
                        instance_deployment record --state failed-before-promotion \
                            --error "'exit $status before the promotion'" || true
                        ;;
                    *)
                        # With no previous colour there is no route to restore: the descriptor waits for an operator.
                        if instance_has_previous; then
                            instance_rollback "$status"
                        else
                            instance_deployment recover || true
                        fi
                        ;;
                esac
                ;;
        esac
    fi
    exit "$status"
}

deploy_instance_family() {
    local recover=""
    [ "${DEPLOY_START:-sync}" != recover ] || recover="--recover"
    trap finish_instance_deployment EXIT
    INSTANCE_DEPLOYMENT_ID="$(engine_shell "cd $ENGINE_ROOT && node bin deployment plan $DEPLOY_ID \
      --env $DEPLOY_ENV --channel $CYBERIA_SOURCE_CHANNEL --instance $INSTANCE_ID \
      ${RELEASE_GROUP:+--group $RELEASE_GROUP} ${RELEASE_ID:+--release $RELEASE_ID}" | tail -n 1)"
    case "$INSTANCE_DEPLOYMENT_ID" in
        dep-*) ;;
        *) echo "No deployment id: '$INSTANCE_DEPLOYMENT_ID'" >&2; exit 1 ;;
    esac
    echo "$RUN_QUIET_NODE_TAG deployment=$INSTANCE_DEPLOYMENT_ID"

    INSTANCE_STAGE=resolved
    instance_group_step resolved begin
    deploy_step "Resolve $INSTANCE_DEPLOYMENT_ID sources" instance_deployment record --state resolved
    instance_group_step resolved done

    instance_group_step built begin
    INSTANCE_STAGE=built
    deploy_step "Build and distribute the $INSTANCE_DEPLOYMENT_ID image" \
        instance_deployment build ${DEPLOY_SSH_KEY_PATH:+--ssh-key-path "$DEPLOY_SSH_KEY_PATH"}
    instance_group_step built done
    instance_group_step distributed begin
    instance_group_step distributed done

    instance_group_step configured begin
    INSTANCE_STAGE=configured
    deploy_step "Materialize $INSTANCE_DEPLOYMENT_ID Secrets" instance_deployment configure
    instance_group_step configured done

    # The candidate colour of each instance runs the image digest and reads the immutable Secret of the descriptor; the
    # live colour keeps serving until the promotion.
    instance_group_step candidate-ready begin
    INSTANCE_STAGE=rollout
    deploy_step "Roll out $DEPLOY_ID $INSTANCE_ID from $INSTANCE_DEPLOYMENT_ID" \
        engine_shell "cd $ENGINE_ROOT && node bin run instance \
          --kubeadm \
          ${REPLICAS:+--replicas $REPLICAS} \
          --deployment $INSTANCE_DEPLOYMENT_ID \
          --image-pull-policy IfNotPresent \
          ${DEPLOY_SSH_KEY_PATH:+--ssh-key-path $DEPLOY_SSH_KEY_PATH} \
          --deploy-id $DEPLOY_ID \
          --instance-id $INSTANCE_ID \
          $recover"
    instance_group_step candidate-ready done

    instance_group_step promoted begin
    INSTANCE_STAGE=promotion
    deploy_step "Promote $DEPLOY_ID $INSTANCE_ID" \
        engine_shell "cd $ENGINE_ROOT && node bin run instance-promote \
          --deployment $INSTANCE_DEPLOYMENT_ID"
    instance_group_step promoted done

    [ -z "${INSTANCE_HEALTH_URL:-}" ] ||
        deploy_step "$DEPLOY_ID $INSTANCE_ID ready" wait_for_http "$INSTANCE_HEALTH_URL" "${READINESS_TIMEOUT:-300}"
    instance_group_step verified begin
    deploy_step "Record $INSTANCE_DEPLOYMENT_ID verified" instance_deployment record --state verified
    INSTANCE_STAGE=verified
    instance_group_step verified done
}
