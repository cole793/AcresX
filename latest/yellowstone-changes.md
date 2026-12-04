# Changes since the previous run: Yellowstone, MT

- Run: 2026-12-04T21:44:29.633Z

## Cells

Parcel x layer cells: newly broken 3, still broken 2, recovered 4, newly unavailable 0.

### Newly broken

| Parcel | Layer | Was | Now | Detail |
|---|---|---|---|---|
| 03072530104010000 | Wetlands | ok | error | HTTP 502: Wetland data unavailable: USFWS NWI returned 503; retry returned 503 |
| 03103333303010000 | Wetlands | ok | error | HTTP 502: Wetland data unavailable: USFWS NWI returned 503; retry returned 503 |
| 03103233202670000 | Wetlands | ok | error | HTTP 502: Wetland data unavailable: USFWS NWI returned 503; retry returned 503 |

### Still broken

| Parcel | Layer | Was | Now | Detail |
|---|---|---|---|---|
| 03103233201230000 | Wetlands | error | error | HTTP 502: Wetland data unavailable: USFWS NWI returned 503; retry timeout after 6s |
| 03113517000000000 | Wetlands | error | error | HTTP 502: Wetland data unavailable: USFWS NWI returned 503; retry returned 503 |

### Recovered

| Parcel | Layer | Was | Now | Detail |
|---|---|---|---|---|
| 03103233202530000 | Wetlands | error | ok | HTTP 502: Wetland data unavailable: USFWS NWI returned 503; retry timeout after 6s |
| 03113519316050000 | Wetlands | error | ok | HTTP 502: Wetland data unavailable: USFWS NWI timeout after 8s; retry returned 503 |
| 03072528309010000 | Wetlands | error | ok | HTTP 502: Wetland data unavailable: USFWS NWI returned 503; retry timeout after 6s |
| 03103333414250000 | Wetlands | error | ok | HTTP 502: Wetland data unavailable: USFWS NWI returned 503; retry timeout after 6s |

