# Changes since the previous run: Kootenai, ID

- Run: 2026-12-22T19:56:37.928Z

## Cells

Parcel x layer cells: newly broken 4, still broken 1, recovered 8, newly unavailable 0.

### Newly broken

| Parcel | Layer | Was | Now | Detail |
|---|---|---|---|---|
| 0K2660010030 | Parcel | ok | error | HTTP 502: Idaho parcel sources failed for Kootenai: Kootenai County parcel layer timed out after 8s; Idaho parcel service request cancelled |
| 0153400A001A | Parcel | ok | error | HTTP 502: Idaho parcel sources failed for Kootenai: Kootenai County parcel layer timed out after 8s; Idaho parcel service request cancelled |
| 47N02W040800 | Parcel | ok | error | HTTP 502: Idaho parcel sources failed for Kootenai: Kootenai County parcel layer timed out after 8s; Idaho parcel service request cancelled |
| C72150040140 | Parcel | ok | error | HTTP 502: Idaho parcel sources failed for Kootenai: Kootenai County parcel layer timed out after 8s; Idaho parcel service request cancelled |

### Still broken

| Parcel | Layer | Was | Now | Detail |
|---|---|---|---|---|
| 47N02W035500 | Wetlands | error | error | HTTP 502: Wetland data unavailable: USFWS NWI returned 503; retry returned 503 |

### Recovered

| Parcel | Layer | Was | Now | Detail |
|---|---|---|---|---|
| 0L8210010030 | Assessment | mismatch | ok | assessment.propertyClass: expected "515", got null |
| 015270010070 | Wetlands | error | ok | HTTP 502: Wetland data unavailable: USFWS NWI timeout after 8s; retry returned 503 |
| C72150030040 | Wetlands | error | ok | HTTP 502: Wetland data unavailable: USFWS NWI returned 503; retry timeout after 6s |
| 48N03W312100 | Flood | error | ok | HTTP 502: Flood data unavailable: FEMA NFHL timeout after 8s; retry timeout after 6s; Esri USA Flood Hazard Areas returned 404 |
| 48N03W312100 | Wetlands | error | ok | HTTP 502: Wetland data unavailable: USFWS NWI returned 503; retry returned 503 |
| 0K245001002B | Wetlands | error | ok | HTTP 502: Wetland data unavailable: USFWS NWI returned 503; retry returned 503 |
| 49N03W324950 | Wetlands | error | ok | HTTP 502: Wetland data unavailable: USFWS NWI returned 503; retry returned 503 |
| 007740020050 | Wetlands | error | ok | HTTP 502: Wetland data unavailable: USFWS NWI returned 503; retry returned 503 |

