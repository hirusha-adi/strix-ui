# Browsing Strix results

Strix UI uses the selected directory as its source of truth. It does not import scan results into the queue database or require a Strix plugin. A scan started outside this UI appears alongside queued scans on the next refresh after its folder appears under the selected directory. The viewer reads Strix's files; launching scans is described in [Scan lifecycle](scan-lifecycle.md).

## Directory and file layout

Each ordinary, non-hidden folder directly inside the selected directory is treated as a run. Files within a run are optional: a new scan creates them over time, and older Strix versions may leave different combinations.

```text
strix_runs/
  <run-id>/
    run.json                     # status, targets, scan mode, usage, sometimes report text
    vulnerabilities.json         # structured finding index, when available
    vulnerabilities.csv          # older finding index, when available
    vulnerabilities/*.md         # individual finding reports, when available
    penetration_test_report.md   # final Markdown report, when available
    coverage.json                # current reviewed surfaces and gaps
    strix.log                    # scan log
    .state/
      agents.json                # agent names, relationships, and state
      agents.db                  # agent sessions and messages
      coverage.json              # previous surface assessments
      notes.json
      todos.json
      threat_models.json
      test_objects.json
```

The Files view also lists other regular files that Strix leaves in a run. Hidden *run folders* are skipped; a `.state` folder inside a run is included. Symlinks are not followed while listing or opening artifacts.

## From files to run summaries

On `GET /api/runs`, the server walks the selected directory, inventories each run's regular files, and builds a summary. Runs are returned by newest recorded start time first. The summary comes from these fields:

| File | Information used in the run list |
| --- | --- |
| `run.json` | Run name, status, targets, scan mode, start/end time, model requests, tokens, cost, and whether an embedded summary exists. |
| `vulnerabilities.json` | Finding IDs, titles, severity, detection time, target, endpoint, CVSS, CWE, confidence, fix effort, method, class, agent ID, and fingerprint. |
| `vulnerabilities/*.md`, `vulnerabilities.csv` | Fallback finding summaries if `vulnerabilities.json` has no recognized finding array. |
| `coverage.json` | Counts of reviewed surfaces and gaps, and the recorded completeness flag. |
| All regular files | Relative paths, sizes, and modification times for the Files view. |

`vulnerabilities.json` may be a top-level array or an object with a `vulnerabilities` array. If neither is present, the index reads the headings and front metadata from individual Markdown finding reports, then adds CSV rows whose IDs were not already found. An empty recognized JSON array means zero findings; it does not trigger the fallback. Unreadable or malformed files can produce a warning in the run detail and are retried on the next refresh; absent optional files do not produce warnings.

The index normalizes dates to ISO timestamps and severity labels to lowercase; `informational` becomes `info`. Missing IDs receive a generated display ID. If `run.json` is absent, a final Markdown report can still mark a run as completed; otherwise its status is unknown. Run status is based on saved Strix artifacts, so a process that stops before updating them can leave a stale `running` label.

For JSON files over 2 MiB, the server streams a filtered set of summary fields instead of retaining request histories, evidence, and other large nested data in the run index. It reuses summaries when indexed files have not changed; log and agent-database writes update the file inventory without forcing a full metadata reparse. Opening a full report, finding, or raw file may still fetch the complete artifact into the browser.

The browser refreshes the run index every 15 seconds while its tab is visible by default. You can change or disable that interval in Settings or use **Refresh**. The live log has its own shorter polling interval. The server does not change Strix's scan files while browsing them. Its separate launch queue and SQLite database are covered in [Scan lifecycle](scan-lifecycle.md).

## What each view reads

### Scan runs and findings

**Scan runs** combines status, duration, mode, and finding counts from the run summaries. Its line chart counts findings detected in each of the current UTC hour and previous 23 UTC hours. Empty hours stay on the chart. Select an hour for its severity breakdown. Older and undated findings are identified separately; a future timestamp is not plotted.

The global and per-run **Findings** views search the normalized finding summaries and filter by severity, CWE, confidence, fix effort, date, and run. Findings with a recorded detection time sort ahead of undated findings by default. Opening one finding reads its `vulnerabilities/<id>.md` report if present. Otherwise it builds a structured detail from `vulnerabilities.json` when available; CSV-only runs show the normalized finding summary and link to the CSV source. If Strix saved `update_history`, `history`, or `revisions` for that finding in `vulnerabilities.json`, the detail view shows those recorded changes.

### Compare and reports

**Compare** offers earlier dated runs with the same set of targets. It matches findings by a stable fingerprint when present, or by target, CWE, HTTP method, endpoint, and finding class. Findings without enough identity data or with duplicate identities go into an uncertain group. A finding missing from the newer run is labeled *resolved* only when both runs are recorded as completed and both coverage files explicitly confirm complete coverage; otherwise it is *not observed*. Coverage and scan-cost differences appear beside the finding changes.

**Reports** lists runs with `penetration_test_report.md` or an embedded summary in `run.json`. The reader prefers the Markdown report; otherwise it displays `scan_results` from `run.json`. Both views offer a link to the source file and a download. Markdown HTML is skipped; external links and images in Markdown are rendered as inert text rather than loaded by the viewer.

### Coverage and activity

**Coverage** reads current `entries` and `gaps` from `coverage.json`. You can switch between reviewed surfaces and gaps, search, filter by outcome/gap type or agent, and expand a row for its fields. When `.state/coverage.json` is present, the view links previous assessments of the same surface and risk area.

**Activity** shows the run's targets and model-use counters. It uses `.state/agents.json` for the agent tree and `.state/agents.db` for the newest-first message and tool-event feed. The feed supports agent, event-type, and text filters and can open long messages in parts. Notes, tasks, threat models, and test objects come from their corresponding `.state/*.json` files. The Files view can also browse `agents.db` sessions and messages in paged, read-only SQLite snapshots; it does not modify the scan database.

### Logs and files

**Logs** follows `strix.log` for a running scan, with pause, line wrapping, recent-line filtering, and jump to latest. The live view keeps at most 256 KiB of text and shows at most 1,500 recent lines in the page. **Search all** searches the full log by text, level, and time, with nearby lines and paged results. You can open or download the original log from Files.

**Files** shows the complete regular-file tree for a run. It previews Markdown, CSV, JSON, SARIF, logs, other text, and the supported `agents.db` tables. JSON can be formatted or viewed raw; CSV previews show 15 rows per page, and text previews show 300 lines per page. Files larger than 25 MiB require you to choose **Load preview** before the browser fetches them. Binary files are offered as downloads. Raw artifact responses are served as text or binary downloads, never executable HTML.

Most result lists show 15 items per page, including runs, findings, reports, coverage rows, activity events, and comparison groups. On narrow screens the same filters and details remain available, with touch-friendly controls and horizontal scrolling where a table or timeline needs more width.

## Relevant code

- [Run inventory and status](../server/runs.mjs), [large-JSON index reader](../server/index-json.mjs)
- [Agent timeline reader](../server/agents.mjs), [read-only SQLite table reader](../server/table.mjs)
- [Scan runs and trend](../src/Runs.tsx), [finding and report reader](../src/Reader.tsx)
- [Coverage](../src/Coverage.tsx), [Activity](../src/Activity.tsx), [Logs](../src/Logs.tsx), [Files](../src/Files.tsx)
