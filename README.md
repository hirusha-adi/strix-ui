# Strix UI

Browse a local `strix_runs` directory in a read-only browser interface. Open a run to inspect its findings, report, coverage, agent activity, and files. The dashboard also lets you search findings across runs.

![Strix UI showing four example runs and their findings by severity](docs/scan-runs.png)

## Quick start

Use Node.js 22.13 or newer and npm. From the repository root, install the dependencies once and point the server at the **parent directory containing the run folders**.

```sh
npm ci
npm start -- /path/to/strix_runs
```

Open [http://127.0.0.1:4173](http://127.0.0.1:4173). Press Ctrl+C in the terminal to stop the server. To switch directories, restart it with a different path. Use `--port` to run a second viewer alongside the first.

```sh
npm start -- "../another project/strix_runs" --port 4200
```

For a command you can use from any directory, run `npm link` in this checkout after installation. Then use `strix-ui ./strix_runs`.

## Browsing results

- **Scan runs** shows status, duration, scan mode, and severity counts. Click a severity to see matching findings or select a run for its details.
- **Findings** lets you search by target, title, ID, or endpoint and sort by severity, CVSS, or date. Press `/` to focus a page’s search box.
- **Reports** displays Markdown reports with section navigation on larger screens. When available, embedded scan results from `run.json` provide a fallback.
- **Coverage** separates reviewed surfaces from gaps. Filter by outcome or agent and expand a record for its details.
- **Activity** shows model usage, agent status, notes, tasks, threat models, and test objects.
- **Files** includes the original artifacts and hidden `.state` directory. Preview Markdown, CSV, JSON, SARIF, logs, and agent sessions or download individual files. Files over 25 MiB require a click to load a text preview. SQLite previews read checkpointed data, so messages from a running scan may appear later.

The viewer checks for changes every 15 seconds while the tab is visible. Use Settings to change the interval or turn it off. Status comes from the scan files. A stale run may still say “Running” if Strix stopped before updating its metadata.

## Local data

The server binds to IPv4 loopback and serves files under the selected run folders. Choose a directory that contains only data you want to make available to local users. Scan files can contain credentials and private content. The server has no authentication, so keep it off public networks.

The app bundles its fonts, icons, and Bootstrap 6 dark theme locally. It renders Markdown without executing embedded HTML, following external links, or fetching remote images. The dashboard screenshot uses synthetic data.

## Development

`npm ci` runs the build automatically. Run `npm run build` after editing the React and TypeScript source, then reload your browser. Restart the process after server changes. Run `npm test` for the server tests, which use temporary synthetic scan directories.

For the browser test, install Chromium with `npx playwright install chromium` and run `npm run test:browser`. To use an existing Chromium installation, set `CHROMIUM_PATH` to its executable instead. The test runs against the built UI on a temporary port and checks desktop and mobile layouts.
