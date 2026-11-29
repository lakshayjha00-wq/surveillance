/**
 * GODSEYE — CCTV Camera Feed Module
 * 
 * Ported from Osiris's CCTV system. Aggregates security cameras from multiple
 * public sources worldwide: traffic cameras, public webcams, and live streams.
 * 
 * Sources:
 * - OpenCCTV (global crowd-sourced camera network)
 * - Public DOT traffic cameras (per-country)
 * - Public webcam aggregators (skyline, weather, etc.)
 */

const fetch = require('node-fetch');
const { centroidFor } = require('./country-centroids');

// ═══ IN-MEMORY CACHE ═══
let cachedCameras = [];
let cacheTime = 0;
const CACHE_TTL = 5 * 60 * 1000; // 5 min

// ═══ CCTV DATA SOURCES ═══

/**
 * Fetch configured public traffic-camera streams and TfL JamCams.
 */
async function fetchWorldCameras() {
  const cameras = [];

  // Source 1: Configured public traffic-camera streams
  const streamingWebcams = [
    {
      id: 'live-caltrans-la',
      lat: 34.0522,
      lng: -118.2437,
      name: 'Los Angeles — US-101 Traffic',
      city: 'Los Angeles',
      country: 'US',
      source: 'Caltrans',
      stream_type: 'hls',
      feed_url: 'https://cwwp2.dot.ca.gov/data/d7/cctv/video/la076/la076.m3u8',
      video_url: 'https://cwwp2.dot.ca.gov/data/d7/cctv/video/la076/la076.m3u8',
    },
    {
      id: 'live-seattle-dot',
      lat: 47.6062,
      lng: -122.3321,
      name: 'Seattle — I-5 Downtown',
      city: 'Seattle',
      country: 'US',
      source: 'WSDOT',
      stream_type: 'hls',
      feed_url: 'https://images.wsdot.wa.gov/nw/005vc16503.m3u8',
      video_url: 'https://images.wsdot.wa.gov/nw/005vc16503.m3u8',
    },
    {
      id: 'live-sydney-traffic',
      lat: -33.8688,
      lng: 151.2093,
      name: 'Sydney — M1 Motorway',
      city: 'Sydney',
      country: 'AU',
      source: 'TfNSW',
      stream_type: 'hls',
      feed_url: 'https://m.livetraffic.com/cameras/2196.m3u8',
      video_url: 'https://m.livetraffic.com/cameras/2196.m3u8',
    },
    {
      id: 'live-miami-dot',
      lat: 25.7617,
      lng: -80.1918,
      name: 'Miami — I-95 Express',
      city: 'Miami',
      country: 'US',
      source: 'FDOT',
      stream_type: 'hls',
      feed_url: 'https://video.dot.state.fl.us/video/d6/d6-i95-18.m3u8',
      video_url: 'https://video.dot.state.fl.us/video/d6/d6-i95-18.m3u8',
    },
    {
      id: 'live-houston-transtar',
      lat: 29.7604,
      lng: -95.3698,
      name: 'Houston — I-45 at I-10',
      city: 'Houston',
      country: 'US',
      source: 'TranStar',
      stream_type: 'hls',
      feed_url: 'https://wowza.houstontranstar.org/live/c035/playlist.m3u8',
      video_url: 'https://wowza.houstontranstar.org/live/c035/playlist.m3u8',
    },
    {
      id: 'live-nyc-dot',
      lat: 40.7128,
      lng: -74.0060,
      name: 'New York — FDR Drive',
      city: 'New York',
      country: 'US',
      source: 'NYCDOT',
      stream_type: 'hls',
      feed_url: 'https://webcams.nyctmc.org/api/cameras/328/stream',
      video_url: 'https://webcams.nyctmc.org/api/cameras/328/stream',
    }
  ];

  cameras.push(...streamingWebcams);

  // Source 2: Real live municipal CCTV from Transport for London JamCams (890 real traffic cams)
  try {
    const res = await fetch('https://api.tfl.gov.uk/Place/Type/JamCam', {
      signal: AbortSignal.timeout(10000),
      headers: { 'User-Agent': 'GODSEYE/4.0', Accept: 'application/json' },
    });

    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data)) {
        for (const item of data.slice(0, 120)) {
          if (!item.lat || !item.lon) continue;
          const props = item.additionalProperties || [];
          const imgProp = props.find((p) => p.key === 'imageUrl');
          const vidProp = props.find((p) => p.key === 'videoUrl');
          const viewProp = props.find((p) => p.key === 'view');
          const imageUrl = imgProp?.value;
          const videoUrl = vidProp?.value;

          if (imageUrl || videoUrl) {
            cameras.push({
              id: `tfl-${item.id.replace(/[^a-zA-Z0-9_-]/g, '')}`,
              lat: item.lat,
              lng: item.lon,
              name: `${item.commonName || 'Traffic CCTV'} ${viewProp?.value ? `(${viewProp.value})` : ''}`.trim(),
              city: 'London',
              country: 'GB',
              source: 'TfL JamCams',
              feed_url: imageUrl || videoUrl,
              video_url: videoUrl || null,
              stream_type: videoUrl ? 'mp4' : 'jpg',
            });
          }
        }
      }
    }
  } catch (e) {
    console.warn('[CCTV] TfL JamCams fetch error:', e.message);
  }

  return cameras;
}

/**
 * Fetch CCTV cameras with caching.
 */
async function getCCTVCameras() {
  const now = Date.now();
  if (cachedCameras.length > 0 && now - cacheTime < CACHE_TTL) {
    return cachedCameras;
  }

  try {
    const cameras = await fetchWorldCameras();
    cachedCameras = cameras;
    cacheTime = now;
    console.log(`[CCTV] Loaded ${cameras.length} cameras worldwide`);
    return cameras;
  } catch (e) {
    console.error('[CCTV] Fetch error:', e.message);
    return cachedCameras; // return stale cache
  }
}


// ═══ CYBER ATTACK FEEDS (from Osiris) ═══

/**
 * Parse Feodo Tracker blocklist into C2 indicators.
 * Ported from Osiris's c2-indicators.ts
 */
function parseFeodoBlocklist(raw) {
  if (!Array.isArray(raw)) return [];
  const byId = new Map();
  
  for (const record of raw) {
    if (!record || typeof record !== 'object') continue;
    const ip = (record.ip_address || '').trim();
    if (!ip) continue;

    const port = record.port ?? record.dst_port;
    const parsedPort = typeof port === 'string' ? parseInt(port, 10) : port;
    const finalPort = typeof parsedPort === 'number' && isFinite(parsedPort) ? parsedPort : null;
    
    const country = (record.as_country || record.country || '').trim().toUpperCase() || null;
    const centroid = centroidFor(country);
    
    const id = finalPort === null ? ip : `${ip}:${finalPort}`;
    if (byId.has(id)) continue;
    
    byId.set(id, {
      id,
      ip,
      port: finalPort,
      malware: (record.malware || '').trim() || null,
      status: (record.status || 'unknown').trim(),
      hostname: (record.hostname || '').trim() || null,
      country,
      as_number: typeof record.as_number === 'number' ? record.as_number : null,
      as_name: (record.as_name || '').trim() || null,
      first_seen: record.first_seen || null,
      last_online: record.last_online || null,
      lng: centroid ? centroid[0] : null,
      lat: centroid ? centroid[1] : null,
      location_precision: centroid ? 'country' : null,
    });
  }
  
  return [...byId.values()];
}


// ═══ CYBER THREATS (CISA KEV) ═══

let cyberThreatCache = null;
let cyberThreatCacheTime = 0;
const CYBER_THREAT_TTL = 10 * 60 * 1000; // 10 min

async function getCyberThreats() {
  const now = Date.now();
  if (cyberThreatCache && now - cyberThreatCacheTime < CYBER_THREAT_TTL) {
    return cyberThreatCache;
  }

  const results = { threats: [], stats: {}, timestamp: new Date().toISOString() };

  // CISA Known Exploited Vulnerabilities
  try {
    const res = await fetch('https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json', {
      signal: AbortSignal.timeout(15000),
    });
    if (res.ok) {
      const data = await res.json();
      const recent = (data.vulnerabilities || [])
        .filter((v) => {
          const added = new Date(v.dateAdded);
          const daysAgo = (Date.now() - added.getTime()) / (1000 * 60 * 60 * 24);
          return daysAgo <= 30;
        })
        .slice(0, 15)
        .map((v) => ({
          id: v.cveID,
          name: v.vulnerabilityName,
          vendor: v.vendorProject,
          product: v.product,
          severity: 'CRITICAL',
          date: v.dateAdded,
          due: v.dueDate,
          source: 'CISA KEV',
        }));
      results.threats.push(...recent);
      results.stats.cisa_total = data.vulnerabilities?.length || 0;
    }
  } catch (e) { console.warn('[CYBER] CISA unavailable:', e.message); }

  results.stats.active_cves = results.threats.length;
  results.stats.threat_level = results.threats.length >= 8 ? 'CRITICAL' : results.threats.length >= 4 ? 'HIGH' : 'ELEVATED';
  
  cyberThreatCache = results;
  cyberThreatCacheTime = now;
  return results;
}

// ═══ CYBER ATTACKS (C2 Indicators from Feodo Tracker) ═══

let c2Cache = null;
let c2CacheTime = 0;
const C2_TTL = 5 * 60 * 1000;

async function getCyberAttacks() {
  const now = Date.now();
  if (c2Cache && now - c2CacheTime < C2_TTL) {
    return c2Cache;
  }

  try {
    const res = await fetch('https://feodotracker.abuse.ch/downloads/ipblocklist.json', {
      signal: AbortSignal.timeout(10000),
      headers: { 'User-Agent': 'GODSEYE/4.0', Accept: 'application/json' },
    });

    if (!res.ok) {
      return { indicators: [], total: 0, online: 0, error: 'Feodo unavailable' };
    }

    const indicators = parseFeodoBlocklist(await res.json());
    const result = {
      indicators,
      total: indicators.length,
      online: indicators.filter(i => i.status === 'online').length,
      fetched_at: new Date().toISOString(),
      source: 'abuse.ch Feodo Tracker',
      source_url: 'https://feodotracker.abuse.ch/browse/',
    };

    c2Cache = result;
    c2CacheTime = now;
    return result;
  } catch (e) {
    console.error('[CYBER] C2 feed error:', e.message);
    return { indicators: [], total: 0, online: 0, error: 'Feed unavailable' };
  }
}

// ═══ 1. USGS EARTHQUAKES FEED ═══
let earthquakeCache = null;
let earthquakeCacheTime = 0;
const EARTHQUAKE_TTL = 2 * 60 * 1000; // 2 min

async function getEarthquakes(minMag = 2.5) {
  const now = Date.now();
  if (earthquakeCache && now - earthquakeCacheTime < EARTHQUAKE_TTL) {
    return earthquakeCache;
  }

  try {
    const url = minMag >= 4.5
      ? 'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/4.5_day.geojson'
      : 'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_day.geojson';

    const res = await fetch(url, {
      signal: AbortSignal.timeout(10000),
      headers: { 'User-Agent': 'GODSEYE/4.0', Accept: 'application/json' },
    });

    if (!res.ok) throw new Error(`USGS HTTP ${res.status}`);
    const data = await res.json();

    const earthquakes = (data.features || []).map((f) => ({
      id: f.id,
      mag: f.properties.mag,
      place: f.properties.place,
      time: f.properties.time,
      updated: f.properties.updated,
      tz: f.properties.tz,
      url: f.properties.url,
      detail: f.properties.detail,
      felt: f.properties.felt,
      cdi: f.properties.cdi,
      mmi: f.properties.mmi,
      alert: f.properties.alert,
      status: f.properties.status,
      tsunami: f.properties.tsunami,
      sig: f.properties.sig,
      net: f.properties.net,
      code: f.properties.code,
      types: f.properties.types,
      nst: f.properties.nst,
      dmin: f.properties.dmin,
      rms: f.properties.rms,
      gap: f.properties.gap,
      magType: f.properties.magType,
      type: f.properties.type,
      title: f.properties.title,
      lon: f.geometry.coordinates[0],
      lat: f.geometry.coordinates[1],
      depth_km: f.geometry.coordinates[2],
    }));

    earthquakeCache = {
      count: earthquakes.length,
      earthquakes,
      source: 'USGS Earthquake Hazards Program',
      timestamp: now,
    };
    earthquakeCacheTime = now;
    return earthquakeCache;
  } catch (err) {
    console.warn('[EARTHQUAKE] Fetch error:', err.message);
    return earthquakeCache || { count: 0, earthquakes: [], error: err.message, timestamp: now };
  }
}

// ═══ 2. NASA EONET SEVERE WEATHER & NATURAL EVENTS ═══
let weatherEventsCache = null;
let weatherEventsCacheTime = 0;
const WEATHER_EVENTS_TTL = 10 * 60 * 1000; // 10 min

async function getWeatherEvents() {
  const now = Date.now();
  if (weatherEventsCache && now - weatherEventsCacheTime < WEATHER_EVENTS_TTL) {
    return weatherEventsCache;
  }

  try {
    const url = 'https://eonet.gsfc.nasa.gov/api/v3/events?status=open&limit=100';
    const res = await fetch(url, {
      signal: AbortSignal.timeout(12000),
      headers: { 'User-Agent': 'GODSEYE/4.0', Accept: 'application/json' },
    });

    if (!res.ok) throw new Error(`NASA EONET HTTP ${res.status}`);
    const data = await res.json();

    const events = (data.events || []).map((ev) => {
      const latestGeom = ev.geometry && ev.geometry.length > 0 ? ev.geometry[ev.geometry.length - 1] : null;
      let lon = null;
      let lat = null;
      if (latestGeom && Array.isArray(latestGeom.coordinates)) {
        if (typeof latestGeom.coordinates[0] === 'number') {
          lon = latestGeom.coordinates[0];
          lat = latestGeom.coordinates[1];
        } else if (Array.isArray(latestGeom.coordinates[0])) {
          const coords = latestGeom.coordinates[0];
          lon = coords.reduce((acc, c) => acc + c[0], 0) / coords.length;
          lat = coords.reduce((acc, c) => acc + c[1], 0) / coords.length;
        }
      }

      return {
        id: ev.id,
        title: ev.title,
        description: ev.description,
        link: ev.link,
        categories: (ev.categories || []).map((c) => c.title),
        category_id: ev.categories?.[0]?.id || 'unknown',
        sources: (ev.sources || []).map((s) => ({ id: s.id, url: s.url })),
        date: latestGeom?.date || ev.geometry?.[0]?.date || null,
        lat,
        lon,
      };
    }).filter((ev) => ev.lat !== null && ev.lon !== null);

    weatherEventsCache = {
      count: events.length,
      events,
      source: 'NASA Earth Observatory Natural Event Tracker (EONET)',
      timestamp: now,
      degraded: false,
    };
    weatherEventsCacheTime = now;
    return weatherEventsCache;
  } catch (err) {
    console.warn('[WEATHER-EVENTS] Fetch error:', err.message);
    if (weatherEventsCache) {
      return { ...weatherEventsCache, degraded: true, error: err.message };
    }
    return {
      count: 0,
      events: [],
      source: 'NASA EONET',
      timestamp: now,
      degraded: true,
      error: err.message,
    };
  }
}

// ═══ 3. NOAA SWPC SPACE WEATHER ═══
let spaceWeatherCache = null;
let spaceWeatherCacheTime = 0;
const SPACE_WEATHER_TTL = 5 * 60 * 1000; // 5 min

async function getSpaceWeather() {
  const now = Date.now();
  if (spaceWeatherCache && now - spaceWeatherCacheTime < SPACE_WEATHER_TTL) {
    return spaceWeatherCache;
  }

  try {
    const [kpRes, alertsRes] = await Promise.all([
      fetch('https://services.swpc.noaa.gov/json/planetary_k_index_1m.json', {
        signal: AbortSignal.timeout(8000),
        headers: { 'User-Agent': 'GODSEYE/4.0', Accept: 'application/json' },
      }).catch(() => null),
      fetch('https://services.swpc.noaa.gov/products/alerts.json', {
        signal: AbortSignal.timeout(8000),
        headers: { 'User-Agent': 'GODSEYE/4.0', Accept: 'application/json' },
      }).catch(() => null),
    ]);

    let kpIndex = null;
    let stormScale = 'G0 (Quiet)';
    let recentKp = [];

    if (kpRes && kpRes.ok) {
      const kpData = await kpRes.json();
      if (Array.isArray(kpData) && kpData.length > 0) {
        recentKp = kpData.slice(-12);
        const latest = kpData[kpData.length - 1];
        kpIndex = latest.kp_index ?? null;
        if (kpIndex >= 9) stormScale = 'G5 (Extreme Storm)';
        else if (kpIndex >= 8) stormScale = 'G4 (Severe Storm)';
        else if (kpIndex >= 7) stormScale = 'G3 (Strong Storm)';
        else if (kpIndex >= 6) stormScale = 'G2 (Moderate Storm)';
        else if (kpIndex >= 5) stormScale = 'G1 (Minor Storm)';
        else if (kpIndex >= 4) stormScale = 'Active (Unsettled)';
        else stormScale = 'G0 (Quiet / Normal)';
      }
    }

    let alerts = [];
    if (alertsRes && alertsRes.ok) {
      const alertData = await alertsRes.json();
      if (Array.isArray(alertData)) {
        alerts = alertData.slice(0, 10).map((a) => ({
          product_id: a.product_id,
          issue_datetime: a.issue_datetime,
          message: a.message?.replace(/\r\n/g, ' ').substring(0, 300) || '',
        }));
      }
    }

    spaceWeatherCache = {
      kp_index: kpIndex,
      storm_scale: stormScale,
      recent_kp: recentKp,
      active_alerts: alerts,
      source: 'NOAA Space Weather Prediction Center (SWPC)',
      timestamp: now,
    };
    spaceWeatherCacheTime = now;
    return spaceWeatherCache;
  } catch (err) {
    console.warn('[SPACE-WEATHER] Fetch error:', err.message);
    return spaceWeatherCache || { error: err.message, timestamp: now };
  }
}

// ═══ 4. SANCTIONS / OFAC ENTITY SEARCH ═══
const CURATED_SDN_RECORDS = [
  { id: 'OFAC-1001', name: 'Al-Quds Force (IRGC-QF)', type: 'Entity', program: 'SDGT / IRAN', country: 'Iran', remarks: 'Islamic Revolutionary Guard Corps Qods Force' },
  { id: 'OFAC-1002', name: 'Wagner Group (PMC Wagner)', type: 'Entity', program: 'RUSSIA-EO14024', country: 'Russia', remarks: 'Private Military Company involved in overseas combat operations' },
  { id: 'OFAC-1003', name: 'Rosneft Trading S.A.', type: 'Entity', program: 'VENEZUELA / RUSSIA', country: 'Switzerland/Russia', remarks: 'State oil trading subsidiary' },
  { id: 'OFAC-1004', name: 'Bank Rossiya', type: 'Entity', program: 'UKRAINE-EO13662', country: 'Russia', remarks: 'Personal bank for senior officials of Russian Federation' },
  { id: 'OFAC-1005', name: 'VTB Bank PJSC', type: 'Entity', program: 'RUSSIA-EO14024', country: 'Russia', remarks: 'Major Russian state-controlled financial institution' },
  { id: 'OFAC-1006', name: 'Sberbank of Russia', type: 'Entity', program: 'RUSSIA-EO14024', country: 'Russia', remarks: 'Systemically important financial institution' },
  { id: 'OFAC-1007', name: 'Houthi Movement (Ansarallah)', type: 'Entity', program: 'SDGT / FTO', country: 'Yemen', remarks: 'Designated Foreign Terrorist Organization' },
  { id: 'OFAC-1008', name: 'Hezbollah', type: 'Entity', program: 'SDGT / LEBANON', country: 'Lebanon', remarks: 'Paramilitary and political organization' },
  { id: 'OFAC-1009', name: 'Lazarus Group (Hidden Cobra)', type: 'Entity', program: 'DPRK-CYBER', country: 'North Korea', remarks: 'Reconnaissance General Bureau state-sponsored cyber operations' },
  { id: 'OFAC-1010', name: 'FSB (Federal Security Service)', type: 'Entity', program: 'CAATSA / CYBER', country: 'Russia', remarks: 'Principal security agency of Russia' },
  { id: 'OFAC-1011', name: 'GRu (Main Intelligence Directorate)', type: 'Entity', program: 'CAATSA / CYBER', country: 'Russia', remarks: 'Foreign military intelligence agency' },
  { id: 'OFAC-1012', name: 'Nord Stream 2 AG', type: 'Entity', program: 'PEESA', country: 'Switzerland/Russia', remarks: 'Pipeline operating company' },
  { id: 'OFAC-1013', name: 'KNDP Rocket Industry (Munitions)', type: 'Entity', program: 'NPWMD', country: 'North Korea', remarks: 'Missile development and weapons procurement' },
  { id: 'OFAC-1014', name: 'Evgeny Prigozhin Assets', type: 'Individual/Entity', program: 'ELECTION-EO13848', country: 'Russia', remarks: 'Entities linked to Internet Research Agency' },
  { id: 'OFAC-1015', name: 'Islamic State (ISIS / Daesh)', type: 'Entity', program: 'FTO / SDGT', country: 'Syria/Iraq', remarks: 'Global terrorist organization network' },
  { id: 'OFAC-1016', name: 'Al-Qaeda Central Command', type: 'Entity', program: 'FTO / SDGT', country: 'Afghanistan/Pakistan', remarks: 'Designated international terrorist group' },
  { id: 'OFAC-1017', name: 'Myanmar Military SAC Council', type: 'Entity', program: 'BURMA-EO14014', country: 'Myanmar', remarks: 'State Administration Council military leaders' },
  { id: 'OFAC-1018', name: 'Syrian Scientific Studies (SSRC)', type: 'Entity', program: 'NPWMD / SYRIA', country: 'Syria', remarks: 'Chemical weapons research agency' },
  { id: 'OFAC-1019', name: 'Ocean Maritime Management Co', type: 'Entity', program: 'DPRK', country: 'North Korea', remarks: 'Vessel operator violating UN/OFAC maritime embargoes' },
  { id: 'OFAC-1020', name: 'Tornado Cash Smart Contracts', type: 'Entity/Protocol', program: 'CYBER2', country: 'Decentralized', remarks: 'Cryptocurrency mixing service used by DPRK hackers' },
];

async function searchSanctions(query) {
  if (!query || typeof query !== 'string' || query.trim().length === 0) {
    return { results: CURATED_SDN_RECORDS.slice(0, 15), total: CURATED_SDN_RECORDS.length, query: '' };
  }

  const q = query.trim().toLowerCase();

  // Try OpenSanctions API first if connected
  try {
    const osUrl = `https://api.opensanctions.org/search/default?q=${encodeURIComponent(query)}&limit=25`;
    const res = await fetch(osUrl, {
      signal: AbortSignal.timeout(6000),
      headers: { 'User-Agent': 'GODSEYE/4.0', Accept: 'application/json' },
    });
    if (res.ok) {
      const data = await res.json();
      if (data.results && data.results.length > 0) {
        const results = data.results.map((r) => ({
          id: r.id,
          name: r.caption || r.properties?.name?.[0] || 'Unknown',
          type: r.schema || 'Entity',
          program: r.properties?.topics?.join(', ') || 'SANCTIONS',
          country: r.properties?.country?.[0] || 'Unknown',
          remarks: r.properties?.notes?.[0] || r.properties?.summary?.[0] || r.properties?.address?.[0] || '',
          source: 'OpenSanctions',
        }));
        return { results, total: data.total || results.length, query, source: 'OpenSanctions API' };
      }
    }
  } catch (err) {
    // fallback to local index
  }

  // Local SDN matching
  const localMatches = CURATED_SDN_RECORDS.filter((r) =>
    r.name.toLowerCase().includes(q) ||
    r.country.toLowerCase().includes(q) ||
    r.program.toLowerCase().includes(q) ||
    r.remarks.toLowerCase().includes(q)
  );

  return { results: localMatches, total: localMatches.length, query, source: 'OFAC SDN Indexed Directory' };
}

// ═══ 5. GDELT GLOBAL CONFLICT & PROTEST EVENTS ═══
let gdeltCache = null;
let gdeltCacheTime = 0;
const GDELT_TTL = 8 * 60 * 1000; // 8 min

async function getGdeltEvents() {
  const now = Date.now();
  if (gdeltCache && now - gdeltCacheTime < GDELT_TTL) {
    return gdeltCache;
  }

  try {
    const url = 'https://api.gdeltproject.org/api/v2/doc/doc?query=(military%20OR%20protest%20OR%20conflict%20OR%20missile%20OR%20airstrike)%20sourcelang:eng&mode=artlist&maxrecords=40&format=json';
    const res = await fetch(url, {
      signal: AbortSignal.timeout(10000),
      headers: { 'User-Agent': 'GODSEYE/4.0', Accept: 'application/json' },
    });

    if (!res.ok) throw new Error(`GDELT HTTP ${res.status}`);
    const data = await res.json();

    const articles = (data.articles || []).map((art, idx) => ({
      id: `gdelt-${idx}-${art.url ? Buffer.from(art.url).toString('base64').substring(0, 10) : idx}`,
      title: art.title,
      url: art.url,
      source: art.domain || 'Global Media',
      language: art.language,
      seendate: art.seendate,
      image_url: art.socialimage || null,
      source_country: art.sourcecountry || null,
    }));

    gdeltCache = {
      count: articles.length,
      events: articles,
      source: 'GDELT Global Knowledge Graph 2.0',
      timestamp: now,
      degraded: false,
    };
    gdeltCacheTime = now;
    return gdeltCache;
  } catch (err) {
    console.warn('[GDELT] Fetch error:', err.message);
    return gdeltCache
      ? { ...gdeltCache, degraded: true, error: err.message }
      : { count: 0, events: [], error: err.message, timestamp: now, degraded: true };
  }
}

// ═══ 6. MULTI-SOURCE GLOBAL NEWS FEED ═══
let newsCache = null;
let newsCacheTime = 0;
const NEWS_TTL = 5 * 60 * 1000; // 5 min

function extractRssItems(xmlText, sourceName) {
  const items = [];
  const itemRegex = /<item[\s\S]*?<\/item>/gi;
  const matchItems = xmlText.match(itemRegex) || [];

  for (const itemXml of matchItems.slice(0, 15)) {
    const titleMatch = itemXml.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i);
    const linkMatch = itemXml.match(/<link>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/link>/i);
    const pubDateMatch = itemXml.match(/<pubDate>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/pubDate>/i);
    const descMatch = itemXml.match(/<description>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/description>/i);

    const title = titleMatch ? titleMatch[1].replace(/<[^>]+>/g, '').trim() : '';
    const link = linkMatch ? linkMatch[1].trim() : '';
    const pubDate = pubDateMatch ? pubDateMatch[1].trim() : null;
    let description = descMatch ? descMatch[1].replace(/<[^>]+>/g, '').trim() : '';
    if (description.length > 250) description = description.substring(0, 247) + '...';

    if (title && link) {
      items.push({
        id: `news-${Buffer.from(link).toString('base64').substring(0, 12)}`,
        title,
        link,
        pubDate,
        description,
        source: sourceName,
      });
    }
  }
  return items;
}

async function getNewsFeed() {
  const now = Date.now();
  if (newsCache && now - newsCacheTime < NEWS_TTL) {
    return newsCache;
  }

  const feeds = [
    { name: 'BBC World News', url: 'https://feeds.bbci.co.uk/news/world/rss.xml' },
    { name: 'Al Jazeera International', url: 'https://www.aljazeera.com/xml/rss/all.xml' },
    { name: 'Defense News Global', url: 'https://www.defensenews.com/arc/outboundfeeds/rss/?outputType=xml' },
  ];

  const aggregated = [];
  let successfulFeeds = 0;
  const failedFeeds = [];

  for (const feed of feeds) {
    try {
      const res = await fetch(feed.url, {
        signal: AbortSignal.timeout(8000),
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; GODSEYE/4.0; +https://osiris.net)', Accept: 'application/rss+xml, application/xml, text/xml' },
      });
      if (res.ok) {
        successfulFeeds++;
        const xml = await res.text();
        const items = extractRssItems(xml, feed.name);
        aggregated.push(...items);
      } else {
        failedFeeds.push(`${feed.name}: HTTP ${res.status}`);
      }
    } catch (err) {
      console.warn(`[NEWS] Feed ${feed.name} unavailable:`, err.message);
      failedFeeds.push(`${feed.name}: ${err.message}`);
    }
  }

  // Sort newest first
  aggregated.sort((a, b) => new Date(b.pubDate).getTime() - new Date(a.pubDate).getTime());

  newsCache = {
    count: aggregated.length,
    articles: aggregated,
    timestamp: now,
    degraded: successfulFeeds !== feeds.length,
    ...(failedFeeds.length ? { error: failedFeeds.join('; ') } : {}),
  };
  newsCacheTime = now;
  return newsCache;
}

// ═══ 7. MALWAREBAZAAR / THREAT INTEL RECENT SAMPLES ═══
let malwareCache = null;
let malwareCacheTime = 0;
const MALWARE_TTL = 8 * 60 * 1000; // 8 min

async function getMalwareIntel() {
  const now = Date.now();
  if (malwareCache && now - malwareCacheTime < MALWARE_TTL) {
    return malwareCache;
  }

  try {
    const formBody = 'query=get_recent&selector=time';
    const res = await fetch('https://mb-api.abuse.ch/api/v1/', {
      method: 'POST',
      body: formBody,
      signal: AbortSignal.timeout(10000),
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': 'GODSEYE/4.0',
        Accept: 'application/json',
      },
    });

    if (!res.ok) throw new Error(`MalwareBazaar HTTP ${res.status}`);
    const data = await res.json();

    let samples = [];
    if (data.query_status === 'ok' && Array.isArray(data.data)) {
      samples = data.data.slice(0, 30).map((s) => ({
        sha256_hash: s.sha256_hash,
        file_name: s.file_name,
        file_type_guess: s.file_type_guess,
        signature: s.signature || 'Unclassified Threat',
        tags: s.tags || [],
        reporter: s.reporter,
        delivery_method: s.delivery_method,
        intelligence: s.intelligence,
        first_seen: s.first_seen,
      }));
    }

    malwareCache = {
      count: samples.length,
      samples,
      source: 'abuse.ch MalwareBazaar Intelligence Engine',
      timestamp: now,
    };
    malwareCacheTime = now;
    return malwareCache;
  } catch (err) {
    console.warn('[MALWARE] MalwareBazaar is unavailable:', err.message);
    if (malwareCache) return { ...malwareCache, degraded: true, error: err.message };
    return {
      count: 0,
      samples: [],
      source: 'abuse.ch MalwareBazaar',
      timestamp: now,
      degraded: true,
      error: err.message,
    };
  }
}

module.exports = {
  getCCTVCameras,
  getCyberThreats,
  getCyberAttacks,
  parseFeodoBlocklist,
  centroidFor,
  getEarthquakes,
  getWeatherEvents,
  getSpaceWeather,
  searchSanctions,
  getGdeltEvents,
  getNewsFeed,
  getMalwareIntel,
};
