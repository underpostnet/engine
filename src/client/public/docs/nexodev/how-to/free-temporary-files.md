# Free Temporary Files

This guide frees the RAM and the disk that stopped runs left in the temporary directories of a host. On Rocky Linux with
a `/tmp` on tmpfs, each file in `/tmp` uses RAM until it is removed or the host starts again.

## Look at the entries

```bash
node bin tmp
```

The command changes nothing. It prints the largest entries, the RAM that `/tmp` holds and the size of the unused
entries. `--json` prints every entry.

| Column  | Meaning                                                              |
| ------- | -------------------------------------------------------------------- |
| `SIZE`  | The size of the entry                                                |
| `AGE`   | The time since the last change of a file in it                       |
| `UID`   | The account that owns it                                             |
| `STATE` | `inactive`: no process uses it, and it is older than the minimum age |
| `KEPT`  | Why an `active` entry stays                                          |

Run it as root to include the entries of every account. A regular user sees and removes only its own.

## Remove the unused entries

```bash
node bin tmp --apply
```

An entry stays while one of these is true:

- A process has a file of it open or mapped, runs in it, or names it on its command line or in its environment.
- A socket or a mount is in it.
- It is a scratch directory of a process that runs.
- It changed in the last 24 hours. `--min-age <hours>` sets another time, 1 hour or more.
- It belongs to a service of the host, such as `systemd-private-*`, or it holds the locks of the platform.

Use a shorter `--min-age` only while no build and no release runs on the host: a command can hold a directory that it
does not have open.

In `/var/tmp` the command takes only the entries of the platform, whose names start with `underpost-`.

## Free an entry that a process uses

The `KEPT` column names the process and its id. Stop that process, then run the command again.
