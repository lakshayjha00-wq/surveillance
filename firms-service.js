const {
  db,
  initDB,
  persistNormalizedBatch,
  setSourceStatus,
  withTransaction,
} = require('./satellite-db');
const fetch = require('node-fetch');
const { registerJob, runJob } = require('./lib/job-monitor');
const { config } = require('./src/config/env');
const { normalizeSourceRecord } = require('./src/core/source-registry');
const { createSourceAdapter } = require('./src/core/source-adapter');
const { parseRegions, getRegion } = require('./src/config/regions');

const LOG_CATEGORY = 'FIRMS-SERVICE';
const log = (msg, level = 'info') => {
  const timestamp = new Date().toISOString();
  console.log(`[${timestamp}] [${LOG_CATEGORY}] [${level.toUpperCase()}] ${msg}`);
};

const DAY_RANGE = 1;

const SOURCES = [
  'MODIS_NRT',
  'VIIRS_SNPP_NRT',
  'VIIRS_NOAA20_NRT',
  'VIIRS_NOAA21_NRT'
];
const SYNC_INTERVAL_MS = 30 * 60 * 1000;
let syncTimer = null;
let starting = false;
let schemaPromise = null;

function acquisitionTimestamp(event) {
  if (!event.acq_date || event.acq_time === undefined || event.acq_time === null) return null;
  const dateParts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(event.acq_date));
  const paddedTime = String(event.acq_time).padStart(4, '0');
  if (!dateParts || !/^\d{4}$/.test(paddedTime)) return null;
  const year = Number(dateParts[1]);
  const month = Number(dateParts[2]);
  const day = Number(dateParts[3]);
  const hour = Number(paddedTime.slice(0, 2));
  const minute = Number(paddedTime.slice(2));
  if (hour > 23 || minute > 59) return null;
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) return null;
  return date.getTime();
}

const sourceAdapters = SOURCES.map((source) => createSourceAdapter({
  id: `nasa-firms-${source.toLowerCase()}`,
  fetch: async () => {
    if (!config.firmsMapKey) throw new Error('FIRMS_MAP_KEY is not configured');
    const regions = parseRegions(config.firmsRegions);
    const unique = new Map();
    for (const regionKey of regions) {
      const region = getRegion(regionKey);
      if (!region || !region.providerSupported) continue;
      const [west, south, east, north] = region.bbox;
      const url = `https://firms.modaps.eosdis.nasa.gov/api/area/csv/${config.firmsMapKey}/${source}/${west},${south},${east},${north}/${DAY_RANGE}`;
      const response = await fetch(url);
      if (!response.ok) {
        const error = new Error(`NASA FIRMS returned HTTP ${response.status}`);
        error.statusCode = response.status;
        throw error;
      }
      const csvText = await response.text();
      if (/invalid|unauthorized/i.test(csvText)) {
        throw new Error('NASA FIRMS rejected the configured credentials or request');
      }
      if (/no data available/i.test(csvText)) continue;
      for (const record of parseCSV(csvText)) {
        const key = [record.latitude, record.longitude, record.acq_date, record.acq_time, record.instrument].join('|');
        unique.set(key, record);
      }
    }
    return Array.from(unique.values());
  },
  normalize: (record) => normalizeSourceRecord('firms', {
    ...record,
    instrument: record.instrument || source,
    timestamp: acquisitionTimestamp(record),
  }),
  maxRetries: 2,
  baseDelayMs: 500,
  maxDelayMs: 5000,
}));

/**
 * Initializes the thermal_events table and unique index
 */
function initSchema() {
  if (schemaPromise) return schemaPromise;
  schemaPromise = initDB().then(() => new Promise((resolve, reject) => {
    if (!db) {
      return reject(new Error('Database connection is not available. Ensure satellite-db.js is initialized.'));
    }

    db.serialize(() => {
      // Create table
      db.run(`
        CREATE TABLE IF NOT EXISTS thermal_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          latitude REAL,
          longitude REAL,
          brightness REAL,
          confidence TEXT,
          timestamp INTEGER,
          sensor TEXT,
          acq_date TEXT,
          acq_time TEXT
        )
      `, (err) => {
        if (err) {
          log(`Failed to create thermal_events table: ${err.message}`, 'error');
          return reject(err);
        }

        // Create unique index to prevent duplicate entries
        db.run(`
          CREATE UNIQUE INDEX IF NOT EXISTS idx_thermal_events_unique 
          ON thermal_events (latitude, longitude, timestamp)
        `, (errIndex) => {
          if (errIndex) {
            log(`Failed to create unique index: ${errIndex.message}`, 'error');
            return reject(errIndex);
          }
          db.run('CREATE INDEX IF NOT EXISTS idx_thermal_events_timestamp ON thermal_events(timestamp DESC)', (timeIndexError) => {
            if (timeIndexError) return reject(timeIndexError);
            db.run('CREATE INDEX IF NOT EXISTS idx_thermal_events_sensor_time ON thermal_events(sensor, timestamp DESC)', (sourceIndexError) => {
              if (sourceIndexError) return reject(sourceIndexError);
              log('Database schema for thermal_events initialized successfully.', 'info');
              resolve();
            });
          });
        });
      });
    });
  })).catch((error) => {
    schemaPromise = null;
    throw error;
  });
  return schemaPromise;
}

/**
 * Simple CSV parser to convert FIRMS CSV string into an array of objects
 */
function parseCSV(csvText) {
  const lines = csvText.split(/\r?\n/).map(line => line.trim()).filter(line => line.length > 0);
  if (lines.length < 2) return [];

  const headers = lines[0].split(',').map(h => h.trim().toLowerCase());
  const records = [];

  for (let i = 1; i < lines.length; i++) {
    const values = lines[i].split(',').map(v => v.trim());
    if (values.length !== headers.length) continue;

    const record = {};
    for (let j = 0; j < headers.length; j++) {
      record[headers[j]] = values[j];
    }
    records.push(record);
  }
  return records;
}

/**
 * Helper to check if a confidence value represents a low confidence detection
 */
function isLowConfidence(confidence) {
  if (!confidence) return true;
  
  // If numeric (typically MODIS: 0-100)
  const numValue = parseFloat(confidence);
  if (!isNaN(numValue)) {
    return numValue < 30;
  }

  // If character code (typically VIIRS: l/low, n/nominal, h/high)
  const lowerConf = confidence.toLowerCase();
  return lowerConf === 'l' || lowerConf === 'low';
}

/**
 * Saves thermal events into the SQLite database
 */
function saveEventsToDb(events, source) {
  return (async () => {
    await initSchema();
    const validEvents = events.map((event) => ({
      ...event,
      timestamp: acquisitionTimestamp(event),
    })).filter((event) =>
      event.timestamp !== null &&
      Number.isFinite(Number(event.latitude)) &&
      Number.isFinite(Number(event.longitude))
    );
    if (validEvents.length === 0) return 0;

    const adapterIndex = SOURCES.indexOf(source);
    const adapter = sourceAdapters[adapterIndex];
    if (!adapter) throw new Error(`No NASA FIRMS adapter found for source "${source}"`);
    const normalizedEvents = validEvents.map((event) => adapter.normalize({
      ...event,
      sourceProduct: source,
    }));

    let insertedCount = 0;
    await withTransaction(async () => {
      for (let offset = 0; offset < validEvents.length; offset += config.ingestionBatchSize) {
        const batch = validEvents.slice(offset, offset + config.ingestionBatchSize);
        for (const event of batch) {
          const result = await new Promise((resolve, reject) => {
            db.run(
              `INSERT OR IGNORE INTO thermal_events
                (latitude, longitude, brightness, confidence, timestamp, sensor, acq_date, acq_time)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
              [
                Number(event.latitude),
                Number(event.longitude),
                Number(event.brightness),
                event.confidence,
                event.timestamp,
                event.instrument || 'UNKNOWN',
                event.acq_date,
                event.acq_time,
              ],
              function onRun(error) {
                if (error) return reject(error);
                resolve(this.changes);
              }
            );
          });
          insertedCount += result;
        }
      }
    });

    await persistNormalizedBatch({
      events: normalizedEvents,
      observations: normalizedEvents,
    });
    return insertedCount;
  })();
}

/**
 * Main fetch cycle for thermal events
 */
async function fetchAndIngest() {
  if (!config.firmsMapKey) {
    const error = 'FIRMS_MAP_KEY is not configured';
    log(`${error}; no thermal events were ingested.`, 'warning');
    for (const [index, adapter] of sourceAdapters.entries()) {
      adapter.setStatus('unavailable', error);
      await setSourceStatus({
        ...adapter.getStatus(),
        provider: `NASA FIRMS ${SOURCES[index]}`,
      });
    }
    return { degraded: true, detail: `${error}; no data was ingested` };
  }

  const configuredRegions = parseRegions(config.firmsRegions).join(', ');
  log(`Starting NASA FIRMS API sync cycle for regions: ${configuredRegions || 'none configured'}...`, 'info');
  let totalDetections = 0;
  let totalSaved = 0;
  let successfulSources = 0;
  const sourceErrors = [];

  for (const [index, adapter] of sourceAdapters.entries()) {
    const source = SOURCES[index];
    try {
      log(`Fetching data for source ${source}...`, 'info');
      const rawEvents = await adapter.fetch();
      log(`Source ${source} returned ${rawEvents.length} raw detections.`, 'info');
      
      // Filter out low confidence detections
      const filteredEvents = rawEvents.filter(event => {
        const low = isLowConfidence(event.confidence);
        return !low && acquisitionTimestamp(event) !== null;
      });

      totalDetections += filteredEvents.length;
      const savedCount = await saveEventsToDb(filteredEvents, source);
      totalSaved += savedCount;
      successfulSources++;
      
      log(`Source ${source}: Ingested ${savedCount} new alerts (filtered out ${rawEvents.length - filteredEvents.length} low-confidence detections).`, 'info');

    } catch (err) {
      adapter.setStatus('degraded', err);
      log(`Error fetching/ingesting FIRMS source ${source}: ${err.message}`, 'error');
      sourceErrors.push(`${source}: ${err.message}`);
      if (/invalid MAP_KEY|unauthorized|401|403/i.test(err.message)) {
        break;
      }
    } finally {
      const status = adapter.getStatus();
      await setSourceStatus({
        ...status,
        provider: `NASA FIRMS ${source}`,
      });
    }
  }

  log(`NASA FIRMS sync complete. Total active/nominal detections parsed: ${totalDetections}. Total newly saved: ${totalSaved}.`, 'info');
  if (successfulSources === 0) {
    throw new Error(`All NASA FIRMS sources failed: ${sourceErrors.join('; ') || 'no source returned data'}`);
  }
  if (sourceErrors.length > 0) {
    return {
      degraded: true,
      detail: `${sourceErrors.length} NASA FIRMS source(s) failed`
    };
  }
  return { degraded: false, detail: `Live data received from ${successfulSources} NASA FIRMS source(s)` };
}

/**
 * Starts the background loop that runs every 30 minutes
 */
function start() {
  if (syncTimer || starting) return;
  starting = true;
  log('Starting background surveillance service for NASA FIRMS...', 'info');
  registerJob('firms-ingestion', {
    name: 'NASA FIRMS fire-data ingestion',
    intervalMs: SYNC_INTERVAL_MS
  });

  syncTimer = setInterval(() => {
    runJob('firms-ingestion', fetchAndIngest).catch((error) => {
      log(`Scheduled FIRMS ingestion failed: ${error.message}`, 'error');
    });
  }, SYNC_INTERVAL_MS);
  if (syncTimer.unref) syncTimer.unref();
  runJob('firms-ingestion', async () => {
    await initSchema();
    return fetchAndIngest();
  })
    .catch((err) => {
      log(`Failed to start FIRMS service: ${err.message}`, 'error');
    })
    .finally(() => {
      starting = false;
    });
}

function stop() {
    clearInterval(syncTimer);
    syncTimer = null;
}

/**
 * Returns thermal events from the database
 */
function getThermalEvents(limit = 100) {
  return new Promise((resolve, reject) => {
    db.all(
      `SELECT * FROM thermal_events ORDER BY timestamp DESC LIMIT ?`,
      [limit],
      (err, rows) => {
        if (err) return reject(err);
        resolve(rows);
      }
    );
  });
}

module.exports = {
  start,
  stop,
  fetchAndIngest,
  getThermalEvents,
  sourceAdapters,
};
