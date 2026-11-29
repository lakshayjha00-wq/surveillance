/**
 * Live maritime AIS feed — AISStream WebSocket (server-side).
 */

const WebSocket = require('ws');
const { config } = require('./src/config/env');
const { normalizeSourceRecord } = require('./src/core/source-registry');
const { createSourceAdapter } = require('./src/core/source-adapter');
const { createBatchQueue } = require('./src/core/batch-queue');

const AIS_WS_URL = 'wss://stream.aisstream.io/v0/stream';
const STALE_MS = 20 * 60 * 1000;
const MAX_VESSELS = 12000;
const KNOTS_TO_MS = 0.514444;

const MILITARY_NAME_RE =
  /\b(USS|USNS|HMS|HNoMS|HMAS|INS|ROKS|FS|TCG|CGC|RFS|HNLMS|ARA|BAP|KD|PKR|LÉ|ITS)\b|WARSHIP|PATROL\s*CRAFT|COAST\s*GUARD/i;

const MILITARY_TYPE_CODES = new Set([35, 55, 58]);

function knotsToMs(kn) {
  const n = Number(kn);
  return Number.isNaN(n) ? 0 : n * KNOTS_TO_MS;
}

function classifyMilitary(meta, staticData) {
  const name = (meta?.ShipName || meta?.shipName || staticData?.name || '').trim();
  if (MILITARY_NAME_RE.test(name)) return true;
  const type = staticData?.shipType ?? staticData?.Type;
  if (type != null && MILITARY_TYPE_CODES.has(Number(type))) return true;
  return false;
}

function upsertVessel(map, vessel) {
  if (vessel.lat == null || vessel.lon == null) return;
  map.set(vessel.id, vessel);
  if (map.size > MAX_VESSELS) {
    const oldest = [...map.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt)[0];
    if (oldest) map.delete(oldest[0]);
  }
}

function parseAisMessage(raw, log) {
  if (!raw || raw.error) return null;

  const meta = raw.MetaData || {};
  const mmsi = String(meta.MMSI || meta.mmsi || raw.MetaData?.MMSI || '');
  if (!mmsi) return null;

  const type = raw.MessageType;
  const msg = raw.Message?.[type] || raw.Message || {};
  const now = Date.now();
  const timestamp = meta.TimeStamp || meta.timestamp || msg.Timestamp || null;
  const observedAt = typeof timestamp === 'string' && Number.isFinite(Date.parse(timestamp))
    ? new Date(timestamp).toISOString()
    : null;

  if (type === 'PositionReport' || type === 'StandardClassBPositionReport' || type === 'ExtendedClassBPositionReport') {
    const lat = meta.latitude ?? msg.Latitude ?? msg.latitude;
    const lon = meta.longitude ?? msg.Longitude ?? msg.longitude;
    if (lat == null || lon == null) return null;

    const sog = msg.Sog ?? msg.sog ?? 0;
    const cog = msg.Cog ?? msg.cog ?? msg.TrueHeading ?? 0;

    return {
      kind: 'position',
      vessel: {
        id: `ais-${mmsi}`,
        mmsi,
        name: (meta.ShipName || meta.shipName || `MMSI ${mmsi}`).trim(),
        lat: Number(lat),
        lon: Number(lon),
        observedAt,
        cog: Number(cog) || 0,
        sog: Number(sog) || 0,
        velocity: knotsToMs(sog),
        heading: Number(msg.TrueHeading ?? cog) || 0,
        updatedAt: now,
        source: 'aisstream',
      },
    };
  }

  if (type === 'ShipStaticData' || type === 'StaticDataReport') {
    const name = (msg.Name || msg.name || meta.ShipName || '').replace(/@/g, '').trim();
    return {
      kind: 'static',
      mmsi,
      static: {
        name,
        shipType: msg.Type ?? msg.type,
        callsign: msg.CallSign ?? msg.callsign,
        destination: msg.Destination ?? msg.destination,
      },
    };
  }

  return null;
}

function createMaritimeFeed({
  log = console.log,
  apiKey = config.aisStreamApiKey,
  observationStore = null,
} = {}) {
  const vessels = new Map();
  const staticByMmsi = new Map();

  let state = {
    vessels: [],
    civilian: 0,
    military: 0,
    timestamp: 0,
    mode: 'initializing',
    connected: false,
    upstreamConnected: false,
    lastError: null,
    sourceStatus: null,
  };

  let ws = null;
  let stopped = false;
  let reconnectAttempts = 0;
  let reconnectTimer = null;
  let pruneTimer = null;
  let stateTimer = null;
  const adapter = createSourceAdapter({
    id: 'aisstream',
    fetch: async () => {
      if (!state.upstreamConnected) throw new Error('AISStream is not connected');
      return Array.from(vessels.values());
    },
    normalize: (record) => normalizeSourceRecord('aisstream', record),
    maxRetries: 0,
  });

  function persistSourceStatus() {
    if (!observationStore) return Promise.resolve();
    return observationStore.setSourceStatus({
      ...adapter.getStatus(),
      provider: 'AISStream',
    });
  }

  const observationQueue = observationStore ? createBatchQueue({
    batchSize: config.ingestionBatchSize,
    flushIntervalMs: 1000,
    write: (events) => observationStore.persistNormalizedBatch({
      events,
      observations: events,
    }),
    onError: (error) => {
      adapter.setStatus('degraded', error);
      state.lastError = `Observation storage failed: ${error.message}`;
      log(state.lastError, 'MARITIME');
      persistSourceStatus().catch((statusError) => {
        log(`Unable to persist AISStream health: ${statusError.message}`, 'MARITIME');
      });
    },
  }) : null;

  function rebuildState() {
    const now = Date.now();
    for (const [id, v] of vessels) {
      if (now - v.updatedAt > STALE_MS) vessels.delete(id);
    }

    const list = [];
    let civ = 0;
    let mil = 0;
    for (const v of vessels.values()) {
      const st = staticByMmsi.get(v.mmsi) || {};
      const isMilitary = v.isMilitary ?? classifyMilitary({ ShipName: v.name }, st);
      const row = {
        ...v,
        callsign: st.callsign || v.callsign,
        destination: st.destination || v.destination,
        shipType: st.shipType ?? v.shipType,
        isMilitary,
      };
      if (isMilitary) mil++;
      else civ++;
      list.push(row);
    }

    state = {
      vessels: list,
      civilian: civ,
      military: mil,
      timestamp: now,
      mode: state.mode,
      connected: state.connected,
      upstreamConnected: state.upstreamConnected,
      lastError: state.lastError,
      sourceStatus: adapter.getStatus(),
    };
    return state;
  }

  async function ingestParsed(parsed) {
    if (!parsed) return;
    if (parsed.kind === 'static') {
      staticByMmsi.set(parsed.mmsi, { ...staticByMmsi.get(parsed.mmsi), ...parsed.static });
      const existing = vessels.get(`ais-${parsed.mmsi}`);
      if (existing && parsed.static.name) existing.name = parsed.static.name;
      return;
    }
    if (parsed.kind === 'position') {
      const st = staticByMmsi.get(parsed.vessel.mmsi) || {};
      parsed.vessel.isMilitary = classifyMilitary(
        { ShipName: parsed.vessel.name },
        st
      );
      if (st.name) parsed.vessel.name = st.name;
      upsertVessel(vessels, parsed.vessel);
      const event = adapter.normalize(parsed.vessel);
      if (observationQueue) await observationQueue.enqueue(event);
    }
  }

  function connectAisStream() {
    state.mode = 'aisstream';

    const openSocket = () => {
      if (stopped) return;
      if (ws) {
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
      }

      ws = new WebSocket(AIS_WS_URL);

      ws.on('open', () => {
        reconnectAttempts = 0;
        state.connected = true;
        state.upstreamConnected = true;
        state.lastError = null;
        adapter.setStatus('healthy');
        persistSourceStatus().catch((error) => {
          adapter.setStatus('degraded', error);
          log(`Unable to persist AISStream health: ${error.message}`, 'MARITIME');
        });
        log('AISStream WebSocket connected', 'MARITIME');
        const sub = {
          APIKey: apiKey,
          BoundingBoxes: [[[-90, -180], [90, 180]]],
          FilterMessageTypes: [
            'PositionReport',
            'StandardClassBPositionReport',
            'ExtendedClassBPositionReport',
            'ShipStaticData',
          ],
        };
        ws.send(JSON.stringify(sub));
      });

      ws.on('message', (buf) => {
        let parsed;
        try {
          const raw = JSON.parse(buf.toString());
          parsed = parseAisMessage(raw, log);
        } catch (error) {
          log(`Invalid AISStream message: ${error.message}`, 'MARITIME');
          return;
        }
        ingestParsed(parsed).catch((error) => {
          adapter.setStatus('degraded', error);
          state.lastError = error.message;
          log(`Unable to ingest AISStream message: ${error.message}`, 'MARITIME');
        });
      });

      ws.on('close', () => {
        state.connected = false;
        state.upstreamConnected = false;
        const status = adapter.getStatus().lastSuccessAt === null ? 'unavailable' : 'degraded';
        adapter.setStatus(status, 'AISStream disconnected');
        persistSourceStatus().catch((error) => {
          log(`Unable to persist AISStream health: ${error.message}`, 'MARITIME');
        });
        if (stopped) return;
        reconnectAttempts++;
        const delay = Math.min(1000 * (2 ** (reconnectAttempts - 1)), 60000);
        log(`AISStream disconnected; reconnecting in ${delay}ms`, 'MARITIME');
        reconnectTimer = setTimeout(openSocket, delay);
      });

      ws.on('error', (err) => {
        state.lastError = err.message;
        adapter.setStatus('degraded', err);
        log(`AISStream error: ${err.message}`, 'MARITIME');
        persistSourceStatus().catch((statusError) => {
          log(`Unable to persist AISStream health: ${statusError.message}`, 'MARITIME');
        });
      });
    };

    openSocket();
  }

  function start() {
    if (!apiKey) {
      state.mode = 'unavailable';
      state.lastError = 'AISSTREAM_API_KEY is not configured';
      adapter.setStatus('unavailable', state.lastError);
      persistSourceStatus().catch((error) => {
        log(`Unable to persist AISStream health: ${error.message}`, 'MARITIME');
      });
      log('AISSTREAM_API_KEY is not configured; no vessel data was loaded.', 'MARITIME');
      return;
    }

    connectAisStream();
    pruneTimer = setInterval(() => rebuildState(), 30000);
    stateTimer = setInterval(() => rebuildState(), 2000);
  }

  function stop() {
    stopped = true;
    clearTimeout(reconnectTimer);
    clearInterval(pruneTimer);
    clearInterval(stateTimer);
    if (ws) ws.terminate();
    if (observationQueue) {
      observationQueue.close().catch((error) => {
        log(`Unable to flush AISStream observations: ${error.message}`, 'MARITIME');
      });
    }
  }

  function getState() {
    return rebuildState();
  }

  start();

  return { getState, stop };
}

module.exports = { createMaritimeFeed };
