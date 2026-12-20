# Surveillance

Node.js and CesiumJS geospatial surveillance dashboard.

## Requirements

- Node.js 20.12 or newer
- npm

## Local setup

```powershell
npm ci
Copy-Item .env.example .env
npm start
```

Set any provider credentials you have in `.env` before starting. AISStream and
NASA FIRMS credentials enable their respective feeds; Cesium Ion and Google
Maps credentials enable optional map features. The app starts without optional
credentials and reports unavailable provider data instead of inventing records.
OpenSky can use optional OAuth client credentials (`OPENSKY_CLIENT_ID` and
`OPENSKY_CLIENT_SECRET`) created in the OpenSky account portal. Without them,
the app limits global state-vector polling to about 15 minutes to stay within
the anonymous API quota; authenticated polling is limited to every two minutes.

`PORT` defaults to `3001`. `SATELLITES_DB_PATH` optionally selects the SQLite
database location; otherwise the application uses `satellites.db` in the
repository root. Runtime databases, `.env`, logs, and dependencies are excluded
from Git.

Historical storage is configurable with `EVENT_RETENTION_DAYS` (365),
`OBSERVATION_RETENTION_DAYS` (90), `ALERT_RETENTION_DAYS` (365), and
`INGESTION_BATCH_SIZE` (250). SGP4-derived satellite position history is sampled
at most once per object per hour by default; adjust
`SATELLITE_POSITION_HISTORY_INTERVAL_MS` to change that cadence. Expired data is
cleaned at startup and daily;
pending alerts and events attached to saved cases are retained. The SQLite
store keeps normalized events, source health, evidence links, and deduplicated
position observations alongside the existing current-state tables. Observation
timestamps come from the provider when available; records without a reliable
provider timestamp are not assigned a fabricated observation time.
Propagated satellite coordinates are marked as inferred and retain the TLE epoch
and snapshot ingestion time separately.

## Phase 04 unified intelligence API

The versioned read API is available at `/api/v1/events`, `/api/v1/events/:id`,
`/api/v1/history`, `/api/v1/search`, `/api/v1/sources/status`,
`/api/v1/coverage`, and `/api/v1/events/statistics`. Responses use an envelope
containing `success`, `data`, `metadata`, `pagination`, `coverage`, and `servedAt`.
Legacy APIs remain available unchanged.

FIRMS uses a configurable region set. Set `FIRMS_REGIONS` to a
comma-separated subset such as `middle_east,south_asia`; the default remains
`middle_east`. Supported keys are documented in `docs/data-coverage.md`.

The HTTP listener starts while required services initialize so liveness can be
checked independently. Readiness remains unavailable until initialization
succeeds:

- `GET /health/live`
- `GET /health/ready`

Required initialization failures are logged and readiness stays disabled.
Optional provider failures do not prevent startup.

## Development

```powershell
npm test
npm run check
```

Docker is not required for local development.

## Backend layout

- `server.js` composes services, the HTTP app, and the HTTP server.
- `src/core/` defines and validates the shared OSINT event contract and source adapters.
- `src/api/routes/` contains the flight, maritime, geospatial, and satellite routers.
- `src/realtime/websocket-server.js` owns WebSocket upgrade routing.
- `src/jobs/scheduler.js` provides idempotent interval scheduling.
- `src/bootstrap.js` starts the listener, initializes services, and enables readiness.
- `lib/` and the existing root feed modules hold internal services and shared API routes.

Event-producing endpoints keep their original response fields and add a
`normalizedEvents` array. Its GeoJSON coordinates are `[longitude, latitude]`;
source reliability, analytical confidence, and severity are distinct fields.
Keyword-matched reports use `locationPrecision: "zone_centroid"` and
`dataStatus: "inferred"`; simulated records are rejected by production
adapters.

## Phase 06 machine learning and data collection

The Python ML service provides one end-to-end USGS California earthquake-count
research forecast. It uses:

- documented USGS 2.5+ month GeoJSON data
- observed, published, and ingested timestamps
- a seven-day daily-count horizon
- a Python linear-trend model
- a persistence baseline with time-ordered holdout metrics
- 80% uncertainty intervals derived from holdout error
- versioned datasets, model artifacts, evaluations, and forecast runs
- promoted/candidate/archived model stages with promotion and rollback APIs

Start Docker services with:

```powershell
docker compose up --build
```

The ML API is available through the main app at `/api/v1/ml/*`. The source
registry and review queue are available at `/api/v1/sources/registry`,
`/api/v1/sources/reviews`, and the matching PATCH endpoint.

The dashboard's Forecast tab shows the source, horizon, uncertainty, model
version, dataset version, and measured MAE/RMSE. Forecasts are research
outputs; they do not predict exact earthquakes or guarantee future occurrence.

Run Python ML tests locally:

```powershell
npm run ml:test
```

See `docs/phase-06-progress.md` for observed evaluation results, resource
requirements, API details, and remaining work.
