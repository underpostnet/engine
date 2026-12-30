# Getting started

The project has three layers. Keep this model in mind before writing any code:

1. Underpost Platform owns the toolchain, deploy surface, and operational infrastructure.
2. The PWA layer owns SSR views, fallback shells, and service-worker generation.
3. Cyberia adds a three-service MMO runtime on top: `engine-cyberia`, `cyberia-server`, and `cyberia-client`.

If you are working on the MMO stack, keep the command split clear:

- use `underpost` for platform, build, deploy, and operations
- use `cyberia` for content, instance, chain, and presentation-hint workflows

---

## Installation

### 1. Install nvm

```bash
curl -o- https://cdn.jsdelivr.net/gh/nvm-sh/nvm@v0.40.1/install.sh | bash
```

or with wget:

```bash
wget -qO- https://cdn.jsdelivr.net/gh/nvm-sh/nvm@v0.40.1/install.sh | bash
```

### 2. Configure your terminal profile

In `~/.bash_profile`, `~/.zshrc`, `~/.profile`, or `~/.bashrc`, add:

```bash
export NVM_DIR="$([ -z "${XDG_CONFIG_HOME-}" ] && printf %s "${HOME}/.nvm" || printf %s "${XDG_CONFIG_HOME}/nvm")"
[ -s "$NVM_DIR/nvm.sh" ] && \. "$NVM_DIR/nvm.sh"
```

### 3. Install and use Node 24.15.0

```bash
nvm install 24.15.0
nvm use 24.15.0
```

### 4. Install the underpost CLI

```bash
npm install -g underpost
```

The global `underpost` is the operator CLI: it creates projects and runs hosts, clusters and deployments. It does
not build an application. A command that needs an optional package stops and names it with its `npm install -g` command;
run that command, then the first one again. Each application declares its own PWA Builder (`@underpostnet/pwa-builder`) and runtime
(`@underpostnet/runtime`) in its manifest, at the versions of its lockfile.

### 5. Create a new project

```bash
underpost new app-name --template ./application-template-1.0.0.tar.gz
cd app-name
underpost install
npm exec -- pwa-builder build dd-default
npm start
```

The template is a versioned archive with a digest. `underpost new` checks the digest in the manifest beside the
archive (`<archive>.json`), or the `--template-digest` of an archive URL, and writes the template into an empty
directory with `underpost.template.json`. `underpost install` runs `npm ci` against the lockfile of the application.
`underpost package --application-template <dir>` writes the archive and its manifest from a workspace.

Run `npm exec -- pwa-builder` only after `underpost install`: it runs the Builder of the lockfile and downloads
nothing. Do not use `npx pwa-builder` before the install: npx can download a package that the lockfile does not name.

#### Run a command from any directory

A project command runs from its workspace: the directory with `package.json` and `engine-private/`
or `underpost.config.js`. The CLI takes the first workspace it finds:

1. `--project-dir <path>`.
2. `UNDERPOST_PROJECT_DIR` of the shell.
3. The nearest workspace at or above the working directory.
4. `UNDERPOST_PROJECT_DIR` of the host configuration.

Set the default of a host once, then run project commands from any directory:

```bash
underpost host set UNDERPOST_PROJECT_DIR /home/dd/engine
underpost root --json        # prints the workspace and storage roots each command uses, and why
```

The repository commands (`clone`, `pull`, `push`, `status`, `cmt` and the other Git verbs) act on
the working directory, not on the workspace.

### 6. Install VS Code

Download from `https://code.visualstudio.com/download` (Windows / Linux).

Open the project's root directory in VS Code and edit the `Hello World!` string in `src/client/Default.index.js`. The change is reflected on the app homepage immediately.

---

## Split local development

Run the API and client in separate processes:

```bash
npm run dev:api ...
npm run dev:client ...
```
