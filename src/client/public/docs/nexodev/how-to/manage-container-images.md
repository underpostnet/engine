# Image Management Guide

## Overview

The Underpost Image CLI provides comprehensive Docker/Podman image management for Kubernetes deployments. This guide covers building custom images, pulling base images from Docker Hub, loading images into different cluster types (Kind, Kubeadm, K3s), and managing container images across your Kubernetes infrastructure.

## Table of Contents

- [Quick Start](#quick-start)
- [Command Syntax](#command-syntax)
- [Options Reference](#options-reference)
- [Building Images](#building-images)
- [Pulling Base Images](#pulling-base-images)
- [Docker Hub Integration](#docker-hub-integration)
- [Managing Images](#managing-images)
- [Cluster Types](#cluster-types)
- [Best Practices](#best-practices)
- [Troubleshooting](#troubleshooting)

---

## Quick Start

### Build and Load Image to Kind Cluster

```bash
# Build image and load into Kind cluster
node bin image --build --kind --path ./my-app --image-name my-app:1.0
```

### List Loaded Images

```bash
# List images in Kind cluster
node bin image --ls --kind

# List images in K3s cluster
node bin image --ls --k3s

# List the images the pod specifications name
node bin image --ls --spec
```

### Pull and Load Docker Hub Image

```bash
# Pull underpost image to Kind cluster
node bin image --pull-dockerhub underpost --kind

# Pull specific version
node bin image --pull-dockerhub nginx:1.21 --kubeadm
```

---

## Command Syntax

```bash
node bin image [options]
```

---

## Options Reference

### Core Operations

| Option                     | Description                            | Example                         |
| -------------------------- | -------------------------------------- | ------------------------------- |
| `--build`                  | Build Docker image using Podman        | `--build`                       |
| `--ls`                     | List available images in cluster       | `--ls`                          |
| `--rm <image-id>`          | Remove specified image                 | `--rm my-app:1.0`               |
| `--pull-base`              | Ensure the baseline images on the host | `--pull-base`                   |
| `--pull-dockerhub <image>` | Pull image from Docker Hub             | `--pull-dockerhub nginx:latest` |

### Build Options

| Option                     | Description                       | Example                             |
| -------------------------- | --------------------------------- | ----------------------------------- |
| `--path [path]`            | Path to Dockerfile directory      | `--path ./my-app`                   |
| `--image-name [name]`      | Custom name for the image         | `--image-name my-app:1.0`           |
| `--image-out-path [path]`  | Output path for tar archive       | `--image-out-path ./images`         |
| `--dockerfile-name [name]` | Custom Dockerfile name            | `--dockerfile-name Dockerfile.prod` |
| `--podman-save`            | Save image as tar archive         | `--podman-save`                     |
| `--reset`                  | Build without cache (fresh build) | `--reset`                           |

### Cluster Type Selection

| Option      | Description            | Example     |
| ----------- | ---------------------- | ----------- |
| `--kind`    | Target Kind cluster    | `--kind`    |
| `--kubeadm` | Target Kubeadm cluster | `--kubeadm` |
| `--k3s`     | Target K3s cluster     | `--k3s`     |

### Additional Options

| Option               | Description                                  | Example                     |
| -------------------- | -------------------------------------------- | --------------------------- |
| `--namespace <name>` | Kubernetes namespace (default: "default")    | `--namespace production`    |
| `--nodes <names>`    | Kubernetes nodes to act on, by node identity | `--nodes worker-1,worker-2` |
| `--spec`             | Show detailed image specifications           | `--spec`                    |
| `--dev`              | Use development mode                         | `--dev`                     |

---

## Building Images

### Basic Build

Build a Docker image from the current directory:

```bash
node bin image --build --path . --image-name my-app:latest
```

### Build and Save as Tar

Build and export the image as a tar archive:

```bash
node bin image --build --podman-save --path ./app --image-name my-app:1.0 --image-out-path ./exports
```

This creates `./exports/my-app_1.0.tar`.

### Build and Load to Kind Cluster

Build and automatically load into Kind cluster:

```bash
node bin image --build --kind --path ./my-app --image-name my-app:latest
```

### Build and Load to Kubeadm Cluster

Build and load into Kubeadm cluster:

```bash
node bin image --build --kubeadm --podman-save --path ./my-app --image-name my-app:1.0
```

### Build and Load to K3s Cluster

Build and load into K3s cluster:

```bash
node bin image --build --k3s --podman-save --path ./my-app --image-name my-app:1.0
```

### Custom Dockerfile

Use a custom-named Dockerfile:

```bash
node bin image --build --dockerfile-name Dockerfile.production --path ./app --image-name my-app:prod
```

### No-Cache Build

Force a fresh build without using cache:

```bash
node bin image --build --reset --path ./my-app --image-name my-app:latest
```

---

## Pulling Base Images

### Base Image Guard

Every `image --build` makes its base images available on the host before the build. The set is the
project baseline, `rockylinux/rockylinux:9`, and each `FROM` image of the Dockerfile, once each.
Podman pulls only an image it does not hold. The build runs with `--pull=never`, so the guard also tags
each pulled image under the short name the Dockerfile writes. A private-channel container release
builds through the same guard.

`--pull-base` runs the guard for the baseline only:

```bash
# Ensure the baseline on the host
node bin image --pull-base

# Build an image from a context and load it into Kind
node bin image --build --kind --path /custom/path
```

---

## Docker Hub Integration

### Pull Official Underpost Image

Pull the official Underpost engine image:

```bash
# Pull latest version to Kind
node bin image --pull-dockerhub underpost --kind

# Pull to Kubeadm
node bin image --pull-dockerhub underpost --kubeadm

# Pull to K3s
node bin image --pull-dockerhub underpost --k3s
```

### Pull Any Docker Hub Image

Pull any public Docker Hub image:

```bash
# Pull nginx
node bin image --pull-dockerhub nginx:1.21 --kind

# Pull redis
node bin image --pull-dockerhub redis:alpine --kubeadm

# Pull custom image
node bin image --pull-dockerhub myorg/myimage:v1.0 --k3s
```

---

## Managing Images

### List Images

`--ls` prints one line for each image tag a node runtime holds: `NODE`, `IMAGE`, `TAG`, `ID`, `SIZE`, `STATE` and the
`PODS` that use it. The cluster flag selects the runtime, and the output is the same for each one:

```bash
node bin image --ls --kind
node bin image --ls --kubeadm
node bin image --ls --k3s
```

| State      | Meaning                                      |
| ---------- | -------------------------------------------- |
| `active`   | A container uses the image, running or not   |
| `pinned`   | The runtime itself needs it, such as `pause` |
| `inactive` | Nothing on the node uses it                  |

`--active` selects the images in use, pinned ones included. `--inactive` selects the other ones. Without them, the
list holds every image.

### Read the List from a Script

The default output is plain text, and no column is ever empty. Log lines go to stderr. `--field` prints only the named
fields: raw values, separated by tabs, each distinct line once and with no head. `size` is then in bytes, and `digest`
is available too.

```bash
# The ids of the images nothing uses
node bin image --ls --kubeadm --inactive --field id

# The largest images first
node bin image --ls --kubeadm --field size,image,tag | sort -rn | head

# One command for each image
node bin image --ls --kubeadm --inactive --field node,id | while read -r node id; do echo "$node $id"; done
```

`--json` prints one JSON document, and `--table` a bordered table for a person.

### Remove Unused Images

`--prune` removes the images nothing uses, one at a time, and prints a `RESULT` for each: `removed`, `kept` or
`failed`, with the `REASON`. `--dry-run` changes nothing and prints `removable`. A failed removal does not stop the
other ones, and the command then exits 1.

```bash
node bin image --prune --kubeadm --dry-run
node bin image --prune --kubeadm
```

It always keeps:

- an image a container uses, also one that starts during the prune, and a pinned image;
- the default image of the workloads and the CronJobs: a CronJob has no container between two runs;
- each `localhost/` image, because no registry gives it back.

`--include-local` removes the unused `localhost/` images too, except the ones a private release can still need. Those
carry a release id as tag, and for each repository the prune keeps:

| `REASON`           | Kept images                                                                          |
| ------------------ | ------------------------------------------------------------------------------------ |
| `incoming release` | Each release after the newest one in use; the newest release when the node uses none |
| `rollback release` | The release before it                                                                |

So a prune between the transfer and the cutover, or before a rollback, removes none of the images that step needs. To
remove one of them, name it: `image --rm <id>`.

A workload with no pod, such as one scaled to zero, does not protect its image: the node pulls it again at the next
start.

### List the Images of the Pod Specifications

`--spec` reads the cluster and not the nodes: one line for each image a pod names, init containers included.

```bash
node bin image --ls --spec --field image
```

### Act on Specific Nodes

`--nodes` names the Kubernetes nodes that `--ls`, `--prune`, `--rm`, `--pull-dockerhub`, `--digest`, `--release` and
`--import-tar` act on. Each node is reached through its node identity in `engine-private/deploy/nodes`:
its WireGuard peer over SSH, or this host when the peer is this machine. Without `--nodes`, the command
acts on this host, or on `kind-worker` with `--kind`.

A service key, such as the fleet-sync key of the root workstation, opens no shell. `--ls`, `--prune` and `--rm` then
run as signed requests, and the node must hold the same CLI version. The other operations need a shell: they refuse
such a node and name the way that works.

```bash
# The images of a worker, as its own runtime reports them
node bin image --ls --kubeadm --nodes hp-envy-iso-ram-rocky9

# Several nodes at once; each row carries its NODE
node bin image --ls --kubeadm --nodes localhost.localdomain,hp-envy-iso-ram-rocky9

# What a prune of one worker removes
node bin image --prune --dry-run --kubeadm --nodes hp-envy-iso-ram-rocky9

# Remove an image from one worker
node bin image --rm my-app:1.0 --kubeadm --nodes hp-envy-iso-ram-rocky9
```

`--ssh-key-path` replaces the registered key of each peer. A deploy uses it to resolve the digest of its
image on the workload nodes, so the image lands where the pods run:

```bash
node bin image --digest underpost/engine-cyberia:v4.5.0 --nodes hp-envy-iso-ram-rocky9 --ssh-key-path <key>
```

A node that no record names as its `kubernetesNodeName` is refused with the command that links it:
`node bin namespace nodes identify <node record> --kubernetes-node <node>`.

### Act on the VMs of a Hypervisor

A K3s VM has no account and no node record: its hypervisor reads and prunes its runtime. The VM has the name of its
Kubernetes node, and the `NODE` column shows it. `wireguard --nodes` selects the hypervisor, and the options of `image`
select the VMs:

| Options of `image`                       | Selected VMs                                             |
| ---------------------------------------- | -------------------------------------------------------- |
| `--k3s`                                  | each VM of the hypervisor                                |
| `--k3s --nodes k3s-control`              | the named VMs, comma-separated                           |
| `--k3s --deploy-id dd-test`              | the VMs that run the pods of the deployment              |
| `--k3s --deploy-id dd-test --nodes <vm>` | the named VMs of that deployment; another one is refused |

```bash
node bin wireguard --nodes hp-envy-iso-ram-rocky9-0 --cmd 'image --ls --k3s'
node bin wireguard --nodes hp-envy-iso-ram-rocky9-0 \
  --cmd 'image --prune --include-local --keep-release none --k3s --nodes k3s-control --dry-run'
```

`--deploy-id` works for a kubeadm deployment too. It filters nodes, not images: a prune removes the unused images of every
deployment on those nodes.

A hypervisor holds no release records. Without `--keep-release`, the prune keeps the image of every release. With `none`, it
removes each one that no container uses: do not use it between the transfer and the deploy of a release.

### List in Custom Namespace

```bash
node bin image --ls --spec --namespace production
```

### Remove Image

Remove a specific image from the cluster:

```bash
# Remove from Kind
node bin image --rm my-app:1.0 --kind

# Remove from Kubeadm
node bin image --rm my-app:1.0 --kubeadm

# Remove from K3s
node bin image --rm my-app:1.0 --k3s
```

---

## Cluster Types

### Kind Cluster

Kind (Kubernetes in Docker) loads images using Docker's image archive:

```bash
# Build and load
node bin image --build --kind --podman-save --path ./app --image-name my-app:1.0

# Pull from Docker Hub
node bin image --pull-dockerhub nginx:latest --kind

# List images
node bin image --ls --kind

# Remove image
node bin image --rm my-app:1.0 --kind
```

**How it works:** A build is loaded into every kind node with `kind load image-archive`. `--ls`, `--rm` and `--pull-dockerhub` run `crictl` inside `kind-worker`, or inside each node `--nodes` names.

### Kubeadm Cluster

Kubeadm clusters use `crictl` and `ctr` for image management:

```bash
# Build and load
node bin image --build --kubeadm --podman-save --path ./app --image-name my-app:1.0

# Pull from Docker Hub
node bin image --pull-dockerhub nginx:latest --kubeadm

# List images
node bin image --ls --kubeadm

# Remove image
node bin image --rm my-app:1.0 --kubeadm
```

**How it works:** Images are imported into CRI-O through root Podman's storage, or into containerd with `ctr -n k8s.io images import`, and removed with `crictl rmi`. With `--nodes`, each command runs on the runtime of that node.

### K3s Cluster

K3s uses its own container runtime interface:

```bash
# Build and load
node bin image --build --k3s --podman-save --path ./app --image-name my-app:1.0

# Pull from Docker Hub
node bin image --pull-dockerhub redis:alpine --k3s

# List images
node bin image --ls --k3s

# Remove image
node bin image --rm my-app:1.0 --k3s
```

**How it works:** Images are imported using `k3s ctr images import` and removed with `crictl rmi` against the K3s runtime.

---

## Best Practices

### 1. Use Specific Version Tags

Always tag your images with specific versions:

```bash
node bin image --build --kind --image-name my-app:1.0.0 --path ./app
```

Avoid using `latest` in production environments.

### 2. Save Images as Archives

For reproducibility and backup, save images as tar archives:

```bash
node bin image --build --podman-save --image-out-path ./image-backups --image-name my-app:1.0.0 --path ./app
```

### 3. Use No-Cache for Clean Builds

When debugging build issues or ensuring fresh dependencies:

```bash
node bin image --build --reset --kind --image-name my-app:debug --path ./app
```

### 4. Organize Images by Environment

Use different tags for different environments:

```bash
# Development
node bin image --build --kind --image-name my-app:dev --path ./app

# Staging
node bin image --build --kind --image-name my-app:staging-1.0 --path ./app

# Production
node bin image --build --kind --image-name my-app:prod-1.0 --path ./app
```

### 5. List Images Before Deployment

Verify images are loaded before deploying:

```bash
node bin image --ls --kind
```

### 6. Clean Up Unused Images

Regularly remove old images to save disk space:

```bash
node bin image --rm old-app:1.0.0 --kind
```

### 7. Verify Cluster Type

Always specify the correct cluster type to avoid loading images to the wrong cluster:

```bash
# Development (Kind)
node bin image --build --kind --image-name my-app:dev --path ./app

# Production (Kubeadm)
node bin image --build --kubeadm --image-name my-app:prod --path ./app
```

---

## Troubleshooting

### Common Issues

#### 1. "Image not found in cluster"

**Problem:** Image isn't available after building.

**Solutions:**

```bash
# Verify image was built correctly
podman images | grep my-app

# Rebuild with verbose output
node bin image --build --kind --podman-save --image-name my-app:1.0 --path ./app

# List images in cluster
node bin image --ls --kind
```

#### 2. "Failed to load image into cluster"

**Problem:** Image load operation failed.

**Solutions:**

```bash
# Ensure cluster is running
kubectl get nodes

# For Kind
docker ps | grep kind

# For K3s
sudo systemctl status k3s

# For Kubeadm
kubectl cluster-info

# Rebuild with fresh tar
node bin image --build --reset --kind --podman-save --image-name my-app:1.0 --path ./app
```

#### 3. "Build failed: Dockerfile not found"

**Problem:** Dockerfile doesn't exist at specified path.

**Solutions:**

```bash
# Verify Dockerfile exists
ls -la ./app/Dockerfile

# Use custom Dockerfile name
node bin image --build --dockerfile-name Dockerfile.custom --path ./app --image-name my-app:1.0

# Check current directory
pwd
```

#### 4. "Permission denied"

**Problem:** Insufficient permissions for Podman or cluster operations.

**Solutions:**

- Run the command on a terminal, so `sudo` can ask for your password, or run it as root. The image store
  of the cluster belongs to root, and Docker runs as root.
- In CI or over SSH without a terminal, grant the user `sudo` without a password for the commands it runs.
- Do not add the user to the `docker` group: the group grants root-equivalent access to the host.
- A Kubernetes error such as `forbidden` comes from RBAC, not from Linux permissions. Check the context and
  the credentials of the kubeconfig instead.

See [Privileges](../reference/cluster-lifecycle.md#privileges).

#### 5. "No space left on device"

**Problem:** Disk is full from image builds.

**Solutions:**

On a Kubernetes node, never run `podman system prune` or `podman network prune`. Podman reads the CNI
configuration in `/etc/cni/net.d` as its own networks and deletes it, and the node then creates no pod
sandbox. Prune containers, images and volumes one by one:

```bash
# Clean up Podman images
podman container prune -f && podman image prune -a -f && podman volume prune -f

# Remove unused Docker images (for Kind)
docker image prune -a

# Check disk space
df -h
```

#### 6. "Failed to pull base image"

**Problem:** Cannot pull image from Docker Hub.

**Solutions:**

```bash
# Check internet connection
ping docker.io

# Manually pull base image
sudo podman pull docker.io/library/rockylinux:9

# Try again with specific version
node bin image --pull-dockerhub nginx:1.21 --kind
```

#### 7. "Image has wrong architecture"

**Problem:** Image built for different CPU architecture.

**Solutions:**

```bash
# Verify system architecture
uname -m

# Build for specific platform (modify Dockerfile or use buildah)
# Ensure base images match your system architecture
```

---

## Workflow Examples

### Complete Development Workflow

```bash
# 1. Build development image
node bin image --build --kind --image-name my-app:dev --path ./app

# 2. Verify image is loaded
node bin image --ls --kind

# 3. Deploy to Kubernetes (covered in deployment guides)
# kubectl apply -f deployment.yaml

# 4. After testing, build versioned image
node bin image --build --kind --image-name my-app:1.0.0 --path ./app
```

### Production Deployment Workflow

```bash
# 1. Build production image with no cache
node bin image --build --reset --kubeadm --podman-save --image-name my-app:1.0.0 --path ./app

# 2. Save image archive for backup
node bin image --build --podman-save --image-out-path ./prod-images --image-name my-app:1.0.0 --path ./app

# 3. Load to production cluster
node bin image --build --kubeadm --podman-save --image-name my-app:1.0.0 --path ./app

# 4. Verify image in cluster
node bin image --ls --kubeadm

# 5. Deploy application
# kubectl apply -f production-deployment.yaml
```

### Multi-Cluster Deployment

```bash
# Build once
node bin image --build --podman-save --image-out-path ./images --image-name my-app:1.0.0 --path ./app

# Load to Kind (development)
node bin image --build --kind --podman-save --image-name my-app:1.0.0 --path ./app

# Load to K3s (staging)
node bin image --build --k3s --podman-save --image-name my-app:1.0.0 --path ./app

# Load to Kubeadm (production)
node bin image --build --kubeadm --podman-save --image-name my-app:1.0.0 --path ./app
```

---

## Quick Reference

### Essential Commands

```bash
# Build and load to Kind
node bin image --build --kind --image-name my-app:1.0 --path ./app

# Pull from Docker Hub
node bin image --pull-dockerhub nginx:latest --kind

# List images
node bin image --ls --kind

# Remove image
node bin image --rm my-app:1.0 --kind

# Pull base images
node bin image --pull-base --kind
```

### Build Options Quick Reference

```bash
# Basic build
--build --path ./app --image-name my-app:1.0

# With cluster load
--build --kind --path ./app --image-name my-app:1.0

# Save as archive
--build --podman-save --image-out-path ./exports --path ./app --image-name my-app:1.0

# Fresh build
--build --reset --kind --path ./app --image-name my-app:1.0

# Custom Dockerfile
--build --dockerfile-name Dockerfile.prod --kind --path ./app --image-name my-app:1.0
```

### Cluster Type Quick Reference

```bash
# Kind
--kind

# Kubeadm
--kubeadm

# K3s
--k3s
```

---

## Summary

The Underpost Image CLI provides a unified interface for managing Docker/Podman images across different Kubernetes cluster types. Key capabilities include:

- **Build custom images** with Podman
- **Pull images** from Docker Hub
- **Load images** into Kind, Kubeadm, or K3s clusters
- **List and manage** images across clusters
- **Save images** as tar archives for backup and distribution

For deployment workflows and Kubernetes integration, refer to the Deploy to K8S Guide.
