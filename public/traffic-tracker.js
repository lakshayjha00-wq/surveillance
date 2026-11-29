/**
 * OpenStreetMap road geometry viewer; live traffic data is not provided.
 */
(function () {
  'use strict';

  let viewer = null;
  let trafficDataSource = null;
  let isEnabled = false;
  let updateTimer = null;
  let cameraListener = null;

  // Active state parameters
  const state = {
    roads: [],
    lastError: null,
    selectedRoadId: null,
    lastBbox: null
  };

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (char) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    })[char]);
  }

  // Get current camera altitude in meters
  function getCameraAltitude() {
    if (!viewer) return 100000;
    const height = viewer.camera.positionCartographic.height;
    return height;
  }

  // Find camera viewport bounding box
  function getViewportBounds() {
    if (!viewer) return null;
    const rect = viewer.camera.computeViewRectangle(viewer.scene.globe.ellipsoid);
    if (!rect) return null;

    return {
      west: Cesium.Math.toDegrees(rect.west),
      south: Cesium.Math.toDegrees(rect.south),
      east: Cesium.Math.toDegrees(rect.east),
      north: Cesium.Math.toDegrees(rect.north)
    };
  }

  function ensureLayers() {
    if (!viewer && window.viewer) {
      viewer = window.viewer;
      trafficDataSource = new Cesium.CustomDataSource('street-traffic');
      viewer.dataSources.add(trafficDataSource);
    }
    return viewer;
  }

  // Parse Overpass API JSON format into roads
  function parseOverpassData(data) {
    const roads = [];
    if (!data.elements) return roads;

    const elements = data.elements.filter(e => e.type === "way" && e.geometry);
    
    elements.forEach((e, index) => {
      const points = e.geometry.map(g => ({ lat: g.lat, lon: g.lon }));
      if (points.length < 2) return;

      const tags = e.tags || {};
      const name = tags.name || tags.ref || `Unidentified Street (${tags.highway || 'road'})`;

      roads.push({
        id: `osm-road-${e.id}-${index}`,
        name,
        points,
      });
    });

    return roads;
  }

  // Fetch road geometry only; Overpass does not provide live traffic conditions.
  async function fetchTrafficData() {
    ensureLayers();
    if (!isEnabled || !viewer) return;

    const alt = getCameraAltitude();
    if (alt > 15000) {
      // Too high
      state.roads = [];
      clearMapEntities();
      updatePanelUi(true);
      return;
    }

    const bounds = getViewportBounds();
    if (!bounds) return;

    // Throttle fetches if camera has barely moved
    if (state.lastBbox) {
      const dcLat = Math.abs((bounds.north + bounds.south)/2 - (state.lastBbox.north + state.lastBbox.south)/2);
      const dcLon = Math.abs((bounds.east + bounds.west)/2 - (state.lastBbox.east + state.lastBbox.west)/2);
      if (dcLat < 0.0015 && dcLon < 0.0015 && state.roads.length > 0) {
        return; // camera stationary, skip refresh
      }
    }
    state.lastBbox = bounds;

    try {
      // Query motorway, trunk, primary, secondary roads in bbox
      const query = `[out:json][timeout:3];way["highway"~"motorway|trunk|primary|secondary|tertiary"](${bounds.south.toFixed(4)},${bounds.west.toFixed(4)},${bounds.north.toFixed(4)},${bounds.east.toFixed(4)});out geom 45;`;
      const url = `/api/overpass?q=${encodeURIComponent(query)}`;
      
      const controller = new AbortController();
      const id = setTimeout(() => controller.abort(), 4000); // 4s timeout for snappy UI
      
      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(id);
      
      if (!res.ok) throw new Error("Overpass HTTP " + res.status);
      const data = await res.json();
      const loadedRoads = parseOverpassData(data);
      
      if (loadedRoads.length > 0) {
        state.roads = loadedRoads;
        state.lastError = null;
        console.log(`[TRAFFIC] Loaded ${loadedRoads.length} roads from OpenStreetMap.`);
      } else {
        state.roads = [];
        state.lastError = null;
      }
    } catch (err) {
      console.warn("[TRAFFIC] OpenStreetMap road geometry unavailable:", err.message);
      state.roads = [];
      state.lastError = err.message;
    }

    renderRoadsOnMap();
    updatePanelUi(false);
  }

  // Clear map layers
  function clearMapEntities() {
    if (trafficDataSource) trafficDataSource.entities.removeAll();
  }

  function getRoadColor() {
    return Cesium.Color.fromCssColorString('#64748b');
  }

  function renderRoadsOnMap() {
    if (!viewer || !trafficDataSource) return;
    trafficDataSource.entities.removeAll();

    state.roads.forEach(r => {
      const positions = r.points.map(p => Cesium.Cartesian3.fromDegrees(p.lon, p.lat, 0));
      const color = getRoadColor();

      trafficDataSource.entities.add({
        id: r.id,
        name: r.name,
        polyline: {
          positions,
          width: 3.0,
          material: new Cesium.PolylineGlowMaterialProperty({
            glowPower: 0.15,
            color: color.withAlpha(0.85)
          }),
          clampToGround: true
        },
        description: `<b>${escapeHtml(r.name)}</b><br/>OpenStreetMap road geometry; live traffic conditions are unavailable.`
      });
    });

    viewer.scene.requestRender();
  }

  function updatePanelUi(isAltAlert) {
    const pane = document.getElementById('intel-panel-traffic');
    if (!pane) return;

    pane.innerHTML = '';
    if (isAltAlert) {
      const alert = document.createElement('div');
      alert.className = 'traffic-zoom-alert';
      alert.textContent = 'Zoom in below 15 km to load OpenStreetMap road geometry. Live traffic conditions are unavailable.';
      pane.appendChild(alert);
      return;
    }

    if (state.roads.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'intel-empty';
      empty.textContent = state.lastError
        ? 'OpenStreetMap road geometry is unavailable for this viewport. Live traffic data is unavailable.'
        : 'No road geometry found in this viewport. Live traffic data is unavailable.';
      pane.appendChild(empty);
      return;
    }

    const container = document.createElement('div');
    container.className = 'traffic-overview-container';
    const notice = document.createElement('div');
    notice.className = 'traffic-alert-banner';
    notice.textContent = 'OpenStreetMap road geometry only. Live traffic conditions are unavailable.';
    container.appendChild(notice);

    const metric = document.createElement('div');
    metric.className = 'traffic-metric-card';
    metric.innerHTML = '<div class="traffic-metric-title">Traffic data status</div><div class="traffic-metric-value" style="color:#f59e0b;">UNAVAILABLE</div>';
    const detail = document.createElement('div');
    detail.style.cssText = 'font-size:10px;color:var(--text-secondary);margin-top:8px;';
    detail.textContent = state.roads.length + ' road segments loaded; no live speeds or incidents are available.';
    metric.appendChild(detail);
    container.appendChild(metric);

    const heading = document.createElement('h3');
    heading.className = 'traffic-actions-header';
    heading.textContent = 'OpenStreetMap Road Segments';
    container.appendChild(heading);

    const list = document.createElement('div');
    list.className = 'traffic-roads-list';
    const sortedRoads = [...state.roads].sort((a, b) => a.name.localeCompare(b.name));
    sortedRoads.forEach((road) => {
      const card = document.createElement('article');
      card.className = 'traffic-card-road';
      card.dataset.roadId = road.id;
      const cardHeading = document.createElement('div');
      cardHeading.className = 'traffic-road-head';
      const title = document.createElement('span');
      title.className = 'traffic-road-title';
      title.title = road.name;
      title.textContent = road.name;
      const badge = document.createElement('span');
      badge.className = 'traffic-status-pill';
      badge.textContent = 'ROAD GEOMETRY';
      cardHeading.append(title, badge);
      card.appendChild(cardHeading);
      const meta = document.createElement('div');
      meta.className = 'traffic-road-meta';
      meta.innerHTML = '<span>Live speed: unavailable</span><span>Traffic data: not configured</span>';
      card.appendChild(meta);
      list.appendChild(card);
    });
    container.appendChild(list);
    pane.appendChild(container);

    list.querySelectorAll('.traffic-card-road').forEach((card) => {
      card.addEventListener('click', () => {
        const road = state.roads.find((item) => item.id === card.dataset.roadId);
        if (!road || road.points.length === 0) return;
        state.selectedRoadId = road.id;
        const center = road.points[Math.floor(road.points.length / 2)];
        viewer.camera.flyTo({
          destination: Cesium.Cartesian3.fromDegrees(center.lon, center.lat, 2200),
          orientation: {
            heading: Cesium.Math.toRadians(0),
            pitch: Cesium.Math.toRadians(-45),
            roll: 0
          },
          duration: 1.8
        });
      });
    });
  }

  function setTrafficEnabled(on) {
    isEnabled = on;
    ensureLayers();
    if (!viewer) return;

    clearMapEntities();

    if (on) {
      // Refresh traffic data periodically (every 7 seconds)
      fetchTrafficData();
      updateTimer = setInterval(fetchTrafficData, 7000);

      // Listen for camera movements to load new OSM roads on map view updates
      cameraListener = viewer.camera.moveEnd.addEventListener(fetchTrafficData);

    } else {
      clearInterval(updateTimer);
      updateTimer = null;

      if (cameraListener) {
        cameraListener(); // unsubscribe camera moveEnd
        cameraListener = null;
      }
      state.roads = [];
      state.lastBbox = null;

      const pane = document.getElementById('intel-panel-traffic');
      state.lastError = null;
      if (pane) pane.innerHTML = `<div class="intel-empty">Enable the OpenStreetMap road layer to view road geometry. Live traffic conditions are unavailable.</div>`;
    }
    viewer.scene.requestRender();
  }

  function initUi() {
    document.getElementById('toggleTraffic')?.addEventListener('change', (e) => {
      setTrafficEnabled(e.target.checked);
    });
  }

  function boot() {
    const wait = setInterval(() => {
      if (!window.viewer) return;
      clearInterval(wait);
      ensureLayers();
      initUi();
    }, 200);
  }

  boot();
})();
