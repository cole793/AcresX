# Changes since the previous run: Spokane, WA

- Run: 2026-12-15T10:57:25.649Z

## Cells

Parcel x layer cells: newly broken 14, still broken 0, recovered 2, newly unavailable 5.

### Newly broken

| Parcel | Layer | Was | Now | Detail |
|---|---|---|---|---|
| 35204.2729 | Public water/sewer | ok | mismatch | publicUtilities.water: expected "served", got "likely"; publicUtilities.sewer: expected "served", got "likely" |
| 35204.2729 | Zoning | ok | mismatch | zoning.code: expected "R1", got null; zoning.jurisdiction: expected "City of Spokane", got "Spokane County" |
| 35204.2729 | Assessment | ok | mismatch | assessment.propertyClass: expected "77", got null |
| 35234.0602 | Zoning | ok | mismatch | zoning.code: expected "R-3", got null; zoning.jurisdiction: expected "City of Spokane Valley", got "Spokane County" |
| 35234.0602 | Assessment | ok | mismatch | assessment.propertyClass: expected "11", got null |
| 13013.2211 | Zoning | ok | mismatch | zoning.code: expected "R-1", got null; zoning.jurisdiction: expected "City of Cheney", got "Spokane County" |
| 13013.2211 | Assessment | ok | mismatch | assessment.propertyClass: expected "11", got null |
| 57344.0125 | Zoning | ok | mismatch | zoning.code: expected "RCV", got null |
| 57344.0125 | Assessment | ok | mismatch | assessment.propertyClass: expected "91", got null |
| 43341.0110 | Zoning | ok | mismatch | zoning.code: expected "LTA", got null |
| 43341.0110 | Assessment | ok | mismatch | assessment.propertyClass: expected "11", got null |
| 47071.9003 | Public water/sewer | ok | mismatch | publicUtilities.waterProviders: expected "Whitworth Water District #​2", got \["Whitworth Water District 2"\] |
| 47071.9003 | Assessment | ok | mismatch | assessment.propertyClass: expected "18", got null |
| 46301.9025 | Zoning | ok | error | timeout after 30s |

### Recovered

| Parcel | Layer | Was | Now | Detail |
|---|---|---|---|---|
| 35234.0602 | Wetlands | error | ok | HTTP 502: Wetland data unavailable: USFWS NWI returned 503; retry returned 503 |
| 46301.9025 | Wetlands | error | ok | HTTP 502: Wetland data unavailable: USFWS NWI timeout after 8s; retry returned 503 |

### Newly unavailable

| Parcel | Layer | Was | Now | Detail |
|---|---|---|---|---|
| 57344.0125 | Zoning rules | ok | unavailable | not requested: no zoning code returned \(the browser skips this call too\) |
| 43341.0110 | Zoning rules | ok | unavailable | not requested: no zoning code returned \(the browser skips this call too\) |
| 47071.9003 | Zoning | ok | unavailable | No mapped zoning result · overlays: none mapped |
| 47071.9003 | Zoning rules | ok | unavailable | not requested: no zoning code returned \(the browser skips this call too\) |
| 46301.9025 | Zoning rules | ok | unavailable | not requested: no zoning code returned \(the browser skips this call too\) |

