# Dashboard architecture

The existing CesiumJS viewer remains the rendering root. The new modules are
additive and expose classes on `window`:

- `SurveillanceApiClient`
- `SurveillanceLayerManager`
- `SurveillanceEventRenderer`
- `SurveillanceEventInspector`
- `SurveillanceFilterManager`
- `SurveillanceGlobalSearch`
- `SurveillanceHistoryManager`
- `SurveillanceTimelineController`
- `SurveillanceSourceHealth`
- `DashboardState`

Legacy components continue to use existing APIs. Unified event rendering can
consume `/api/v1/events` without rebuilding the Cesium scene.
