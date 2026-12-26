# Low-level design: ingestion and screening

Written after the build, from the code. The system view is in [hld.md](hld.md).

## 1. Data model

| Table | Key columns | Notes |
|---|---|---|
| `filings` | `filing_id`, `instrument_id`, `filed_at`, `source_ref`, `content_hash` | UNIQUE (`source_id`, `source_ref`, `content_hash`) |
| `financial_facts` | `instrument_id`, `basis`, `fiscal_year`, `period_type`, `line_item`, `currency`, `value`, `known_from`, `filing_id` | UNIQUE (`instrument_id`, `basis`, `fiscal_year`, `period_type`, `line_item`, `known_from`) |
| `metric_values` | the same identity plus `metric_code`, `value`, `inputs[]` | Derived; rebuilt after each run |
| `ingestion_runs` | `run_id`, `outcome`, `rows_written`, `rows_rejected` | One row per cycle |
| `ingestion_rejections` | `run_id`, `instrument_ref`, `reason`, `reason_class` | Why data was refused |

`value` is `numeric(20,4)` and Python uses `Decimal`, never float. A trigger
(`refuse_mutation`) blocks UPDATE and DELETE on filings and facts.

Index for as-of reads: (`instrument_id`, `basis`, `fiscal_year`, `period_type`,
`line_item`, `known_from DESC`).

## 2. Source interface

```python
class FilingSource(Protocol):
    source_id: str
    key_scheme: str      # e.g. SEC_CIK
    def fetch_filings(self, ref, since, until) -> Iterator[FilingDocument | Rejection]: ...
```

`ReportedFact` validates itself on construction (basis, period type, date span,
Decimal value, currency), so an invalid fact cannot reach the writer. A bad
item is returned as a `Rejection` instead of raising, so one document cannot
stop a company's load.

## 3. Daily ingestion

```mermaid
sequenceDiagram
    participant J as Job
    participant S as SEC adapter
    participant D as PostgreSQL
    J->>D: insert ingestion_runs, commit
    J->>D: load known accession numbers
    loop each tracked company
        J->>S: fetch_filings(ref, last 2 years)
        S-->>J: filings or rejections
        J->>D: insert new filings and changed facts
        J->>D: commit, or rollback this company
    end
    J->>D: refresh_metric_values()
    J->>D: record rejections and run outcome, commit
```

- **Outcome:** `SUCCESS` if nothing failed, `PARTIAL` if some companies failed,
  `FAILED` if all did.
- **Already parsed:** a filing whose accession number is known is skipped.
- **Overlap:** the workflow's concurrency group prevents two scheduled cycles
  at once.
- **Metric refresh:** delete and insert in one transaction, so readers see the
  old rows until it commits.

## 4. The write rule

Insert a fact only if it differs from the latest stored version of the same
identity.

```sql
WITH latest AS (
    SELECT value FROM financial_facts
    WHERE  <same instrument, basis, year, period, line item, currency>
    ORDER  BY known_from DESC LIMIT 1
)
INSERT INTO financial_facts (...)
SELECT ... WHERE NOT EXISTS (
    SELECT 1 FROM latest WHERE latest.value IS NOT DISTINCT FROM %(value)s
);
```

A unique constraint on the value would be wrong: 1000, then 900, then 1000 is a
real sequence, and the third version must be kept.

## 5. As-of reads

```sql
SELECT DISTINCT ON (instrument_id, basis, fiscal_year, period_type, line_item) *
FROM   financial_facts
WHERE  known_from <= :as_of
ORDER  BY instrument_id, basis, fiscal_year, period_type, line_item, known_from DESC;
```

Two filters are needed for an honest past screen. `facts_as_of` limits the
figures to those known by then. `universe_as_of` limits the companies to those
that had filed and were not delisted by then.

## 6. API

| Endpoint | Purpose |
|---|---|
| `GET /api/v1/screen?fy&currency&as_of&c=METRIC:op:value&limit` | Run a screen |
| `GET /api/v1/company/[id]?as_of` | One company's facts and metrics |
| `GET /api/v1/explain?facts=1,2` | Filings behind a number (up to 50 facts) |
| `GET /api/v1/meta` | Metrics, years and currencies |
| `GET /api/v1/health` | 200 if fresh, 503 if stale or unmonitored |

Screen rules: `op` is one of `gte gt lte lt eq ne`; 1 to 8 conditions; `limit`
counts companies, defaults to 200 and is capped at 500. Each condition is its
own `EXISTS`, so a company missing a metric fails that condition. The limit is
applied to the matching company ids before their metric rows are joined, so a
company is never returned with only some of its metrics. Errors: 400 for
rejected input (including a bad `limit` or `as_of`), 404 for an unknown
company, 500 otherwise. Screen, company, explain and meta responses carry data
freshness.

## 7. Testing

The suite runs against a real PostgreSQL, because lookahead and silent
overwrites do not show up with mocks. CI enforces an 80% coverage floor. The
source adapter takes an injectable `fetch`, so tests use cached JSON.

## 8. Known issues

| Issue | Evidence | Fix |
|---|---|---|
| Out-of-order history can be lost | From the SQL: an older filing arriving late is compared with the newest version, not the one before its own date, so an equal value is skipped | Compare with the latest version where `known_from <=` the new one |
| Concurrent manual and scheduled runs | The write rule is check-then-insert with no lock | Take an advisory lock per company |
