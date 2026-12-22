# Changes since the previous run: Stevens, WA

- Run: 2026-12-22T20:03:54.582Z

## Cells

Parcel x layer cells: newly broken 9, still broken 1, recovered 1, newly unavailable 4.

### Newly broken

| Parcel | Layer | Was | Now | Detail |
|---|---|---|---|---|
| 8974701 | Public water/sewer | ok | mismatch | publicUtilities.water: expected "not\_found", got "unavailable"; publicUtilities.sewer: expected "not\_found", got "unavailable" |
| 8974701 | Zoning | ok | mismatch | zoning.code: expected "RA-5", got null |
| 8974701 | Zoning rules | ok | mismatch | zoningRules.code: expected "RA-5", got null |
| 8974701 | Assessment | ok | mismatch | assessment.propertyClass: expected "99", got null |
| 0763202 | Zoning | ok | mismatch | zoning.code: expected "R-1", got null |
| 0763202 | Zoning rules | ok | mismatch | zoningRules.code: expected "R-1", got null |
| 0763202 | Assessment | ok | error | Stevens County Assessor timed out |
| 0231200 | Zoning | ok | mismatch | zoning.code: expected "R1", got null |
| 2371220 | Wetlands | ok | error | HTTP 502: Wetland data unavailable: USFWS NWI returned 503; retry returned 503 |

### Still broken

| Parcel | Layer | Was | Now | Detail |
|---|---|---|---|---|
| 2214900 | Wetlands | error | error | HTTP 502: Wetland data unavailable: USFWS NWI timeout after 8s; retry returned 503 |

### Recovered

| Parcel | Layer | Was | Now | Detail |
|---|---|---|---|---|
| 8974701 | Wetlands | error | ok | HTTP 502: Wetland data unavailable: USFWS NWI returned 503; retry returned 503 |

### Newly unavailable

| Parcel | Layer | Was | Now | Detail |
|---|---|---|---|---|
| 0763202 | Public water/sewer | ok | unavailable | water likely \(Stevens Co Pud - Suncrest\); sewer unavailable |
| 0763202 | Property tax | ok | unavailable | unavailable: property tax not available |
| 0231200 | Property tax | ok | unavailable | unavailable: The county tax site did not answer automated lookups. Open the tax bill on the county site. |
| 2371220 | Property tax | ok | unavailable | unavailable: The county tax site did not answer automated lookups. Open the tax bill on the county site. |

