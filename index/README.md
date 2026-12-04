# Company index

A daily crawl of public job boards (Greenhouse, Lever, Ashby) for the companies listed in `boards.csv`.
It produces one small file with open postings (title, location, date, remote flag, link; no descriptions),
which MyJobsDesk downloads instead of querying thousands of boards itself.

`.github/workflows/company-index.yml` runs it every day and uploads `index.json.gz` and `state.json`
to the release tagged `company-index`.

## Run locally

```
node index/build.js [--boards index/boards.csv] [--state prev/state.json] [--out index/out] [--limit 300] [--concurrency 16]
```

`--limit N` crawls an evenly spread sample of N boards (for a quick test). A full run takes several minutes.
Postings older than 60 days are dropped. Boards that fail 7 times in a row are skipped and re-checked once a week; only a 404 or an invalid answer counts as a failure, a busy server (429, 5xx, timeout) does not.
EU hosts of Greenhouse and Lever (`.eu`) are not supported yet.

## Files

`index.json.gz` is gzipped JSON:

```
{
  "version": 1,
  "builtAt": "ISO time",
  "boards": { "total": 0, "ok": 0, "failed": 0, "skippedDead": 0 },
  "companies": [ ["greenhouse", "slug", "Name"] ],
  "jobs": [ [companyIdx, "id", "Title", "Location; Other location", "YYYY-MM-DD" or "", 1 | 0 | null, "url"] ]
}
```

`companyIdx` points into `companies`. The remote flag is 1 (remote), 0 (on-site or hybrid) or null (unknown).
Dates are UTC days. Companies without open postings are left out.

`state.json` keeps the failure count per board (`{ "<ats>:<slug>": { "fails": 0, "lastOk": "YYYY-MM-DD" } }`)
and is passed to the next run with `--state`.

## Attribution

Company list: LastRound AI ATS Company Directory (https://datahub.io/lastroundai-hiring-data/lastroundai-hiring-data/ats-directory), CC BY 4.0, attribution to LastRound AI.
