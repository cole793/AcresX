# Changes since the previous run: Kootenai, ID

- Run: 2026-12-23T19:38:15.690Z

## Cells

Parcel x layer cells: newly broken 3, still broken 1, recovered 4, newly unavailable 0.

### Newly broken

| Parcel | Layer | Was | Now | Detail |
|---|---|---|---|---|
| 0L8210010030 | Wetlands | ok | error | HTTP 502: Wetland data unavailable: USFWS NWI returned 503; retry returned 503 |
| 47N02W035500 | Flood | ok | mismatch | flood.high: expected true, got null; flood.zones: expected "AE", got null |
| 49N03W324950 | Wetlands | ok | error | HTTP 502: Wetland data unavailable: USFWS NWI returned 503; retry returned 503 |

### Still broken

| Parcel | Layer | Was | Now | Detail |
|---|---|---|---|---|
| 47N02W035500 | Wetlands | error | error | HTTP 502: Wetland data unavailable: USFWS NWI timeout after 8s; retry returned 503 |

### Recovered

| Parcel | Layer | Was | Now | Detail |
|---|---|---|---|---|
| 0K2660010030 | Parcel | error | ok | HTTP 502: Idaho parcel sources failed for Kootenai: Kootenai County parcel layer timed out after 8s; Idaho parcel service request cancelled |
| 0153400A001A | Parcel | error | ok | HTTP 502: Idaho parcel sources failed for Kootenai: Kootenai County parcel layer timed out after 8s; Idaho parcel service request cancelled |
| 47N02W040800 | Parcel | error | ok | HTTP 502: Idaho parcel sources failed for Kootenai: Kootenai County parcel layer timed out after 8s; Idaho parcel service request cancelled |
| C72150040140 | Parcel | error | ok | HTTP 502: Idaho parcel sources failed for Kootenai: Kootenai County parcel layer timed out after 8s; Idaho parcel service request cancelled |

