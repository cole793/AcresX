# Changes since the previous run: Stevens, WA

- Run: 2026-12-03T16:02:21.714Z

## Cells

Parcel x layer cells: newly broken 29, still broken 0, recovered 0, newly unavailable 30.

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
| 0231200 | Assessment | ok | mismatch | assessment.propertyClass: expected "11", got null |
| 2371220 | Flood | ok | mismatch | flood.high: expected true, got false |
| 2371220 | Wetlands | ok | error | HTTP 502: Wetland data unavailable: USFWS NWI returned 503; retry returned 503 |
| 2371220 | Zoning | ok | mismatch | zoning.code: expected "RA-10", got null |
| 2371220 | Zoning rules | ok | mismatch | zoningRules.code: expected "RA-10", got null |
| 2371220 | Assessment | ok | error | Stevens County Assessor timed out |
| 2378200 | Assessment | ok | error | Stevens County Assessor timed out |
| 2214900 | Assessment | ok | error | Stevens County Assessor timed out |
| 2611300 | Wetlands | ok | error | HTTP 502: Wetland data unavailable: USFWS NWI returned 503; retry returned 503 |
| 2611300 | Assessment | ok | error | Stevens County Assessor timed out |
| 8673053 | Flood | ok | mismatch | flood.high: expected true, got false |
| 8673053 | Assessment | ok | error | Stevens County Assessor timed out |
| 2342700 | Zoning | ok | mismatch | zoning.code: expected "AR-10", got null |
| 2342700 | Zoning rules | ok | mismatch | zoningRules.code: expected "AR-10", got null |
| 2342700 | Assessment | ok | mismatch | assessment.propertyClass: expected "88", got null |
| 5320900 | Flood | ok | mismatch | flood.high: expected true, got false |
| 5320900 | Zoning | ok | mismatch | zoning.code: expected "RA-10", got null |
| 5320900 | Zoning rules | ok | mismatch | zoningRules.code: expected "RA-10", got null |
| 5320900 | Assessment | ok | mismatch | assessment.propertyClass: expected "88", got null |
| 5317201 | Wetlands | ok | error | HTTP 502: Wetland data unavailable: USFWS NWI returned 503; retry returned 503 |
| 5317201 | Assessment | ok | error | Stevens County Assessor timed out |

### Newly unavailable

| Parcel | Layer | Was | Now | Detail |
|---|---|---|---|---|
| 0763202 | Public water/sewer | ok | unavailable | water likely \(Stevens Co Pud - Suncrest\); sewer unavailable |
| 0763202 | Property tax | ok | unavailable | unavailable: property tax not available |
| 0231200 | Public water/sewer | ok | unavailable | water likely \(Chewelah Water Dept South\); sewer unavailable |
| 0231200 | Property tax | ok | unavailable | unavailable: property tax not available |
| 2371220 | Public water/sewer | ok | unavailable | water unavailable; sewer unavailable |
| 2371220 | Property tax | ok | unavailable | unavailable: property tax not available |
| 2378200 | Public water/sewer | ok | unavailable | water unavailable; sewer unavailable |
| 2378200 | Zoning | ok | unavailable | Stevens County zoning lookup unavailable |
| 2378200 | Zoning rules | ok | unavailable | not requested: no zoning code returned \(the browser skips this call too\) |
| 2378200 | Property tax | ok | unavailable | unavailable: property tax not available |
| 2214900 | Public water/sewer | ok | unavailable | water unavailable; sewer unavailable |
| 2214900 | Zoning | ok | unavailable | Stevens County zoning lookup unavailable |
| 2214900 | Zoning rules | ok | unavailable | not requested: no zoning code returned \(the browser skips this call too\) |
| 2214900 | Property tax | ok | unavailable | unavailable: property tax not available |
| 2611300 | Public water/sewer | ok | unavailable | water unavailable; sewer unavailable |
| 2611300 | Zoning | ok | unavailable | Stevens County zoning lookup unavailable |
| 2611300 | Zoning rules | ok | unavailable | not requested: no zoning code returned \(the browser skips this call too\) |
| 2611300 | Property tax | ok | unavailable | unavailable: property tax not available |
| 8673053 | Public water/sewer | ok | unavailable | water unavailable; sewer unavailable |
| 8673053 | Zoning | ok | unavailable | Stevens County zoning lookup unavailable |
| 8673053 | Zoning rules | ok | unavailable | not requested: no zoning code returned \(the browser skips this call too\) |
| 8673053 | Property tax | ok | unavailable | unavailable: property tax not available |
| 2342700 | Public water/sewer | ok | unavailable | water unavailable; sewer unavailable |
| 2342700 | Property tax | ok | unavailable | unavailable: property tax not available |
| 5320900 | Public water/sewer | ok | unavailable | water unavailable; sewer unavailable |
| 5320900 | Property tax | ok | unavailable | unavailable: property tax not available |
| 5317201 | Public water/sewer | ok | unavailable | water unavailable; sewer unavailable |
| 5317201 | Zoning | ok | unavailable | Stevens County zoning lookup unavailable |
| 5317201 | Zoning rules | ok | unavailable | not requested: no zoning code returned \(the browser skips this call too\) |
| 5317201 | Property tax | ok | unavailable | unavailable: property tax not available |

