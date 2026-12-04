# Changes since the previous run: Gallatin, MT

- Run: 2026-12-04T21:30:32.568Z

## Cells

Parcel x layer cells: newly broken 1, still broken 1, recovered 2, newly unavailable 1.

### Newly broken

| Parcel | Layer | Was | Now | Detail |
|---|---|---|---|---|
| 06079801358210000 | Wetlands | ok | error | HTTP 502: Wetland data unavailable: USFWS NWI returned 503; retry returned 503 |

### Still broken

| Parcel | Layer | Was | Now | Detail |
|---|---|---|---|---|
| 06079812230210000 | Wetlands | error | error | HTTP 502: Wetland data unavailable: USFWS NWI returned 503; retry timeout after 6s |

### Recovered

| Parcel | Layer | Was | Now | Detail |
|---|---|---|---|---|
| 06033804413010000 | Wetlands | error | ok | HTTP 502: Wetland data unavailable: USFWS NWI returned 503; retry returned 503 |
| 06110827101470000 | Wetlands | error | ok | HTTP 502: Wetland data unavailable: USFWS NWI returned 503; retry returned 503 |

### Newly unavailable

| Parcel | Layer | Was | Now | Detail |
|---|---|---|---|---|
| 06042734301530000 | Public water/sewer | ok | unavailable | water unavailable; sewer unavailable |

