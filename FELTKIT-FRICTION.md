# FeltKit: missing features and friction (running list)

Kept while building this application on `@feltdb/feltkit` 0.6.14 / `create-feltkit` 0.6.14. Each entry states
what happened, the evidence, what this app did instead, and what would remove the friction. Newest at the bottom.
"Missing" = a capability FeltKit does not have; "Friction" = it exists but cost time.

| # | Kind | Area | What happened | Workaround here | What would fix it |
|---|---|---|---|---|---|
| 1 | Friction | Toolchain | FeltKit says it supports Node 26+; the build environment had 22 and 24. Everything ran on 24 with a warning on every command. | Used `/opt/node24`. | State the real floor, or a `feltkit doctor` verdict on whether 24 is safe. |
| 2 | Friction | Scaffold | The default template (`saaskit`) ships an eve agent and accounts that an AppBoundry artifact refuses. Which template builds for AppBoundry is only in one `--help` line. | Re-scaffolded from `tasks`. | `--target appboundry` on `create`, or a portability note per template. |
| 3 | Friction | Scaffold | `tasks` adds `@feltdb/webllm` and `@mlc-ai/web-llm` (an in-browser model) that nothing in the backend uses. | Removed them. | Make the in-browser model opt-in. |
| 4 | Missing | Integrations | `app.integration` attaches one credential to one header. Alpaca's API needs two (`APCA-API-KEY-ID`, `APCA-API-SECRET-KEY`). | Provider keys live in the gateway process's own environment, outside FeltKit custody. | Multi-part credentials (several headers from one stored secret), or a custom auth strategy for an integration. |
| 5 | Missing | Execution | No primitive for a long-lived inbound stream (a WebSocket feed). Functions are request-scoped; remote workers take discrete invocations, not continuous streams. | A separate gateway process calls `market.ingest` in batches with a `gateway`-role session. | A declared "source"/ingestor component: FeltKit supervises a stream client, restarts it, reports its health, and feeds a mutation. |
| 6 | Missing | Data | No retention for application collections: only FeltDB's journal (`history.retainOperations`) and the activity log have windows. Market data needs age-based purge and downsampling. | Bounded, incremental purge inside `market.ingest` plus a `retention.purge` capability (see `feltkit/retention.ts`). | Declarative per-collection retention (`retain: { field, maxAgeMs, keepIf }`) and an efficient range delete. |
| 7 | Missing | AppBoundry | Schedules are omitted in an artifact, so periodic maintenance (purge, revaluation) needs an outside caller. | Maintenance piggybacks on the gateway's ingest calls. | A host timer interface (the APPBOUNDRY doc lists it as future work). |
| 8 | Friction | Schema | `s.number({ exclusiveMinimum })` does not exist (found by `tsc`). | `minimum: 1e-12`. | Support `exclusiveMinimum`/`exclusiveMaximum` like JSON Schema. |
| 9 | Missing | Guest runtime | No locale data (`Intl`) and no digest in the guest. Trading sessions need New York time with DST; reproducible backtests need a content hash. | Hand-wrote the US DST rule (`shared/sessions.ts`) and SHA-256 (`shared/hash.ts`). | A `ctx.crypto.digest` and a time-zone offset table in the guest (no locale formatting needed). |
| 10 | Missing | Testing | `createTestApp({ clock: manualClock() })` exists, but it drives only leases and quotas: handlers have no `ctx.now`/`ctx.clock`, so code that must use time (quote freshness, order latency, day roll-over) reads `Date.now()` and cannot be driven by the test clock. | Tests build events relative to `Date.now()` and sleep 300 ms. | Expose the runtime clock to handlers (`ctx.now()`), honoured by `createTestApp({ clock })`. |
| 11 | Friction | AppBoundry | `visibility: "service"` is refused in an artifact, so gateway-only functions are published capabilities that roles must guard. | Every gateway function's `access` is a permission only the `gateway` role holds. | Host support for service principals, or a capability flag that hides a function from discovery without needing worker identity. |
| 12 | Friction | Data API | `ctx.db.find`'s object filter has no `in`; set membership needs `ctx.db.query` with `where`, which returns a page. | Used `query(..., { limit: 1000 })`. | `find(collection, { status: { in: [...] } })`. |
| 13 | Friction | Audit | `app.auditTrail` is read per subject (`history(subject, id)`). A cross-subject feed means `find` on the trail collection directly; that works but is not shown in the docs. | `ctx.db.find(trail, {}, { orderBy: at desc })`. | Document it, or add `trail.feed({ limit, subject?, type? })`. |
| 14 | Missing | Testing | Consequence of #10: retention code that ages records by wall-clock time (equity downsampling after 7 days) cannot be exercised through the public API, because records are stamped with `Date.now()`. | Live-bar purge is tested (bars carry venue time); valuation downsampling is **untested**. | Same as #10. |
| 15 | Friction | Data model | A "latest value" record overwritten every second (live quote, open bar) still writes one journal operation per write. Fine with the 100,000-operation bound, but the cost of state that is meant to be ephemeral is not visible. | Explicit `history.retainOperations`; one write per instrument per batch. | An ephemeral/state collection kind that is not journaled (or is journaled coalesced). |
| 16 | Friction | Docs | `docs/APPBOUNDRY.md` lists `approval: "required"` as supported in an artifact; `docs/GUARANTEES.md` says the AppBoundry build refuses it. The build settled it: it builds, and in the artifact agents and services are refused outright (no propose-and-approve lifecycle). | Relied on the build output and an artifact test. | Make the two docs agree. |
| 17 | Friction | AppBoundry | `appboundry run` documents `--feltdb local` as the default, but with `FELTDB_URL`/`FELTDB_MODE` in the environment (set for an unrelated Managed FeltDB) it chose managed and stopped asking for `FELTDB_TOKEN`. Starting an artifact could have pointed it at someone else's data. | `--feltdb local` and the variables unset for that process. | Never infer the backend from ambient variables, or say so loudly at start. |
| 18 | Friction | Deploy | On a headless Linux machine (a cloud container), `feltkit deploy --target appboundry` refuses to sign in: no OS credential store, and FeltKit (rightly) never writes tokens to files. Non-interactive runs also do not start the device sign-in; `feltkit login` must run first in the same keyring session. | Installed `libsecret-tools` + `gnome-keyring`, ran `feltkit login && feltkit deploy` inside one `dbus-run-session`. | A documented headless recipe, or an in-memory credential for one process that performs both steps. |
| 19 | Friction | Data API | `ctx.db.query` refuses a `limit` above 1,000 (it does not clamp). A capability that accepted a larger limit failed for every caller until it followed `nextCursor`. | Paged loop in `accounts.equity` with a regression test. | A `ctx.db.collect(query, { max })` helper that pages for you. |

## What became of each entry (FeltKit branch `claude/friction-fixes-1798353637`, rkendel1/feltkit)

Checked against FeltKit's source before changing anything. Four entries were wrong: the capability existed and was
hard to find. Details: `docs/FRICTION-TRADING-ENGINE.md` in rkendel1/feltkit.

| # | Outcome |
|---|---|
| 1 | Unchanged: one app working on Node 24 is not evidence enough to lower the floor (26). |
| 2 | Fixed: `create --help` says to start from `tasks` for AppBoundry. |
| 3 | **Wrong**: the in-browser model is intentional (Studio's optional browser inference loads it; docs/BROWSER-INFERENCE.md). Removing it here only removed that Studio option. |
| 4 | Design proposal (multi-part credentials). |
| 5 | Design proposal (supervised stream source). |
| 6 | Design proposal (collection retention). |
| 7 | AppBoundry runtime (timer interface). |
| 8 | `@appport/schema`. |
| 9 | **Wrong**: `sha256Hex` is exported from `@feltdb/feltkit` and `Temporal` has IANA time zones in the artifact. Now named in the build skill. `shared/hash.ts` and `shared/sessions.ts` here could use them. |
| 10, 14 | Fixed: `ctx.now()`, driven by `createTestApp({ clock })`. |
| 11 | AppBoundry runtime (service principals). |
| 12 | Fixed: `find(c, { status: { in: [...] } })`, on FeltKit and in artifacts. |
| 13 | Fixed: `trail.feed(ctx, { limit, subject, type })`. |
| 15 | Design proposal (FeltDB). |
| 16 | Fixed: GUARANTEES.md corrected. |
| 17 | AppBoundry runtime (backend chosen from ambient variables). |
| 18 | Fixed: `feltkit login` checks the store before asking for a code; headless recipe in the error and APPBOUNDRY.md. |
| 19 | **Mostly wrong**: `find(c, filter, { orderBy, limit })` already pages up to 10,000. `query()`'s refusal now says so. |

These are unreleased (after 0.6.14). This app stays on the published 0.6.14 until they ship.
