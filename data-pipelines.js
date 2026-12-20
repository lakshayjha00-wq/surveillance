const crypto = require('crypto');
const {
  db,
  initDB,
  persistNormalizedBatch,
  setSourceStatus,
} = require('./satellite-db');
const { getCrisisZones } = require('./lib/crisis-zones');
const { haversineKm } = require('./lib/haversine');
const { registerJob, runJob } = require('./lib/job-monitor');
const { getGdeltEvents, getNewsFeed, getWeatherEvents, getEarthquakes } = require('./lib/osiris-feeds');
const { normalizeSourceRecord } = require('./src/core/source-registry');
const { createSourceAdapter } = require('./src/core/source-adapter');

const INGESTION_INTERVAL_MS = 10 * 60 * 1000;
const MAX_EVENT_AGE_MS = 7 * 24 * 60 * 60 * 1000;
function createPipelineAdapter({ id, name, sourceKey, fetch }) {
  return {
    ...createSourceAdapter({
      id,
      fetch,
      normalize: (record, overrides) => normalizeSourceRecord(sourceKey, record, overrides),
      maxRetries: 1,
      baseDelayMs: 300,
      maxDelayMs: 2000,
    }),
    name,
  };
}

const PIPELINE_FEEDS = [
  createPipelineAdapter({
    id: 'rss-news-feed',
    name: 'RSS news feed',
    sourceKey: 'rss',
    fetch: getNewsFeed,
  }),
  createPipelineAdapter({
    id: 'nasa-eonet-feed',
    name: 'NASA EONET feed',
    sourceKey: 'eonet',
    fetch: getWeatherEvents,
  }),
  createPipelineAdapter({
    id: 'gdelt-conflict-feed',
    name: 'GDELT conflict feed',
    sourceKey: 'gdelt',
    fetch: getGdeltEvents,
  }),
  createPipelineAdapter({
    id: 'usgs-earthquake',
    name: 'USGS Earthquake Hazards Program',
    sourceKey: 'usgs',
    fetch: () => getEarthquakes(2.5),
  }),
];
const OPTIONAL_PIPELINES = [
  { id: 'traffic-incident-feed', name: 'Traffic incident feed', status: 'not_configured' },
];
const ZONE_CENTROID_PRECISION = 'ZONE_CENTROID_KEYWORD_MATCH';

const ZONE_KEYWORDS = {
  'CZ-UKR-DONBAS': ['ukraine', 'donbas', 'donetsk', 'luhansk', 'zaporizhzhia'],
  'CZ-ISR-LEVANT': ['israel', 'lebanon', 'levant', 'golan', 'litani'],
  'CZ-TWN-STRAIT': ['taiwan', 'taiwan strait', 'pla', 'median line'],
  'CZ-RED-SEA': ['red sea', 'bab al-mandeb', 'houthi', 'yemen'],
  'CZ-SDN-HORN': ['sudan', 'khartoum', 'rsf', 'saf'],
  'CZ-KOR-DMZ': ['korean peninsula', 'north korea', 'south korea', 'dmz', 'dprk'],
};

function runDb(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function onRun(err) {
      if (err) return reject(err);
      resolve(this);
    });
  });
}

function queryDb(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
  });
}

async function ensureColumn(table, name, definition) {
  const columns = await queryDb(`PRAGMA table_info(${table})`);
  if (columns.some((column) => column.name === name)) return;
  await runDb(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
}

async function initPipelinesSchema() {
  await initDB();
  const schema = [
    `CREATE TABLE IF NOT EXISTS news_articles (
      id TEXT PRIMARY KEY, zone_id TEXT, headline TEXT, source TEXT, timestamp INTEGER,
      lat REAL, lon REAL, source_url TEXT, location_precision TEXT, event_json TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS weather_reports (
      id TEXT PRIMARY KEY, zone_id TEXT, condition TEXT, visibility_km REAL, temp_c REAL, timestamp INTEGER,
      lat REAL, lon REAL, event_title TEXT, event_category TEXT, source TEXT, source_url TEXT,
      location_precision TEXT, event_json TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS traffic_incidents (
      id TEXT PRIMARY KEY, zone_id TEXT, status TEXT, road_name TEXT, timestamp INTEGER,
      lat REAL, lon REAL, source TEXT, source_url TEXT, location_precision TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS conflict_assessments (
      id TEXT PRIMARY KEY, zone_id TEXT, assessment_summary TEXT, risk_level TEXT, timestamp INTEGER,
      lat REAL, lon REAL, source TEXT, source_url TEXT, location_precision TEXT, event_json TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS graph_edges (
      id TEXT PRIMARY KEY, source_id TEXT, target_id TEXT, relation_type TEXT, timestamp INTEGER, weight REAL
    )`,
  ];

  for (const statement of schema) await runDb(statement);

  const migrations = {
    news_articles: [
      ['source_url', 'TEXT'],
      ['location_precision', 'TEXT'],
      ['event_json', 'TEXT'],
    ],
    weather_reports: [
      ['event_title', 'TEXT'],
      ['event_category', 'TEXT'],
      ['source', 'TEXT'],
      ['source_url', 'TEXT'],
      ['location_precision', 'TEXT'],
      ['event_json', 'TEXT'],
    ],
    traffic_incidents: [
      ['source', 'TEXT'],
      ['source_url', 'TEXT'],
      ['location_precision', 'TEXT'],
      ['event_json', 'TEXT'],
    ],
    conflict_assessments: [
      ['source', 'TEXT'],
      ['source_url', 'TEXT'],
      ['location_precision', 'TEXT'],
      ['event_json', 'TEXT'],
    ],
  };

  for (const [table, columns] of Object.entries(migrations)) {
    for (const [name, definition] of columns) {
      await ensureColumn(table, name, definition);
    }
  }
}

function stableId(prefix, value) {
  const digest = crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 24);
  return `${prefix}-${digest}`;
}

function parseTimestamp(value) {
  if (!value) return null;
  const gdeltDate = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/.exec(String(value));
  if (gdeltDate) {
    const parsed = Date.UTC(
        Number(gdeltDate[1]),
        Number(gdeltDate[2]) - 1,
        Number(gdeltDate[3]),
        Number(gdeltDate[4]),
        Number(gdeltDate[5]),
        Number(gdeltDate[6])
      );
    const date = new Date(parsed);
    if (
      date.getUTCFullYear() !== Number(gdeltDate[1]) ||
      date.getUTCMonth() !== Number(gdeltDate[2]) - 1 ||
      date.getUTCDate() !== Number(gdeltDate[3]) ||
      date.getUTCHours() !== Number(gdeltDate[4]) ||
      date.getUTCMinutes() !== Number(gdeltDate[5]) ||
      date.getUTCSeconds() !== Number(gdeltDate[6])
    ) return null;
    return parsed;
  }

  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function matchingZones(text, zones) {
  const normalized = String(text || '').toLowerCase();
  return zones.filter((zone) => (ZONE_KEYWORDS[zone.id] || []).some((keyword) => {
    if (keyword.length <= 4) {
      return new RegExp(`\\b${keyword}\\b`).test(normalized);
    }
    return normalized.includes(keyword);
  }));
}

function isRecent(timestamp, now) {
  return timestamp !== null && timestamp <= now && now - timestamp <= MAX_EVENT_AGE_MS;
}

async function insertNewsArticles(feed, zones, now, normalize = (record, overrides) =>
  normalizeSourceRecord('rss', record, overrides)) {
  let inserted = 0;
  const normalizedEvents = [];
  for (const article of feed?.articles || []) {
    const timestamp = parseTimestamp(article.pubDate);
    if (!article.title || !article.link || !isRecent(timestamp, now)) continue;

    for (const zone of matchingZones(`${article.title} ${article.description || ''}`, zones)) {
      const id = stableId('NEWS', `${article.link}:${zone.id}`);
      const location = getZoneCentroidLocation(zone);
      const event = normalize(article, {
        id: `${article.source || 'RSS'}:${article.id || article.link}:${zone.id}`,
        type: 'intelligence_report',
        geometry: { type: 'Point', coordinates: [location.lon, location.lat] },
        locationPrecision: 'zone_centroid',
        dataStatus: 'inferred',
        attributes: {
          article,
          matchedZoneId: zone.id,
          locationInference: 'keyword_match_to_zone_centroid',
          publishedAt: article.pubDate || null,
        },
      });
      normalizedEvents.push(event);
      const result = await runDb(
        `INSERT OR IGNORE INTO news_articles
          (id, zone_id, headline, source, timestamp, lat, lon, source_url, location_precision, event_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          zone.id,
          article.title,
          article.source || 'RSS',
          timestamp,
          location.lat,
          location.lon,
          article.link,
          location.precision,
          JSON.stringify(event),
        ]
      );
      inserted += result.changes;
    }
  }
  await persistNormalizedBatch({ events: normalizedEvents });
  return inserted;
}

async function insertWeatherEvents(feed, zones, now, normalize = (record, overrides) =>
  normalizeSourceRecord('eonet', record, overrides)) {
  if (feed?.degraded) return 0;

  let inserted = 0;
  const normalizedEvents = [];
  for (const event of feed?.events || []) {
    const timestamp = parseTimestamp(event.date);
    if (
      event.lat == null ||
      event.lon == null ||
      !Number.isFinite(Number(event.lat)) ||
      !Number.isFinite(Number(event.lon)) ||
      !isRecent(timestamp, now)
    ) continue;

    const eventZones = zones.filter((zone) =>
      haversineKm(Number(event.lat), Number(event.lon), zone.center.lat, zone.center.lon) <= zone.radius_km
    );

    for (const zone of eventZones) {
      const sourceUrl = event.link || event.sources?.[0]?.url;
      if (!sourceUrl) continue;
      const id = stableId('WTH', `${event.id}:${zone.id}`);
      const categories = Array.isArray(event.categories) ? event.categories : [];
      const normalizedEvent = normalize(event, {
        type: 'natural_event',
        geometry: { type: 'Point', coordinates: [Number(event.lon), Number(event.lat)] },
        locationPrecision: 'reported_coordinate',
        dataStatus: 'observed',
        attributes: { event, matchedZoneId: zone.id },
      });
      normalizedEvents.push(normalizedEvent);
      const result = await runDb(
        `INSERT OR IGNORE INTO weather_reports
          (id, zone_id, condition, visibility_km, temp_c, timestamp, lat, lon,
           event_title, event_category, source, source_url, location_precision, event_json)
         VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          zone.id,
          categories.join(', ') || event.title || 'Natural event',
          timestamp,
          Number(event.lat),
          Number(event.lon),
          event.title || '',
          categories.join(', '),
          feed.source || 'NASA EONET',
          sourceUrl,
          'EVENT_COORDINATE',
          JSON.stringify(normalizedEvent),
        ]
      );
      inserted += result.changes;
    }
  }
  await persistNormalizedBatch({ events: normalizedEvents });
  return inserted;
}

async function insertConflictEvents(feed, zones, now, normalize = (record, overrides) =>
  normalizeSourceRecord('gdelt', record, overrides)) {
  if (feed?.degraded) return 0;

  let inserted = 0;
  const normalizedEvents = [];
  for (const event of feed?.events || []) {
    const timestamp = parseTimestamp(event.seendate);
    if (!event.title || !event.url || !isRecent(timestamp, now)) continue;

    for (const zone of matchingZones(event.title, zones)) {
      const id = stableId('CFL', `${event.url}:${zone.id}`);
      const location = getZoneCentroidLocation(zone);
      const normalizedEvent = normalize(event, {
        id: `GDELT:${event.id || event.url}:${zone.id}`,
        type: 'intelligence_report',
        geometry: { type: 'Point', coordinates: [location.lon, location.lat] },
        locationPrecision: 'zone_centroid',
        dataStatus: 'inferred',
        attributes: {
          report: event,
          matchedZoneId: zone.id,
          locationInference: 'keyword_match_to_zone_centroid',
          publishedAt: event.seendate || null,
        },
      });
      normalizedEvents.push(normalizedEvent);
      const result = await runDb(
        `INSERT OR IGNORE INTO conflict_assessments
          (id, zone_id, assessment_summary, risk_level, timestamp, lat, lon,
           source, source_url, location_precision, event_json)
         VALUES (?, ?, ?, 'UNASSESSED', ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          zone.id,
          event.title,
          timestamp,
          location.lat,
          location.lon,
          `GDELT${event.source ? ` / ${event.source}` : ''}`,
          event.url,
          location.precision,
          JSON.stringify(normalizedEvent),
        ]
      );
      inserted += result.changes;
    }
  }
  await persistNormalizedBatch({ events: normalizedEvents });
  return inserted;
}

async function insertEarthquakeEvents(feed, now, normalize = (record, overrides) =>
  normalizeSourceRecord('usgs', record, overrides)) {
  if (feed?.degraded) return 0;
  let inserted = 0;
  const normalizedEvents = [];
  for (const earthquake of feed?.earthquakes || []) {
    const observedAt = Number.isFinite(Number(earthquake.time))
      ? new Date(Number(earthquake.time)).toISOString()
      : null;
    const timestamp = observedAt ? Date.parse(observedAt) : null;
    if (!earthquake.id || !isRecent(timestamp, now)) continue;
    const normalizedEvent = normalize(earthquake, {
      type: 'earthquake',
      geometry: { type: 'Point', coordinates: [Number(earthquake.lon), Number(earthquake.lat)] },
      locationPrecision: 'reported_coordinate',
      dataStatus: 'observed',
      attributes: {
        magnitude: earthquake.mag,
        depthKm: earthquake.depth_km,
        place: earthquake.place,
        publishedAt: earthquake.updated ? new Date(Number(earthquake.updated)).toISOString() : null,
      },
    });
    normalizedEvents.push(normalizedEvent);
  }
  if (normalizedEvents.length) {
    const result = await persistNormalizedBatch({ events: normalizedEvents });
    inserted = result.events;
  }
  return inserted;
}

function getZoneCentroidLocation(zone) {
  return {
    lat: zone.center.lat,
    lon: zone.center.lon,
    precision: ZONE_CENTROID_PRECISION,
    observed: false,
  };
}

function summarizePipelineHealth(pipelines, timestamp = Date.now()) {
  const degraded = Object.values(pipelines).some((pipeline) =>
    pipeline.required && pipeline.status !== 'healthy'
  );
  return { timestamp, degraded, pipelines };
}

async function ingestSourceBackedData(zones = getCrisisZones(), feeds = PIPELINE_FEEDS) {
  const now = Date.now();
  const sources = await Promise.allSettled(feeds.map(({ id, fetch }) =>
    runJob(id, async () => {
      const result = await fetch();
      const count = result?.count ?? result?.articles?.length ?? result?.events?.length ?? 0;
      const status = result?.degraded ? 'degraded' : 'healthy';
      return {
        ...result,
        detail: `${count} records returned; feed status ${status}${result?.error ? `: ${result.error}` : ''}`,
      };
    })
  ));

  const feedResults = [];
  const pipelines = {};
  for (const [index, result] of sources.entries()) {
    const { id, name } = feeds[index];
    const adapterStatus = feeds[index].getStatus?.();
    if (result.status === 'rejected') {
      pipelines[id] = {
        name,
        status: adapterStatus?.status || 'unavailable',
        required: true,
        count: 0,
        error: adapterStatus?.lastError || result.reason?.message || String(result.reason),
      };
      feedResults[index] = null;
    } else {
      const feed = result.value;
      const count = feed?.count ?? feed?.articles?.length ?? feed?.events?.length ?? 0;
      pipelines[id] = {
        name,
        status: adapterStatus?.status || (feed?.degraded ? 'degraded' : 'healthy'),
        required: true,
        count,
        error: adapterStatus?.lastError || (feed?.degraded ? (feed.error || 'Source returned degraded data') : null),
      };
      feedResults[index] = feed;
    }

    if (feeds[index].getStatus) {
      await setSourceStatus({
        id,
        provider: name,
        status: adapterStatus.status,
        lastAttemptAt: adapterStatus.lastAttemptAt,
        lastSuccessAt: adapterStatus.lastSuccessAt,
        nextRetryAt: adapterStatus.nextRetryAt,
        lastError: adapterStatus.lastError,
      });
    }
  }

  const insertionTasks = [
    () => insertNewsArticles(feedResults[0], zones, now, feeds[0]?.normalize),
    () => insertWeatherEvents(feedResults[1], zones, now, feeds[1]?.normalize),
    () => insertConflictEvents(feedResults[2], zones, now, feeds[2]?.normalize),
  ];
  const usgsIndex = feeds.findIndex((feed) => feed.id === 'usgs-earthquake');
  if (usgsIndex >= 0) {
    insertionTasks.push(() =>
      insertEarthquakeEvents(feedResults[usgsIndex], now, feeds[usgsIndex]?.normalize)
    );
  }
  const insertions = [];
  for (const insert of insertionTasks) {
    try {
      insertions.push({ status: 'fulfilled', value: await insert() });
    } catch (reason) {
      insertions.push({ status: 'rejected', reason });
    }
  }

  const inserted = insertions.map((result, index) => {
    const id = feeds[index].id;
    if (result.status === 'rejected') {
      pipelines[id].status = 'failed';
      pipelines[id].error = result.reason?.message || String(result.reason);
      return 0;
    }
    pipelines[id].inserted = result.value;
    return result.value;
  });
  for (const optional of OPTIONAL_PIPELINES) {
    pipelines[optional.id] = {
      name: optional.name,
      status: optional.status,
      required: false,
      count: 0,
      inserted: 0,
      error: null,
    };
  }

  const detail = Object.values(pipelines)
    .map((pipeline) => `${pipeline.name}: ${pipeline.status}`)
    .join('; ') +
    `. Inserted ${inserted[0] || 0} news, ${inserted[1] || 0} natural-event, ` +
    `${inserted[2] || 0} conflict, and ${inserted[3] || 0} earthquake records.`;
  lastPipelineHealth = summarizePipelineHealth(pipelines, now);

  return { ...lastPipelineHealth, detail };
}

function getPipelineHealth() {
  return lastPipelineHealth;
}

let ingestionTimer = null;
let lastPipelineHealth = null;

function startPipelineIngestion() {
  if (ingestionTimer) return;
  console.log('[PIPELINES] Starting source-backed ingestion for news, natural events, and conflict coverage.');
  registerJob('source-backed-pipeline-ingestion', {
    name: 'Source-backed pipeline ingestion',
    intervalMs: INGESTION_INTERVAL_MS,
  });
  for (const { id, name } of PIPELINE_FEEDS) {
    registerJob(id, { name, intervalMs: INGESTION_INTERVAL_MS });
  }

  runJob('source-backed-pipeline-ingestion', () => ingestSourceBackedData())
    .catch(() => {});
  ingestionTimer = setInterval(() => {
    runJob('source-backed-pipeline-ingestion', () => ingestSourceBackedData())
      .catch(() => {});
  }, INGESTION_INTERVAL_MS);
}

module.exports = {
  initPipelinesSchema,
  startPipelineIngestion,
  ingestSourceBackedData,
  getPipelineHealth,
  getZoneCentroidLocation,
  matchingZones,
  parseTimestamp,
  insertEarthquakeEvents,
  summarizePipelineHealth,
};
