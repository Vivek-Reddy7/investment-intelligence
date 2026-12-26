# High-level design: point-in-time fundamentals screener

Written after the build, to describe the system as it is. The phase documents
in this folder record the decisions as they were made. Function-level detail is
in [lld.md](lld.md).

## 1. Problem

A user wants to know what a fundamentals screen would have returned on a past
date. Screeners that overwrite restated figures and drop delisted companies
cannot answer that: they use information nobody had at the time.

## 2. Requirements

**Functional**

1. Load company filings from SEC EDGAR once a day.
2. Screen companies by up to 8 metric conditions, today or as of a past date.
3. Trace any number back to the filing it came from.
4. Report when data is stale, including when the daily job did not run.

**Non-functional**

| Need | How the design meets it |
|---|---|
| History is never lost | Fact tables refuse UPDATE and DELETE |
| Safe to re-run | An unchanged value creates no new row |
| Page loads never call the data provider | Serving reads only our database |
| Runs on free tiers | One scheduled job, one database, one web app |

**Out of scope:** investment advice, public price data, real-time updates.

## 3. Components

```mermaid
flowchart LR
    SEC[SEC EDGAR<br/>companyfacts JSON]
    CRON[GitHub Actions<br/>scheduled daily]
    ING[Python ingestion<br/>adapter, validation, writer]
    DB[(PostgreSQL on Neon<br/>facts, filings, run log)]
    WEB[Next.js on Vercel<br/>pages and read API]
    USER[Browser or API client]
    MON[Uptime monitor<br/>not yet set up]

    CRON --> ING
    SEC --> ING
    ING --> DB
    DB --> WEB
    WEB --> USER
    MON -.-> WEB
```

| Component | Responsibility | Does not do |
|---|---|---|
| Source adapter | Turn provider JSON into validated domain objects or rejections | Touch the database |
| Writer | Store filings and facts idempotently | Decide what is valid |
| Database | Keep every version; compute as-of views and metrics | Call anything external |
| Web app | Serve screens, company pages, provenance, health | Write market data |

## 4. Data flow

1. The scheduled job asks the adapter for each tracked company's filings.
2. Invalid items become rejection records with a reason class.
3. New filings and changed values are inserted; nothing is edited.
4. Current metrics are recomputed into `metric_values`.
5. The run's outcome is written to `ingestion_runs`.
6. The web app reads `metric_values` for today, or computes from
   `metrics_as_of(date)` for a past date.

## 5. Key decisions

| Decision | Alternative rejected | Reason | Cost accepted |
|---|---|---|---|
| Append-only versions | Update rows in place | Past answers must stay reproducible | Storage grows; reads must pick a version |
| Transaction time = filing date | Time of ingestion | A backfill today would otherwise make all history "known today" | Depends on the source dating its claims |
| Adapter per provider | Parse inside the pipeline | A provider change breaks one file | An extra layer |
| Precomputed current metrics | Compute on every request | The common query is cheap | Past-date queries are still computed live |
| SEC EDGAR only | Commercial or exchange feeds | Free to reuse and records filing dates | About ten companies |
| One web app for UI and API | Separate API service | One deployment on a free tier | SQL lives in one service file so it can be split later |

## 6. Failure handling

| Failure | Effect | Handling |
|---|---|---|
| Provider returns an error for one company | That company is not updated | Recorded as a rejection; the run continues |
| Unexpected error in one company | Its transaction rolls back | Run marked PARTIAL, retried next day |
| Scheduler stops | No run, so no error to see | `/api/v1/health` returns 503 once data is older than expected |
| Database asleep (free tier) | Slow first request | 15 second connection timeout |

The health endpoint detects a stopped scheduler only if something calls it. An
external monitor is the open item.

## 7. Security

- The web app connects with a role that can read market data but not write it.
- Screen operators come from a fixed list, metric names are checked against the
  database, and values are passed as query parameters.
- Each request gets a Content-Security-Policy nonce.
- The public read API has no rate limiting of its own.

## 8. Scale

Today: nine companies with data, about 2,466 facts from a full backfill. Not
load-tested. What I would expect to break first, in order:

1. Past-date screens, which recompute metrics from all facts per request.
2. The daily job, which processes companies one at a time.
3. The full rebuild of `metric_values` after every run.
