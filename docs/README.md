# How Strix UI works

Strix UI is an independent, local companion to [Strix](https://github.com/usestrix/strix). The UI itself needs no Strix plugin or hosted service: it reads the files Strix writes for each scan and, when you queue a new target, starts the Strix CLI in Kitty. Strix's own network use follows its configuration.

For installation and everyday use, start with the [project README](../README.md).

## Guides

- [Browsing runs and scan data](browsing-and-data.md) — folder layout, file formats, live logs, findings, reports, coverage, and activity.
- [Launching scans and queue lifecycle](scan-lifecycle.md) — commands, working directory, Kitty processes, SQLite persistence, safety checks, and recovery.
- [Local API](api.md) — endpoints for listing runs, starting jobs, checking progress, and reading logs.

## The moving parts

```mermaid
flowchart LR
  Client[Browser or network tool] <-->|HTTP on port 4173| Server[Strix UI server]
  Server -->|reads| Runs[strix_runs / scan folders]
  Server <-->|private inbox and reply files| Worker[Detached queue worker]
  Server -->|reads queue state| SQLite[SQLite beside strix_runs]
  Worker <-->|persists jobs and settings| SQLite
  Worker -->|checks run status| Runs
  Worker -->|opens a window| Kitty[Kitty]
  Kitty -->|runs| Strix[Strix CLI]
  Strix -->|writes results| Runs
```

The Node server serves the React UI and a JSON API on all IPv4 interfaces by default. It reads scan files on demand and refreshes the run index while the browser is open. The detached worker owns queued jobs and scan launches, so closing the browser or server does not stop it. The worker and web server can be restarted with the same `strix_runs` path to resume viewing the same runs and queue.

A **job** is a target waiting in or moving through the queue. A **run** is the result folder Strix creates. The worker links a job to its run once it can identify the new folder, after which both the web UI and API can show its live results.

For a concrete folder layout, see [Launching scans and queue lifecycle](scan-lifecycle.md#where-state-lives). Browsing existing scan folders works with any directory path; launching from the UI requires the selected folder to be named `strix_runs`.
