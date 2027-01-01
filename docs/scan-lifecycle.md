# Scan lifecycle and Strix integration

Strix UI works with the local Strix CLI and its files. It does not import a Strix SDK or upload scan files itself; any network use by Strix follows the CLI's own configuration. The browser connects to this project's HTTP server, which listens on all IPv4 interfaces by default. The server reads Strix output under the selected runs directory; a separate queue manager starts new CLI processes when it is safe to do so.

## Directory contract

Start the server with a directory argument, for example:

```sh
npm start -- /home/user/project/strix_runs
```

Existing scans can be browsed from any directory containing Strix run folders. **Launching** requires the selected directory's name to be `strix_runs`. The launcher sets the working directory to its parent (`/home/user/project` in the example), so Strix's usual `strix_runs` output lands in the selected folder. Relative targets and executable paths are interpreted from that parent directory.

Automatic process detection and Completed-triggered shutdown require Linux with access to `/proc`. The viewer can browse runs without this facility, but on another platform a managed scan that records Completed while its CLI is still alive cannot be closed safely; the runner records an error and holds the queue instead of starting another scan.

Each run folder is discovered from the filesystem. `run.json` supplies status, target, timing, mode, and usage metadata; other files such as `strix.log`, `vulnerabilities.json`, coverage data, reports, and `.state/agents.db` supply the detailed views. The queue database does not contain the scan results. `server/runs.mjs` indexes the files and `server/worker.mjs` reads `run.json` separately for launch safety.

## From a target to a new run

1. **New scan** accepts one target per line or imports a text/CSV list. `POST /api/jobs` uses the same queue. A submission creates one job per target, preserving their order. A request can contain 1–500 targets.
2. The submitted base command and optional instructions are saved with each job. The default command is interactive `strix`, which starts a scan automatically when given a target and permits later instructions. The web form remembers the last entered base command in that browser. An instruction preset can ask Strix to use at most one, two, or three agents at a time; the default is no preset. Custom instructions may be added with or without a preset.
3. The manager verifies Kitty and the command executable before accepting a batch. It resolves `strix` from `PATH` or `~/.strix/bin/strix`; `STRIX_UI_STRIX_BIN` and `STRIX_UI_KITTY_BIN` can point to other executables.
4. When the queue is clear to advance, the manager opens a detached Kitty window titled `Strix - <target>`. Kitty runs a small Node job runner, which starts the configured command from the parent of `strix_runs` with terminal output attached to that window. For the default interactive command, Kitty also gets a private remote-control socket so the dashboard can open Strix's local viewer.
5. The runner watches for a **new** run folder whose `run.json` target matches the queued target. Once found, its folder name becomes the job's `runId`, allowing **Open run** and `GET /api/jobs/{jobId}` to link queue progress to Strix's recorded progress.
6. The UI reads the new files on its normal refresh cycle. Live Logs reads Strix's `strix.log`; Activity and other tabs read the run's other artifacts.

The base command is parsed into executable arguments and launched directly, without a shell. Quoting and escaping arguments are supported, but unquoted and unescaped shell syntax such as pipes, redirection, `&&`, `$`, and backticks is rejected. Put `{target}` in an argument to replace it with each queued target. Otherwise the target is appended after a trailing `--target` or `-t`, or the launcher adds `--target <target>`. Selected and custom instructions are combined and passed as one `--instruction` argument. For unattended queueing, use a command that can finish without interactive input and writes to the selected `strix_runs` folder. See `parseBaseCommand` and `commandForJob` in `server/worker.mjs` for the exact rules.

## Live instructions and scan controls

Open a running scan to send another instruction or pause and resume it. The default interactive `strix` command auto-starts its target scan. The runner opens Strix's local viewer through Kitty and captures its authenticated loopback address in private per-job state. Sending a new instruction uses that viewer's steering endpoint, and the dashboard reports success only after Strix confirms delivery to the coordinator. Existing runs launched outside this dashboard have no verified connection for these controls. A custom `strix -n` command is headless: launch instructions still work, but it cannot accept new instructions while running.

Pause and resume signal the verified Strix process and its descendants with `SIGSTOP` and `SIGCONT`. The queue keeps a paused scan active and will not hand off its next target until that scan completes. This freezes the Strix coordinator; external processes or network requests already started by Strix may finish while it is paused. The UI reads the actual process state after a restart, so a paused managed scan can be resumed later.

## Why the queue waits

The safety gate is intentionally **serial**. Before starting another Kitty window, the manager checks:

- Jobs already marked `starting` or `running`.
- Every run folder in the selected `strix_runs` directory. A run with a nonterminal recorded status, or a folder created in the last minute that does not yet have `run.json`, blocks the next launch.
- On Linux, local Strix processes whose working directory is the runs folder or its parent. This catches the interval before Strix creates a run folder and also detects scans started outside Strix UI.
- Whether an existing `run.json` status cannot be verified. An unreadable or malformed file blocks launch rather than letting a second scan start.

The Settings page stores `maxConcurrent` from 1 to 16, but the current active-run safety policy takes precedence: **only one queued scan starts at a time, even when the saved ceiling is higher**. A waiting job can be moved to the top, moved up or down, or removed. Active jobs cannot be removed through this queue UI.

Other terminal statuses (for example failed, stopped, or interrupted) no longer count as active *run metadata*, but a Strix process that is still alive can still hold the queue. A stale `run.json` left marked Running also keeps queued work waiting; inspect the run and process before changing its metadata.

## Completed handoff and process closure

On Linux, the manager treats `status: Completed` in `run.json` (case-insensitive) as the signal to close a scan and move toward the next queued target. It does **not** wait for Strix to exit naturally after this status is recorded. For a managed job, the Kitty runner polls its claimed run, closes its verified Strix process tree when it sees Completed, records the outcome, and releases the queue. A completed scan can therefore move to the next target even if its CLI would otherwise remain open.

The detached manager also supervises local Strix processes started outside this UI while it is running. It closes an external process only when it can uniquely associate that process with a Completed run by target, process start time, and process identity. It refuses ambiguous matches or a target with another active run. On Linux it verifies PID start information before signalling the process tree, sends `SIGTERM`, then uses `SIGKILL` after three seconds if a verified process remains. It does not terminate a process merely because it shares a target or working directory.

Only **Completed** triggers this proactive closure. A failed or interrupted run does not authorize the manager to kill an external process. The safety gate keeps waiting if such a process is still present.

## Where state lives

For `/home/user/project/strix_runs`, the layout is:

```text
/home/user/project/
├── strix_runs/                 # Strix's run folders and scan artifacts
├── .strix-ui-queue.sqlite      # Queue jobs, their order, and maxConcurrent
└── .strix-ui/                  # Private worker lock, command inbox, replies,
                               # per-job runtime records, viewer addresses,
                               # and run claims
```

The SQLite database is separate from the scans and is created with owner-only permissions. The manager is the queue writer; the server exchanges commands with it through private inbox/reply files and reads the stored state for API responses. On first use, an older `strix_runs/.strix-ui/queue.json` queue is imported into the SQLite database. Existing scan folders remain Strix's files.

Closing the browser or web server does **not** stop the detached manager, a running Kitty session, or queued work. Starting the server again with the same directory reconnects to the queue. If the manager stops unexpectedly, a queue read or command starts it again when there are pending jobs. While the web server is running, a small periodic check also wakes a manager for pending jobs or local Strix processes. The manager exits when there are no pending/active jobs and no local Strix processes to supervise.

The queue and scan folders survive a machine restart. Processes do not: after restart, the manager reconciles saved `starting`/`running` jobs with runtime records and any surviving scan processes. It does not blindly relaunch a job that was already started; a job whose runner vanished without completion may be marked failed, while waiting jobs remain queued.

## Queue status versus scan status

The **job status** answers what happened to this queue entry; the **run status** comes from Strix's `run.json`. They can differ briefly while a folder is being created or completion is being recorded.

| Job status | Meaning |
| --- | --- |
| `queued` | Saved and waiting. Only this status can be reordered or removed. |
| `starting` | The manager reserved the next launch and is opening Kitty. |
| `running` | The job runner or Strix process is alive. |
| `completed` | The runner finished and Strix recorded Completed, or the CLI exited with an accepted success code. |
| `failed` | Launch failed, Strix recorded a failure, or the process vanished without a recorded completion. The job includes an `error` when available. |

An active `running` job also has a `paused` flag when its verified Strix process is stopped. Its run's `run.json` may still say Running; the flag comes from the live process state.

Strix's non-interactive CLI can return exit code `2` when it finds vulnerabilities; the queue does not treat that code alone as a scan failure. For the clearest result, inspect the linked run's recorded status and report. A job may not acquire a `runId` if Strix never creates a new folder with matching target metadata.

## If a job is not moving

- Open **New scan** and read the **Waiting for scan handoff** note. It lists active run folders or processes detected by the safety gate. `GET /api/queue` returns the same `safety` information.
- Check that the selected directory is named `strix_runs`, and that Strix and Kitty are executable in the desktop session. The enqueue response reports missing executable errors before adding jobs.
- Check the active run's `run.json` and `strix.log`. The next launch waits while the status still says Running, while a Strix process is alive, or when a status cannot be read safely.
- If a job has no **Open run** link, Strix may not have created a matching new folder yet. Check the Kitty window and the selected `strix_runs` directory.
- If the manager is absent while jobs are queued, reopen the viewer with the same directory or read the queue API to restart the manager. Existing active scans are reconciled rather than relaunched.

The relevant implementation is in `server/worker.mjs` (manager, safety, Kitty, process handling), `server/queue-db.mjs` (persistent queue), `server/index.mjs` (server startup and monitor), and `src/Launch.tsx` (New scan UI).
