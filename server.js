const { config } = require('./src/config/env');

const http = require('http');
const fetch = require('node-fetch');

const { createFlightFeed } = require('./flights-feed');
const { createMaritimeFeed } = require('./maritime-feed');

// ═══ IMPORT THE NEW TRACKING ENGINE MODULE ═══
const { extractKnowledgeGraph } = require('./tacticalgraphengine');
const firmsService = require('./firms-service');

// ═══ IMPORT CRISIS ZONE ANALYZER & WEBSOCKET RELAY ═══
const { CrisisZoneAnalyzer } = require('./crisis-zone-analyzer');
const { getCrisisZones } = require('./lib/crisis-zones');
const { haversineKm } = require('./lib/haversine');
const { WsThreatRelay } = require('./ws-threat-relay');
const { getCesiumIonToken } = require('./lib/cesium-config');
const { resolveOsmLayer, buildTileUrl, UA } = require('./lib/osm-tiles');
const { getPipelineHealth } = require('./data-pipelines');
const { getJobs } = require('./lib/job-monitor');
const { getMaintenanceReport } = require('./lib/maintenance-checks');
const {
  getCCTVCameras,
  getCyberThreats,
  getCyberAttacks,
  getEarthquakes,
  getWeatherEvents,
  getSpaceWeather,
  searchSanctions,
  getGdeltEvents,
  getNewsFeed,
  getMalwareIntel,
} = require('./lib/osiris-feeds');
const { createHttpApp, createPublicDir } = require('./lib/http-app');
const { processFlights } = require('./lib/flight-threat-zones');
const { registerWebSocketServer } = require('./src/realtime/websocket-server');
const { bootstrap } = require('./src/bootstrap');

const log = (msg, category = 'SYSTEM') => console.log(`[${category}] ${msg}`);

async function fetchWithTimeout(url, options = {}, timeout = 10000) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal, timeout: timeout });
    clearTimeout(id);
    return response;
  } catch (error) {
    clearTimeout(id);
    if (error.name === 'AbortError' || error.message.includes('timeout')) throw new Error('Request timed out after ' + timeout + 'ms');
    throw error;
  }
}

const satDb = require('./satellite-db');
const readiness = { ready: false };
const PORT = config.port;

const flightFeed = createFlightFeed({ fetchWithTimeout, log, observationStore: satDb });
const maritimeFeed = createMaritimeFeed({ log, observationStore: satDb });

const app = createHttpApp({
  publicDir: createPublicDir(__dirname),
  readiness,
  apiServices: {
    getJobs,
    getMaintenanceReport,
    getPipelineHealth,
    getSourceStatuses: satDb.getSourceStatuses,
    satDb,
    extractKnowledgeGraph,
    getCrisisZones,
    haversineKm,
    firmsService,
    CrisisZoneAnalyzer,
    getCesiumIonToken,
    fetch,
    resolveOsmLayer,
    buildTileUrl,
    UA,
    fetchWithTimeout,
    flightFeed,
    maritimeFeed,
    getCCTVCameras,
    getCyberThreats,
    getCyberAttacks,
    getEarthquakes,
    getWeatherEvents,
    getSpaceWeather,
    searchSanctions,
    getGdeltEvents,
    getNewsFeed,
    getMalwareIntel,
    log,
  },
});

// ═══ HTTP SERVER (shared with WebSocket) ═══
const httpServer = http.createServer(app);
const wsRelay = new WsThreatRelay(httpServer);
registerWebSocketServer({
  httpServer,
  wsRelay,
  flightFeed,
  log,
  processFlights,
});

bootstrap({ httpServer, port: PORT, readiness, satDb, wsRelay, flightFeed, log })
  .catch((error) => {
    console.error('[STARTUP] Server bootstrap failed:', error);
    process.exitCode = 1;
  });