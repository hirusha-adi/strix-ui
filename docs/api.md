# Local API

Strix UI serves an HTTP API while the web server is running. Most endpoints return JSON; artifact endpoints stream files. Start it with `npm start -- /absolute/path/to/strix_runs`, then use `http://127.0.0.1:4173` on the host computer or `http://<host-LAN-IP>:4173` from another device. The detached scan worker can continue after the web server stops, but HTTP requests require the server to be running.

The server binds to `0.0.0.0` by default, accepting connections through any IPv4 interface. Use `--host 127.0.0.1` to restrict it to the host computer; `--host` accepts IPv4 addresses, and `--port` changes the port. Requests must use the receiving interface's IP address in the HTTP `Host` header, or `localhost` on loopback. The API has **no authentication**: anyone who can reach its listening port can read scan data and submit launch or control requests. Requests with a body require `Content-Type: application/json` and a JSON object body; pause, resume, and `DELETE` need no body. Responses are not cached. URL-encode run IDs and file paths in requests.

## Run data and progress

| Request | Response |
| --- | --- |
| `GET /api/runs` | `{ "directory": "...", "runs": [...] }`. All discovered run folders, newest start time first. Each summary includes `id`, `name`, `targets`, `status`, `mode`, `startTime`, `endTime`, `usage`, `coverage`, normalized finding summaries, file metadata, and any read warnings. The API returns all runs; the web UI paginates them. |
| `GET /api/runs/{runId}/status` | The latest recorded status and completion flags for one run. |
| `GET /api/runs/{runId}/log` | The tail of `strix.log` or the next chunk at a byte offset. |
| `GET /api/runs/{runId}/log/search` | Matching lines from the full log, with context and pagination. |
| `GET /api/runs/{runId}/agents` | Agent messages and tool events from `.state/agents.db`. |
| `GET /api/runs/{runId}/control` | Whether this dashboard can control the running scan, send it another instruction, or resume it from a pause. |
| `POST /api/runs/{runId}/instructions` | Send `{"prompt":"..."}` to the active Strix coordinator. Requires an interactive scan launched by this dashboard; Strix confirms delivery before the API returns success. |
| `POST /api/runs/{runId}/pause` | Pause the verified Strix process tree for an active scan launched by this dashboard. |
| `POST /api/runs/{runId}/resume` | Resume a paused managed scan. |

`GET /api/runs/{runId}/status` returns:

```json
{
  "id": "scan-123",
  "status": "completed",
  "completed": true,
  "finished": true,
  "startTime": "2027-01-01T09:00:00.000Z",
  "endTime": "2027-01-01T09:30:00.000Z",
  "lastUpdated": "2027-01-01T09:30:01.000Z",
  "findings": 3,
  "hasReport": true,
  "warnings": []
}
```

`completed` means the run has a successful completion status recorded by Strix. `finished` also covers failed, stopped, cancelled, interrupted, and other terminal statuses, or a recorded end time. For an integration that needs a **successful completed scan**, check `completed`; for one that only needs to know whether the run ended, check `finished`. The fields come from files in the selected scan directory, not from a live Strix API.

`GET /api/runs/{runId}/control` returns `controllable`, `canInstruct`, `paused`, `instructionMode` (`interactive`, `headless`, or `unmanaged`), `instructionError` when the viewer connection fails, and the managed job `status`. Controls are offered only while this dashboard can verify the scan's process identity and its run is active. A headless `strix -n` job can be paused and resumed, but it cannot accept a mid-scan instruction. Interactive scans need a live connection to Strix's local viewer before `canInstruct` becomes true. A live instruction can contain up to 4,000 characters. Pause and resume use operating-system process signals; external requests or processes already started by Strix may finish while its coordinator is paused.

## Queue and launch requests

| Request | Response or effect |
| --- | --- |
| `GET /api/queue` | `{ maxConcurrent, jobs, worker, safety }`: the whole persistent queue, worker `{ running, pid }`, and launch safety state. |
| `GET /api/jobs` | `{ "jobs": [...] }`: all queued, active, and past jobs. |
| `GET /api/jobs/{jobId}` | One job's fields plus `progress`, the associated run-status object when its `runId` has been identified and can be read; otherwise `progress` is `null`. |
| `POST /api/jobs` | Queue `{"target":"..."}` or `{"targets":["...", "..."]}`, optionally with `baseCommand`, `instructionPreset`, and `customPrompt`. Returns a queue snapshot with HTTP `201`. |
| `PATCH /api/jobs/{jobId}` | Move a waiting job with `{"toIndex":0}`; `0` is the front of the waiting queue. |
| `DELETE /api/jobs/{jobId}` | Remove a waiting job. |
| `GET /api/settings` | `{ maxConcurrent, worker, safety }`. |
| `PATCH /api/settings` | Save `{"maxConcurrent":2}` (accepted range: 1–16). Returns a queue snapshot. |

A job has an `id`, `target`, `baseCommand`, `instructionPreset`, `customPrompt`, `status`, `createdAt`, `startedAt`, `endedAt`, `runId`, `error`, `exitCode`, and `position`. `position` is a zero-based waiting position for `queued` jobs and `null` otherwise. The usual job statuses are `queued`, `starting`, `running`, `completed`, and `failed`. A newly launched job may have no `runId` until its Strix result folder appears and is matched to the target.

`safety.blocked` tells you whether the next launch would be held, even when nothing is queued yet. `safety.activeRuns` identifies active run folders and, on Linux, detectable external Strix processes; `safety.reason` appears when scan status or processes cannot be verified. The current safety policy starts queued jobs **serially**, even if `maxConcurrent` is greater than one. See [Scan lifecycle](scan-lifecycle.md) for the process rules.

The queue's `job.status` tracks the launcher process. The nested `progress.status`, `progress.completed`, and `progress.finished` describe the associated Strix run's recorded files. Do not assume `job.status === "completed"` alone proves that `run.json` recorded a successful completion. Strix may exit with code `2` when it finds vulnerabilities; an exit code of `2` by itself is not a launch failure.

Launching requires a selected folder named `strix_runs`, an available Kitty executable, and a resolvable executable in `baseCommand`. The default base command is interactive `strix`. `POST /api/jobs` accepts 1–500 nonempty targets (up to 2,048 characters each). `instructionPreset` may be `""` (the default), `"one"`, `"two"`, or `"three"`; the nonempty choices ask Strix to use at most that many agents at a time. `customPrompt` is optional free text. When both are supplied, both instructions are sent to Strix on launch through its `--instruction` option. These are instructions to Strix's agents; they do not change the dashboard's scan queue limit. The command is parsed into arguments, not run through a shell; shell operators are rejected. `PATCH` and `DELETE` affect only jobs that are still `queued`.

Example requests:

```sh
curl -sS http://127.0.0.1:4173/api/queue

curl -sS -X POST http://127.0.0.1:4173/api/jobs \
  -H 'Content-Type: application/json' \
  -d '{"targets":["your-app.example","./my-app"],"baseCommand":"strix --scan-mode quick","instructionPreset":"two","customPrompt":"Prioritize the authentication flow."}'

curl -sS http://127.0.0.1:4173/api/jobs/JOB_ID

curl -sS -X PATCH http://127.0.0.1:4173/api/jobs/JOB_ID \
  -H 'Content-Type: application/json' -d '{"toIndex":0}'
```

## Logs

`GET /api/runs/{runId}/log` reads at most 64 KiB. Without an `offset`, it returns the current tail. Its JSON includes `text`, `offset`, `nextOffset`, `size`, `fileId`, `reset`, and `modified`. To follow the log, pass the previous `nextOffset` as the next request's `offset` and repeat `fileId`:

```text
/api/runs/RUN_ID/log?offset=NEXT_OFFSET&fileId=FILE_ID
```

Offsets count **bytes**, not characters. Append the returned `text` when `reset` is false. If `reset` is true, the file changed or the cursor is past its end: replace your buffered text with the returned tail and continue from its new `nextOffset`. This cursor survives a web-server restart.

`GET /api/runs/{runId}/log/search` accepts `q` (case-insensitive text), `level`, `from`, `to`, `offset`, `limit`, and `fileId`. `level` may be `TRACE`, `DEBUG`, `INFO`, `SUCCESS`, `WARN`, `WARNING`, `ERROR`, or `CRITICAL`. `from` and `to` must be ISO timestamps with an explicit time-zone offset or `Z`; timestamps in log lines without a time zone are interpreted in the server's local time zone. The default limit is 50 matches; the maximum is 100. Results contain a line `snippet`, byte `offset` and `endOffset`, parsed `timestamp` and `level` when available, `truncated`, and up to two neighboring lines before and after. The response also contains `hasMore`, `nextOffset`, `scannedThrough`, `size`, `fileId`, and `modified`.

For the next search page, send the returned `nextOffset` and `fileId` with the same filters. `nextOffset` is `null` after the final page. A replaced file or a cursor beyond its new size returns HTTP `409`; restart the search from offset `0`.

## Agent events and raw files

`GET /api/runs/{runId}/agents` supports `agent`, `q`, `type`, `order`, `offset`, and `limit`. `type` is one of `message`, `function_call`, `function_call_output`, or `reasoning`; `order` is `desc` by default or `asc`. Results are ordered by database message ID. The default page size is 20, with a maximum of 50. The response includes `events`, `total`, `limit`, `offset`, `start`, `size`, and `agent` metadata (`null` unless an agent is selected). Each event includes its ID, agent ID, time, type, role, tool name, text, length, and truncation/search-position fields.

List responses show at most 4,096 characters of each event. To read a long event in parts, request the event by ID and character start offset: `/api/runs/RUN_ID/agents?event=EVENT_ID&start=0`. Each part contains up to 32,768 characters. Advance `start` by the returned `size` until the event is no longer `truncated`. A search can match beyond the preview; use the event's `matchStart` to jump to the matching part.

| Request | Use |
| --- | --- |
| `GET /api/file?run={runId}&path={relativePath}` | Stream an artifact from a run. Text files are sent as plain text; binary files as octet-stream. Add `download=1` for a download disposition. |
| `GET /api/table?run={runId}&path=.state/agents.db&table=agent_messages` | Page through raw agent messages; `agent_sessions` is also allowed. Supports `session`, `offset`, and `limit` (1–100; default 50). Returns `{ table, columns, total, offset, limit, rows }`. |

File paths are relative to the run folder and must use `/` separators. The server refuses path traversal and does not follow symlinks into other locations.

## Errors

API errors have a JSON body such as `{"error":"Invalid queue position."}`. Common statuses are `400` for malformed inputs, `403` for rejected Host or cross-site requests, `404` for missing files or jobs, `409` for a conflicting job change or stale log-search cursor, `413` for an oversized request/log, `422` for an invalid queue state or unreadable agent database, and `503` if the queue worker cannot respond. JSON mutation bodies are limited to 256 KiB.
