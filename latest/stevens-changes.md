# Changes since the previous run: Stevens, WA

- Run: 2026-12-23T19:44:14.145Z

## Cells

Parcel x layer cells: newly broken 2, still broken 1, recovered 9, newly unavailable 0.

### Newly broken

| Parcel | Layer | Was | Now | Detail |
|---|---|---|---|---|
| 8673053 | Wetlands | ok | error | HTTP 502: Wetland data unavailable: USFWS NWI returned 503; retry returned 503 |
| 5317201 | Wetlands | ok | error | HTTP 502: Wetland data unavailable: USFWS NWI timeout after 8s; retry timeout after 6s |

### Still broken

| Parcel | Layer | Was | Now | Detail |
|---|---|---|---|---|
| 2214900 | Wetlands | error | error | HTTP 502: Wetland data unavailable: USFWS NWI returned 503; retry returned 503 |

### Recovered

| Parcel | Layer | Was | Now | Detail |
|---|---|---|---|---|
| 8974701 | Public water/sewer | mismatch | ok | publicUtilities.water: expected "not\_found", got "unavailable"; publicUtilities.sewer: expected "not\_found", got "unavailable" |
| 8974701 | Zoning | mismatch | ok | zoning.code: expected "RA-5", got null |
| 8974701 | Zoning rules | mismatch | ok | zoningRules.code: expected "RA-5", got null |
| 8974701 | Assessment | mismatch | ok | assessment.propertyClass: expected "99", got null |
| 0763202 | Zoning | mismatch | ok | zoning.code: expected "R-1", got null |
| 0763202 | Zoning rules | mismatch | ok | zoningRules.code: expected "R-1", got null |
| 0763202 | Assessment | error | ok | Stevens County Assessor timed out |
| 0231200 | Zoning | mismatch | ok | zoning.code: expected "R1", got null |
| 2371220 | Wetlands | error | ok | HTTP 502: Wetland data unavailable: USFWS NWI returned 503; retry returned 503 |

