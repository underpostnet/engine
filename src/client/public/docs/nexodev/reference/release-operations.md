# Release operations and side effects

Each release operation is a separate command with one kind of side effect. `--channel public|private` selects a
channel; it never grants a write. A command writes a remote only when its name or an explicit operation flag says
so, and every such command has a dry run.

## Side effects

| Command                                                              | Local                                                              | Remote write                                                                                                    |
| -------------------------------------------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `node bin/cyberia release build --node-name <node> [--commit]`       | generated files of the product checkouts; a commit with `--commit` | none                                                                                                            |
| `node bin/cyberia release lock [--commit]`                           | `underpost.lock.json`; a commit with `--commit`                    | none                                                                                                            |
| `node bin/cyberia release publish --channel <c> --dry-run`           | the origin of each checkout                                        | none                                                                                                            |
| `node bin/cyberia release publish --channel <c>`                     | the origin of each checkout                                        | Git: each `<repository>` or `<repository>-private`                                                              |
| `node bin/build <id> --channel <c>`                                  | the assembled template                                             | none                                                                                                            |
| `node bin/build <id> --channel private --source-sync [--dry-run]`    | the assembled template, coverage runs                              | Git: `engine-<id>-private` (none with `--dry-run`)                                                              |
| `node bin/build <id> --conf [--dry-run]`                             | the configuration checkout                                         | Git: `engine-<id>-config-private` (none with `--dry-run`); refused on a credential or a non-private destination |
| `node bin/build.template --source-sync`                              | the template checkout                                              | Git: `pwa-microservices-template-private`                                                                       |
| `node bin wireguard --sync [--dry-run]`                              | —                                                                  | hosts: node checkouts and configuration stores                                                                  |
| `underpost image --release [--path <checkout>]`                      | a host build with `--path`                                         | node runtimes; never a registry                                                                                 |
| `deploy/dd-cyberia/sync-deploy.sh`                                   | host checkouts; the deployment descriptor                          | cluster; object store (client bundle); never Git                                                                |
| `deploy/cyberia-server/deploy.sh`, `deploy/cyberia-client/deploy.sh` | host checkouts                                                     | cluster                                                                                                         |
| `underpost github repos observed \| validate \| reconcile \| plan`   | —                                                                  | none: GitHub reads only                                                                                         |
| `node bin deployment plan \| record \| show \| rollback-target`      | the deployment descriptor (lifecycle store)                        | none                                                                                                            |
| `node bin deployment configure [--dry-run]`                          | the deployment descriptor                                          | cluster: one immutable ConfigMap and one immutable Secret (none with `--dry-run`); GitHub reads only            |
| `node bin deployment verify [--dry-run]`                             | the deployment descriptor (none with `--dry-run`)                  | none: cluster reads only                                                                                        |
| `node bin secret setup --env <env> --args workload=<id> [--dry-run]` | `engine-private/secrets/<env>/workloads/<id>.enc.yaml`             | none: commit engine-private to make it a version                                                                |
| `node bin secret status --env <env> --args audit=cluster`            | —                                                                  | none: control-plane files and cluster reads only                                                                |
| `node bin run template-deploy --pr`                                  | a branch                                                           | Git: a pull request branch, never `master`                                                                      |
| `publish.ci.yml`, `publish.cyberia.ci.yml` (a `v*` tag)              | —                                                                  | npm                                                                                                             |
| `docker-image.*.ci.yml` (dispatched)                                 | —                                                                  | Docker Hub                                                                                                      |

## Channel selector

| Command                            | Selector                                   | Default        |
| ---------------------------------- | ------------------------------------------ | -------------- |
| `node bin/build`                   | `--channel`                                | `private`      |
| `node bin/cyberia release publish` | `--channel`                                | none: required |
| `underpost start`                  | `--channel`                                | `public`       |
| `test-monitor.sh`                  | `--channel`                                | `public`       |
| `deploy/*/…sh`, CD workflows       | `CYBERIA_SOURCE_CHANNEL`, `source-channel` | `private`      |
