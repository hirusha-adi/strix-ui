# Strix UI

Browse and launch local Strix scans from a single dashboard. Point the app at a `strix_runs` folder to view its runs, findings, coverage, reports, activity, files, and live logs. The app also includes a persistent target queue and a local JSON API.

![A dashboard with four sample scans](docs/scan-runs.png)

## Quick start

Use Node.js 22.13 or newer, npm, [Strix](https://github.com/usestrix/strix), and [Kitty](https://sw.kovidgoyal.net/kitty/). Start the viewer inside a graphical desktop session so Kitty can open a window for each scan.

```sh
npm ci
npm start -- /absolute/path/to/strix_runs
```

Open [http://127.0.0.1:4173](http://127.0.0.1:4173). Use `--port 4200` if port 4173 is busy. To switch scan directories, restart the viewer with another path. The launcher finds `strix` on your `PATH` or at `~/.strix/bin/strix`. You can use `STRIX_UI_STRIX_BIN` and `STRIX_UI_KITTY_BIN` to point to different executables.

For a command available from any directory, run `npm link` in this checkout after installation. Then use `strix-ui /path/to/strix_runs`.

## Launching scans

Open **New scan**, enter one domain, URL, repository, or local path per line, then choose **Queue scans**. You can also import a text or CSV file. Edit **Base command** to set the Strix executable and options for that batch; the field remembers your choice in this browser. The default is `strix -n`. Put `{target}` in the command where each target belongs. A command ending in `--target` or `-t` receives the target there; otherwise `--target <target>` is appended. Commands are parsed into arguments and launched directly, without a shell. Use a waiting job's arrow button to move it to the top.

By default, each target runs as a separate `strix -n --target <target>` command in its own Kitty window. The command runs from the **directory above the selected `strix_runs` folder**, so results go into that folder. Launching requires the selected folder to be named `strix_runs`. Relative local paths resolve from the same parent directory. The default headless mode lets queued scans finish without waiting for interactive input. The window closes when the scan completes.

The queue manager runs as a detached process. Closing the web server or browser does not stop running scans or queued work. Restart the viewer with the same `strix_runs` directory to see the latest state. Queue jobs and settings are stored in `<parent>/.strix-ui-queue.sqlite`, directly beside the selected `strix_runs` folder. Existing jobs in `strix_runs/.strix-ui/queue.json` are imported into the database on first use. You can remove only jobs that have not started.

Before opening a Kitty window, the queue checks all runs in the selected `strix_runs` folder, including scans started outside this UI. On Linux it also checks Strix processes launched from the folder's parent directory, covering the short period before a new run folder appears. Once an active run records `Completed`, the worker closes its associated Strix process and starts the top waiting target without waiting for the process to exit on its own. It only closes external Strix processes it can match to a completed run. This safety rule makes queued launches serial even if a higher concurrency ceiling is saved in Settings. New scan shows which run is holding the queue. A run left marked as running can keep the queue waiting until its status is corrected.

## Browsing results

- **Scan runs** shows status, duration, scan mode, and severity counts, plus a line chart of findings detected in each UTC hour over the last 24 hours, including empty hours. Select an hour for its severity breakdown; older and undated findings are identified separately. Filter by date or star a run; filters and page position survive a trip into its details.
- **Logs** opens first for a running scan. It follows `strix.log` with wrapping, pause, and jump to latest, and searches the full historical log with level and time filters.
- **Findings** searches by target, title, ID, endpoint, or CWE; filters by severity, confidence, fix effort, and date; and shows recorded revisions.
- **Compare** groups repeat scans with the same target set and shows newly observed, changed, and missing findings alongside coverage and cost differences. Missing findings are described as resolved only when both scans have confirmed complete coverage.
- **Reports** displays Markdown reports and embedded results from `run.json`.
- **Coverage** separates reviewed surfaces from gaps, filters by outcome or agent, and shows earlier assessments of each surface.
- **Activity** shows usage, agents, notes, tasks, threat models, and test objects. Its agent timeline presents messages and tool events from `agents.db` as an expandable, newest-first feed that you can filter by agent, event type, or text.
- **Files** previews Markdown, CSV, JSON, SARIF, logs, and agent sessions. It also offers downloads.

Run data refreshes every 15 seconds while the tab is visible. Settings can change the interval. Press `/` to focus a search box. Run status comes from Strix's files. A stale run may still say “Running” if Strix stopped before updating its metadata. New scan shows the queue process state separately.

Run, finding, report, coverage, activity, queue, log-search, and file-table lists show 15 items per page. Recent runs and dated findings appear first by default; filters reset the current page. Live logs and raw file previews keep their continuous scrolling and line paging.

## Local API

All API requests use JSON on `127.0.0.1`. There is no authentication. Open **Local API** in the sidebar to copy endpoint URLs.

| Method and path | What it does |
| --- | --- |
| `GET /api/runs` | List run summaries, findings, and files. |
| `GET /api/runs/{runId}/status` | Read recorded status, completion flags, and latest file update. |
| `GET /api/runs/{runId}/log` | Read up to 64 KiB from the end of `strix.log`. |
| `GET /api/runs/{runId}/log/search` | Search the full log with `q`, `level`, `from`, `to`, `offset`, and `limit`. |
| `GET /api/runs/{runId}/agents` | Page through agent events with `agent`, `q`, `type`, `order`, `offset`, and `limit`. |
| `GET /api/queue` | Read queue settings, worker state, safety blockers, and all jobs. |
| `GET /api/jobs` | List all queued, active, and finished jobs. |
| `GET /api/jobs/{jobId}` | Read a job and its associated run progress. |
| `POST /api/jobs` | Queue one `target` or an array of `targets`, with optional `baseCommand`. |
| `PATCH /api/jobs/{jobId}` | Move a waiting job with `toIndex`, where 0 is the top. |
| `DELETE /api/jobs/{jobId}` | Remove a waiting job. |
| `GET /api/settings` | Read concurrency, worker status, and safety blockers. |
| `PATCH /api/settings` | Save `maxConcurrent`, from 1 through 16; active-scan safety still permits only one queued launch at a time. |

```sh
curl -s http://127.0.0.1:4173/api/queue
curl -s -X POST http://127.0.0.1:4173/api/jobs \
  -H 'Content-Type: application/json' \
  -d '{"targets":["example.com","./app"],"baseCommand":"strix -n --scan-mode quick"}'
curl -s -X PATCH http://127.0.0.1:4173/api/settings \
  -H 'Content-Type: application/json' \
  -d '{"maxConcurrent":2}'
```

A job's `status` reports its queue process state. Its `runId` links to the Strix result folder once identified. `GET /api/jobs/{jobId}` includes `progress` from that folder when available. In run progress, `completed` means a successful scan and `finished` also covers failures and cancellations.

For incremental log reads, pass `nextOffset` back as `offset` and include `fileId`. Append returned `text` directly. Replace your buffered text when `reset` is true. The cursor survives viewer restarts. A rewrite of the same file that grows past the previous offset between reads may go undetected.

The log search endpoint returns matching lines, surrounding lines, and `nextOffset` for the next page. Send its `fileId` on subsequent pages so a rotated log is detected. Agent timeline results are paged; request one event with `event=<id>&start=<character offset>` to read a long message in parts. Stars are saved in this browser per scan directory.

## Local data

The server binds to IPv4 loopback. Anyone with access to your local user session can use its launch API and read scan data. Scan files and queued targets can contain private content. The app does not upload them. Fonts, icons, and Bootstrap 6 styles are bundled locally, and Markdown does not execute embedded HTML or fetch remote images.

## Resource use

The server keeps run summaries and file metadata in memory. It reads large JSON artifacts as a stream, omitting request histories and finding details that are not used by the run list while retaining every finding summary. Raw files and SQLite result pages are streamed to clients. Live log reads are limited to 64 KiB per request. The detached queue manager exits when there are no pending jobs or local Strix processes. While the server is running, a small periodic check wakes it for newly started local scans or pending jobs after a worker crash. Closing the browser also pauses its live log polling.

## Development

`npm ci` builds the UI automatically. Run `npm run build` after editing React or TypeScript, then reload the page. Restart the viewer after server changes. `npm test` covers the server and queue with temporary synthetic scan directories.

For the browser test, run `npx playwright install chromium` followed by `npm run test:browser`. Set `CHROMIUM_PATH` to an existing Chromium executable if preferred. Browser tests use a temporary directory and fake scan data. They do not run Strix.
