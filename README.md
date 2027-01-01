![Strix UI banner with a dashboard preview and geometric lines](docs/strix-ui-hero.png)

# Strix UI

A local dashboard for browsing Strix scan results and queuing new scans. **Strix UI is an independent project and is not affiliated with, endorsed by, or maintained by the developers of Strix.**

## Get started

You need Node.js 22.13 or newer and npm. To launch scans from the dashboard, you also need [Strix](https://github.com/usestrix/strix), [Kitty](https://sw.kovidgoyal.net/kitty/), and a graphical desktop session. Automatic scan handoff currently requires Linux. Browsing existing runs does not require Strix or Kitty.

```sh
npm ci
npm start -- /absolute/path/to/strix_runs
```

Open [http://127.0.0.1:4173](http://127.0.0.1:4173). To use another port, add `--port 4200` after the directory path.

## Browse scans

The dashboard reads your selected scan directory directly. Open any run to explore its results.

![Strix UI Scan runs page with an hourly vulnerability timeline](docs/strix-ui-dashboard.png)

## Queue scans

Open **New scan** to enter targets one per line or import a list. You can edit the base command; its default is `strix -n`. Move a waiting target to the top of the queue when needed.

To launch scans, point the dashboard at a folder named `strix_runs`. Each scan opens in its own Kitty window and runs from the directory above that folder, so Strix writes results into it. The queue waits for the active scan to record **Completed** before starting the next target.

Queued and running scans continue if you close the browser or web server. Start the dashboard again with the same folder to see their progress.

## Local API

Open **Local API** in the sidebar for the endpoints used to list runs, check progress, and manage queued scans. The server listens on `127.0.0.1` and the API has no authentication.

For file formats, scan lifecycle, queue behavior, and API examples, see the [detailed documentation](docs/README.md).

## Features

- **Scan dashboard:** Run status, severity totals, a line chart of vulnerabilities found each hour over the last 24 hours, date filters, and starred runs.
- **Findings and comparisons:** Search and filter findings, inspect recorded revisions, and compare repeat scans with coverage-aware results.
- **Live logs:** Follow or pause a running scan, jump to the latest output, and search the full log by text, level, or time.
- **Run details:** Read reports, coverage, agent activity, notes, and tasks; preview or download Markdown, JSON, CSV, SARIF, and agent database files.
- **Scan queue:** Paste or import targets, edit the Strix base command, reorder waiting jobs, and launch each scan in Kitty after the active scan completes.
- **Local integration:** A persistent queue and JSON API for launching scans and checking progress, even after the web server has been restarted.
- **Mobile support:** Browse results and manage the queue with the same features on phones and tablets.
