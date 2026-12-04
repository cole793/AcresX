# Changes since the previous run: Stevens, WA

- Run: 2026-12-04T21:37:54.666Z

## Cells

Parcel x layer cells: newly broken 2, still broken 2, recovered 27, newly unavailable 0.

### Newly broken

| Parcel | Layer | Was | Now | Detail |
|---|---|---|---|---|
| 2378200 | Wetlands | ok | error | HTTP 502: Wetland data unavailable: USFWS NWI returned 503; retry timeout after 6s |
| 8673053 | Wetlands | ok | error | HTTP 502: Wetland data unavailable: USFWS NWI timeout after 8s; retry returned 503 |

### Still broken

| Parcel | Layer | Was | Now | Detail |
|---|---|---|---|---|
| 2371220 | Wetlands | error | error | HTTP 502: Wetland data unavailable: USFWS NWI returned 503; retry returned 503 |
| 2611300 | Wetlands | error | error | HTTP 502: Wetland data unavailable: USFWS NWI returned 503; retry timeout after 6s |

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
| 0231200 | Assessment | mismatch | ok | assessment.propertyClass: expected "11", got null |
| 2371220 | Flood | mismatch | ok | flood.high: expected true, got false |
| 2371220 | Zoning | mismatch | ok | zoning.code: expected "RA-10", got null |
| 2371220 | Zoning rules | mismatch | ok | zoningRules.code: expected "RA-10", got null |
| 2371220 | Assessment | error | ok | Stevens County Assessor timed out |
| 2378200 | Assessment | error | ok | Stevens County Assessor timed out |
| 2214900 | Assessment | error | ok | Stevens County Assessor timed out |
| 2611300 | Assessment | error | ok | Stevens County Assessor timed out |
| 8673053 | Flood | mismatch | ok | flood.high: expected true, got false |
| 8673053 | Assessment | error | ok | Stevens County Assessor timed out |
| 2342700 | Zoning | mismatch | ok | zoning.code: expected "AR-10", got null |
| 2342700 | Zoning rules | mismatch | ok | zoningRules.code: expected "AR-10", got null |
| 2342700 | Assessment | mismatch | ok | assessment.propertyClass: expected "88", got null |
| 5320900 | Flood | mismatch | ok | flood.high: expected true, got false |
| 5320900 | Zoning | mismatch | ok | zoning.code: expected "RA-10", got null |
| 5320900 | Zoning rules | mismatch | ok | zoningRules.code: expected "RA-10", got null |
| 5320900 | Assessment | mismatch | ok | assessment.propertyClass: expected "88", got null |
| 5317201 | Wetlands | error | ok | HTTP 502: Wetland data unavailable: USFWS NWI returned 503; retry returned 503 |
| 5317201 | Assessment | error | ok | Stevens County Assessor timed out |

