# Changes since the previous run: Kootenai, ID

- Run: 2026-12-04T21:30:31.773Z

## Cells

Parcel x layer cells: newly broken 2, still broken 0, recovered 4, newly unavailable 2.

### Newly broken

| Parcel | Layer | Was | Now | Detail |
|---|---|---|---|---|
| 48N03W312100 | Flood | ok | error | HTTP 502: Flood data unavailable: FEMA NFHL returned 525; retry timeout after 6s; Esri USA Flood Hazard Areas returned 404 |
| C72150040140 | Wetlands | skipped | error | HTTP 502: Wetland data unavailable: USFWS NWI timeout after 8s; retry returned 503 |

### Recovered

| Parcel | Layer | Was | Now | Detail |
|---|---|---|---|---|
| 015270010070 | Wetlands | error | ok | HTTP 502: Wetland data unavailable: USFWS NWI timeout after 8s; retry returned 503 |
| 47N02W035500 | Wetlands | error | ok | HTTP 502: Wetland data unavailable: USFWS NWI returned 503; retry returned 503 |
| 47N02W040800 | Parcel | error | ok | HTTP 502: Idaho parcel sources failed for Kootenai: Kootenai County parcel layer timed out after 8s; Idaho parcel service request cancelled |
| C72150040140 | Parcel | error | ok | HTTP 502: Idaho parcel sources failed for Kootenai: Kootenai County parcel layer timed out after 8s; Idaho parcel service request cancelled |

### Newly unavailable

| Parcel | Layer | Was | Now | Detail |
|---|---|---|---|---|
| 49N03W324950 | Public water/sewer | ok | unavailable | water unavailable; sewer unavailable |
| 007740020050 | Public water/sewer | ok | unavailable | water unavailable; sewer unavailable |

