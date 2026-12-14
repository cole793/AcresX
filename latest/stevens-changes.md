# Changes since the previous run: Stevens, WA

- Run: 2026-12-14T04:33:09.208Z

## Cells

Parcel x layer cells: newly broken 1, still broken 0, recovered 2, newly unavailable 5.

### Newly broken

| Parcel | Layer | Was | Now | Detail |
|---|---|---|---|---|
| 8974701 | Wetlands | ok | error | HTTP 502: Wetland data unavailable: USFWS NWI returned 503; retry returned 503 |

### Recovered

| Parcel | Layer | Was | Now | Detail |
|---|---|---|---|---|
| 8974701 | Zoning | mismatch | ok | zoning.code: expected "RA-5", got null |
| 8974701 | Zoning rules | mismatch | ok | zoningRules.code: expected "RA-5", got null |

### Newly unavailable

| Parcel | Layer | Was | Now | Detail |
|---|---|---|---|---|
| 0000500 | Property tax | ok | unavailable | unavailable: property tax not available |
| 2214900 | Property tax | ok | unavailable | unavailable: property tax not available |
| 2611300 | Property tax | ok | unavailable | unavailable: property tax not available |
| 2342700 | Property tax | ok | unavailable | unavailable: property tax not available |
| 5320900 | Property tax | ok | unavailable | unavailable: property tax not available |

