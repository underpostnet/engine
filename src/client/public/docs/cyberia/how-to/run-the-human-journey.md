# Run the Human Journey

The human journey plays and authors on a running Cyberia stack, in a visible browser on this host. It signs in, opens
each menu, tab and form, and clicks as a person does. It calls no API and opens no internal address.

| Scenario         | Steps                                                                                                                                                         |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| World transition | Sign in, enter the world at `/`, walk through a portal to another map, travel to the second world on the universe map, walk to another map there              |
| Object Layer     | Paint, save and bind a new weapon in Studio, hot reload the world, give the weapon to the player in the Player manager, enter the game, equip it from the bag |

The addresses are the same on both runtimes: the portal at `http://localhost:4004`, the game client at
`http://localhost:8082`. Only what runs behind them changes.

| Runtime  | Engine, game servers and client | MongoDB, Valkey and IPFS                    |
| -------- | ------------------------------- | ------------------------------------------- |
| `debug`  | Processes of `cyberia debug`    | The Development Sandbox: a Kind cluster     |
| `docker` | Containers of `dev-env`         | Containers of the same Docker Compose stack |

Both runtimes use the same ports, so run one at a time.

The journey changes the content of the stack: each run adds one Object Layer, `journey-<id>`, and puts it in the bag of the
admin account in the place of the one of the run before. Run it on a development stack only.

## Install the browser

Run this command and the journey as the user of the desktop session, not as `root`: the window opens on that desktop.
The command downloads Chromium into the cache of the user, one time.

```bash
npx pwa-builder browser install
```

`UNDERPOST_BROWSER_BIN` selects another Chromium of the host.

## On the debug runtime

1. Start the services, in a terminal of an administrator. Keep it open.

   ```bash
   node bin sandbox up --ipfs
   ```

2. Start the engine, in a second terminal.

   ```bash
   node bin/cyberia debug engine-cyberia
   ```

3. Import the content and create the universe, in a third terminal. Both commands keep what is stored.

   ```bash
   node bin/cyberia content workspace import --dev &&
     node bin/cyberia run-workflow seed-universe --dev
   ```

4. Start the gateway and each game runtime. Each command needs its own terminal. Wait for the end of the client build
   before you start the second client.

   ```bash
   node bin/cyberia debug gateway
   ```

   ```bash
   node bin/cyberia debug cyberia-server /
   ```

   ```bash
   node bin/cyberia debug cyberia-server /beneath-leviathan
   ```

   ```bash
   node bin/cyberia debug cyberia-client / --build
   ```

   ```bash
   node bin/cyberia debug cyberia-client /beneath-leviathan
   ```

5. Run the journey as the user of the desktop session.

   ```bash
   node bin/cyberia run-workflow e2e debug
   ```

## On the Docker runtime

1. Stop each process of the debug runtime with Ctrl+C. Then stop the sandbox and start the stack, in a terminal of an
   administrator. `dev-env` resets the volumes of the Docker stack.

   ```bash
   node bin sandbox down &&
     node bin/cyberia run-workflow dev-env
   ```

2. Run the journey as the user of the desktop session.

   ```bash
   node bin/cyberia run-workflow e2e docker
   ```

## What a run does

`run-workflow e2e` first sends the requests of `dev-env --test`. It stops when one address does not answer, so a browser opens
only on a healthy stack. It then runs the suite `test/cyberia/e2e/human-journey.test.js` with the admin account of the
runtime: `DEFAULT_ADMIN_EMAIL` and `DEFAULT_ADMIN_PASSWORD` of `.env.development`, or of `compose.env`.

The terminal names each step. A step that fails leaves its screenshot in `build/journeys/`.

The browser and the test runner need about 1.3 GB of memory. The runner stops a run that would use the memory reserve of
the host: close other programs, then run it again.

The player walks between maps as each player does. Bots can kill it on the way: it then waits for its respawn and walks
on. A death takes coins from the wallet of the account.

Do not use the browser window during a run. The Player manager changes a bag only while no game server holds the
profile, so the journey waits there until the session ends.
