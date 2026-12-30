# Retired `run` experiments

## Question

Four runners of `underpost run` were laboratory experiments: `tf-vae-test`, `tf-gpu-test`, `gpu-env` and
`spark-template`. No script, workflow or test called them. Does each experiment stay possible without a runner?

## What was tried

Each runner was read at the last commit that held it, and its steps were written as commands of the present CLI.

### GPU cluster (`gpu-env`)

The runner reset the cluster of the host, then installed the dedicated GPU support. The reset is destructive: it
removes the cluster and its data.

```bash
node bin cluster --dev --reset --kubeadm            # destructive: removes the cluster of this host
node bin cluster --dev --dedicated-gpu --kubeadm
kubectl get pods --all-namespaces -o wide -w
```

### GPU smoke test (`tf-gpu-test`)

The runner replaced one ConfigMap and one Pod from a manifest of the CLI package.

```bash
kubectl delete configmap tf-gpu-test-script -n <namespace> --ignore-not-found
kubectl delete pod tf-gpu-test-pod -n <namespace> --ignore-not-found
kubectl apply -f packages/underpost-cli/manifests/deployment/tensorflow/tf-gpu-test.yaml -n <namespace>
```

### Convolutional VAE tutorial (`tf-vae-test`)

The runner started a TensorFlow Pod, converted the `cvae` notebook of `tensorflow/docs` to a script, copied a local
override of that script into the Pod, then copied the result images to `/home/dd/lab`. The Pod waited on a marker
file (`/await`) until the override was in place.

```bash
node bin run deploy-job --pod-name tf-vae-test --logs --args "\
pip install --upgrade nbconvert tensorflow-probability==0.23.0 imageio git+https://github.com/tensorflow/docs matplotlib 'numpy<1.25',\
mkdir -p /home/dd,\
cd /home/dd && git clone https://github.com/tensorflow/docs.git,\
cd /home/dd/docs && jupyter nbconvert --to python site/en/tutorials/generative/cvae.ipynb,\
touch /await && while [ -f /await ]; do sleep 1; done,\
cd /home/dd/docs && ipython site/en/tutorials/generative/cvae.py"

# When /await exists in the Pod: copy the override, then release the wait.
kubectl cp /home/dd/lab/src/cvae.py <namespace>/tf-vae-test:/home/dd/docs/site/en/tutorials/generative/cvae.py
kubectl exec -i tf-vae-test -n <namespace> -- rm -f /await

# When the run ends: copy the results.
kubectl cp <namespace>/tf-vae-test:/home/dd/docs/latent_space_plot.png /home/dd/lab/latent_space_plot.png
kubectl cp <namespace>/tf-vae-test:/home/dd/docs/image_at_epoch_0001.png /home/dd/lab/image_at_epoch_0001.png
```

`--args` splits on commas, so a script line holds no comma. `run deploy-job` gives the Pod the environment of the
host store: use `--dry-run` first to read the redacted manifest.

### Spark project template (`spark-template`)

The runner removed `/home/dd/spark-template`, made the project again from a Giter8 template and built it.

```bash
cd /home/dd
sbt new <github-user>/spark-template.g8 '--name=spark-template'
cd spark-template
git init && git add . && git commit -m "Base implementation"
bash ./replace_params.sh
bash ./build.sh
```

## Result

Each experiment runs with `kubectl`, `sbt` and two commands of the CLI (`cluster`, `run deploy-job`). No experiment
needs a runner. The four runners are removed from `packages/underpost-cli/src/cli/run.js`
([ADR 0027](../adr/0027-run-facade-cluster-bootstrap-and-generic-targets.md)).

## What is not covered

- No experiment was run again for this note: the host has no GPU cluster. The commands come from the source of the
  runners.
- The `tf-vae-test` runner opened the result images in Firefox and ended the process. The note leaves that step to
  the operator.
