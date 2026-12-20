# Data coverage

The application reports only configured and available provider coverage.
Configured regions are not evidence of complete worldwide monitoring.

FIRMS region keys: `north_america`, `south_america`, `europe`, `africa`,
`middle_east`, `south_asia`, `east_asia`, `southeast_asia`, `oceania`,
`polar_north`, `polar_south`. `global` is reserved and is not enabled for
provider requests.

Configure the provider with `FIRMS_MAP_KEY` and `FIRMS_REGIONS`.
The default is `middle_east`. Region requests are batched and overlapping
results are deduplicated by latitude, longitude, acquisition date/time, and
instrument.
