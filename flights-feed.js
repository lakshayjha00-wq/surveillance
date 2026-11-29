/**
 * Live flight data aggregator — civilian (OpenSky) + military (adsb.lol)
 */

const FEET_TO_M = 0.3048;
const KNOTS_TO_MS = 0.514444;
const { EventEmitter } = require('events');
const { registerJob, runJob } = require('./lib/job-monitor');
const { normalizeSourceRecord } = require('./src/core/source-registry');
const { createSourceAdapter } = require('./src/core/source-adapter');
const { config } = require('./src/config/env');

const OPENSKY_AUTH_URL = 'https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token';

function parseAdsbAltMeters(ac) {
  if (ac.alt_baro === 'ground') {
    if (ac.alt_geom != null && typeof ac.alt_geom === 'number') return ac.alt_geom * FEET_TO_M;
    return 0;
  }
  const raw = ac.alt_baro ?? ac.alt_geom;
  if (raw == null || typeof raw !== 'number') return 0;
  return raw * FEET_TO_M;
}

function mapAdsbAircraft(ac) {
  if (ac.lat == null || ac.lon == null) return null;
  const gs = ac.gs || 0;
  if (ac.alt_baro === 'ground' && gs < 8) return null;

  const altM = parseAdsbAltMeters(ac);
  const track = ac.track ?? ac.true_heading ?? ac.mag_heading ?? 0;
  const seenPositionSeconds = ac.seen_pos === null || ac.seen_pos === undefined || ac.seen_pos === ''
    ? null
    : Number(ac.seen_pos);

  return {
    id: `mil-${ac.hex}`,
    callsign: (ac.flight || '').trim() || ac.r || ac.hex?.toUpperCase(),
    country: ac.dbFlags ? 'Military (adsb.lol)' : 'Unknown',
    lat: ac.lat,
    lon: ac.lon,
    observedAt: Number.isFinite(seenPositionSeconds) && seenPositionSeconds >= 0
      ? new Date(Date.now() - seenPositionSeconds * 1000).toISOString()
      : null,
    track,
    alt: altM,
    velocity: gs * KNOTS_TO_MS,
    isMilitary: true,
    type: ac.t || ac.desc || 'Military',
    registration: ac.r || null,
    squawk: ac.squawk || null,
    source: 'adsb.lol',
    category: ac.category || null
  };
}

async function fetchAllAdsbData(fetchWithTimeout, log) {
  // Retrieve multiple categories from adsb.lol and merge them
  const endpoints = [
    'https://api.adsb.lol/v2/mil',
    'https://api.adsb.lol/v2/pia',
    'https://api.adsb.lol/v2/ladd'
  ];
  const allFlights = [];
  for (const url of endpoints) {
    try {
      const response = await fetchWithTimeout(url, {
        headers: { 'User-Agent': 'Earth3DGlobe/1.0', Accept: 'application/json' }
      }, 25000);
      if (!response.ok) {
        log(`adsb.lol endpoint ${url} returned ${response.status}`, 'FLIGHTS');
        continue;
      }
      const data = await response.json();
      for (const ac of data.ac || []) {
        const flight = mapAdsbAircraft(ac);
        if (flight) allFlights.push(flight);
      }
    } catch (e) {
      log(`Error fetching ${url}: ${e.message}`, 'FLIGHTS');
    }
  }
  return allFlights;
}

function providerHttpError(provider, response) {
  const error = new Error(`${provider} returned ${response.status}`);
  error.statusCode = response.status;
  const retryAfter = response.headers?.get?.('retry-after') ??
    response.headers?.get?.('x-rate-limit-retry-after-seconds');
  if (retryAfter !== null && retryAfter !== undefined) {
    const seconds = Number(retryAfter);
    const retryAt = Date.parse(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {
      error.retryAfterMs = seconds * 1000;
    } else if (Number.isFinite(retryAt)) {
      error.retryAfterMs = Math.max(0, retryAt - Date.now());
    }
  }
  return error;
}

function createOpenSkyTokenProvider({
  fetchWithTimeout,
  clientId,
  clientSecret,
  now = Date.now,
}) {
  if (!clientId && !clientSecret) return null;
  if (!clientId || !clientSecret || typeof fetchWithTimeout !== 'function') {
    throw new TypeError('OpenSky OAuth requires both client credentials and a fetch function');
  }

  let token = null;
  let expiresAt = 0;
  let refreshPromise = null;

  async function getToken() {
    if (token && now() < expiresAt - 30000) return token;
    if (!refreshPromise) {
      refreshPromise = (async () => {
        const response = await fetchWithTimeout(OPENSKY_AUTH_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'client_credentials',
            client_id: clientId,
            client_secret: clientSecret,
          }),
        }, 15000);
        if (!response.ok) throw providerHttpError('OpenSky authentication service', response);
        const result = await response.json();
        if (typeof result.access_token !== 'string' || !result.access_token) {
          throw new Error('OpenSky authentication response did not contain an access token');
        }
        const expiresIn = Number(result.expires_in);
        token = result.access_token;
        expiresAt = now() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 1800) * 1000;
        return token;
      })();
    }

    try {
      return await refreshPromise;
    } finally {
      refreshPromise = null;
    }
  }

  return {
    getToken,
    invalidate() {
      token = null;
      expiresAt = 0;
    },
  };
}

  async function fetchAdsbMilitary(fetchWithTimeout, log) {
  log('Fetching military aircraft from adsb.lol...', 'FLIGHTS');
  const response = await fetchWithTimeout('https://api.adsb.lol/v2/mil', {
    headers: { 'User-Agent': 'Earth3DGlobe/1.0', Accept: 'application/json' }
  }, 25000);
  if (!response.ok) throw providerHttpError('adsb.lol', response);
  const data = await response.json();
  const flights = [];
  for (const ac of data.ac || []) {
    const f = mapAdsbAircraft(ac);
    if (f) flights.push(f);
  }
  return flights;
}



async function fetchOpenSky(fetchWithTimeout, log, tokenProvider = null) {
  log('Fetching civilian aircraft from OpenSky Network...', 'FLIGHTS');
  const request = async () => {
    const headers = { 'User-Agent': 'Earth3DGlobe/1.0' };
    if (tokenProvider) headers.Authorization = `Bearer ${await tokenProvider.getToken()}`;
    return fetchWithTimeout('https://opensky-network.org/api/states/all', { headers }, 15000);
  };
  let response = await request();
  if (response.status === 401 && tokenProvider) {
    tokenProvider.invalidate();
    response = await request();
  }
  if (!response.ok) throw providerHttpError('OpenSky', response);
  const osData = await response.json();
  const flights = [];
  for (const s of osData.states || []) {
    if (s[5] == null || s[6] == null) continue;
    const alt = s[7] || 0;
    if (alt < 50 && (s[9] || 0) < 5) continue;
    flights.push({
      id: s[0],
      callsign: (s[1] || '').trim() || s[0],
      country: s[2] || 'Unknown',
      lat: s[6],
      lon: s[5],
      observedAt: Number.isFinite(s[3]) && s[3] > 0
        ? new Date(s[3] * 1000).toISOString()
        : null,
      track: s[10] || 0,
      alt,
      velocity: s[9] || 0,
      isMilitary: false,
      source: 'opensky',
      onGround: !!s[8]
    });
  }
  return flights;
}

async function fetchCivilian(source, fetchWithTimeout, log, tokenProvider = null) {
  if (source === 'auto' || source === 'opensky') {
    return fetchOpenSky(fetchWithTimeout, log, tokenProvider);
  }
  throw new Error(`Unsupported civilian flight source: ${source}`);
}

function mergeFlights(civilian, military) {
  const byId = new Map();
  civilian.forEach((f) => byId.set(f.id, f));
  military.forEach((f) => byId.set(f.id, f));
  return Array.from(byId.values());
}

function createFlightFeed({
  fetchWithTimeout,
  log,
  observationStore = null,
  refreshIntervalMs,
  autoStart = true,
  openSkyTokenProvider,
}) {
  const tokenProvider = openSkyTokenProvider || createOpenSkyTokenProvider({
    fetchWithTimeout,
    clientId: config.openskyClientId,
    clientSecret: config.openskyClientSecret,
  });
  const pollingIntervalMs = refreshIntervalMs ??
    (tokenProvider ? 2 * 60 * 1000 : 15 * 60 * 1000);
  registerJob('flight-feed-refresh', {
    name: 'Flight data refresh',
    intervalMs: pollingIntervalMs
  });
  const updates = new EventEmitter();
  const adapters = {
    opensky: createSourceAdapter({
      id: 'opensky',
      fetch: () => fetchOpenSky(fetchWithTimeout, log, tokenProvider),
      normalize: (record) => normalizeSourceRecord('opensky', record),
      maxRetries: 0,
      baseDelayMs: 30000,
      maxDelayMs: 10 * 60 * 1000,
    }),
    'adsb.lol': createSourceAdapter({
      id: 'adsb.lol',
      fetch: () => fetchAdsbMilitary(fetchWithTimeout, log),
      normalize: (record) => normalizeSourceRecord('adsb.lol', record),
      maxRetries: 0,
      baseDelayMs: 30000,
      maxDelayMs: 10 * 60 * 1000,
    }),
  };
  let state = {
    flights: [],
    timestamp: 0,
    version: 0,
    civilian: 0,
    military: 0,
    source: 'auto',
    refreshing: false,
    lastError: null,
    sourceStatuses: {},
  };
  let lastFlightSignature = null;
  let timer = null;

  function refresh(source = state.source) {
    return runJob('flight-feed-refresh', async () => {
      state.refreshing = true;
      state.source = source;
      try {
        const [civResult, milResult] = await Promise.allSettled([
          adapters.opensky.fetch(),
          adapters['adsb.lol'].fetch(),
        ]);

        const civilian = civResult.status === 'fulfilled'
          ? civResult.value
          : state.flights.filter((flight) => !flight.isMilitary);
        const military = milResult.status === 'fulfilled'
          ? milResult.value
          : state.flights.filter((flight) => flight.isMilitary);
        state.sourceStatuses = {
          opensky: adapters.opensky.getStatus(),
          'adsb.lol': adapters['adsb.lol'].getStatus(),
        };
        if (observationStore) {
          await Promise.all(Object.values(adapters).map((adapter) =>
            observationStore.setSourceStatus({
              ...adapter.getStatus(),
              provider: adapter.id,
            })
          ));
        }

        if (civResult.status === 'rejected' && milResult.status === 'rejected') {
          throw new Error(`${civResult.reason?.message}; ${milResult.reason?.message}`);
        }

        const flights = mergeFlights(civilian, military);
        const normalizedEvents = [
          ...(civResult.status === 'fulfilled' ? civilian.map(adapters.opensky.normalize) : []),
          ...(milResult.status === 'fulfilled' ? military.map(adapters['adsb.lol'].normalize) : []),
        ];
        let storageError = null;
        if (observationStore && normalizedEvents.length) {
          try {
            await observationStore.persistNormalizedBatch({
              events: normalizedEvents,
              observations: normalizedEvents,
            });
          } catch (error) {
            storageError = error;
          }
        }
        const signature = JSON.stringify({
          civilian: civilian.length,
          military: military.length,
          flights: [...flights].sort((a, b) => String(a.id).localeCompare(String(b.id))),
        });
        const changed = signature !== lastFlightSignature;
        state.flights = flights;
        state.civilian = civilian.length;
        state.military = military.length;
        state.timestamp = Date.now();
        state.lastError = null;
        if (changed) {
          lastFlightSignature = signature;
          state.version++;
          updates.emit('update', state);
        }
        const sourceErrors = [civResult, milResult]
          .filter((result) => result.status === 'rejected')
          .map((result) => result.reason?.message || String(result.reason));
        state.lastError = storageError
          ? `Observation storage failed: ${storageError.message}`
          : sourceErrors.length ? sourceErrors.join('; ') : null;
        const detail = `Live feed: ${state.flights.length} aircraft (${state.civilian} civ + ${state.military} mil)`;
        log(state.lastError ? `${detail}; ${state.lastError}` : detail, 'FLIGHTS');
        if (storageError) throw storageError;
        return {
          degraded: sourceErrors.length > 0,
          detail: state.lastError || detail,
        };
      } catch (err) {
        state.lastError = err.message;
        throw err;
      } finally {
        state.refreshing = false;
      }
    }).then(() => state).catch((err) => {
      state.lastError = err.message;
      return state;
    });
  }

  if (autoStart) {
    refresh('auto');
    timer = setInterval(() => refresh(state.source), pollingIntervalMs);
  }

  return {
    getState: () => state,
    refresh,
    onUpdate(listener) {
      updates.on('update', listener);
      return () => updates.off('update', listener);
    },
    stop() {
      clearInterval(timer);
    },
    getAdapters: () => Object.values(adapters),
  };
}

module.exports = {
  createFlightFeed,
  createOpenSkyTokenProvider,
  fetchCivilian,
  fetchAdsbMilitary,
  mergeFlights
};
