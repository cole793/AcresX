# Changes since the previous run: Spokane, WA

- Run: 2026-12-01T04:01:27.641Z

## Cells

Parcel x layer cells: newly broken 22, still broken 0, recovered 0, newly unavailable 32.

### Newly broken

| Parcel | Layer | Was | Now | Detail |
|---|---|---|---|---|
| 35204.2729 | Public water/sewer | ok | mismatch | publicUtilities.water: expected "served", got "likely"; publicUtilities.sewer: expected "served", got "likely" |
| 35204.2729 | Zoning | ok | mismatch | zoning.code: expected "R1", got null; zoning.jurisdiction: expected "City of Spokane", got "Jurisdiction unknown" |
| 35204.2729 | Assessment | ok | mismatch | assessment.propertyClass: expected "77", got null |
| 35234.0602 | Zoning | ok | mismatch | zoning.code: expected "R-3", got null; zoning.jurisdiction: expected "City of Spokane Valley", got "Jurisdiction unknown" |
| 35234.0602 | Assessment | ok | mismatch | assessment.propertyClass: expected "11", got null |
| 13013.2211 | Zoning | ok | mismatch | zoning.code: expected "R-1", got null; zoning.jurisdiction: expected "City of Cheney", got "Jurisdiction unknown" |
| 13013.2211 | Assessment | ok | mismatch | assessment.propertyClass: expected "11", got null |
| 57344.0125 | Zoning | ok | mismatch | zoning.code: expected "RCV", got null; zoning.jurisdiction: expected "Spokane County", got "Jurisdiction unknown" |
| 57344.0125 | Assessment | ok | mismatch | assessment.propertyClass: expected "91", got null |
| 43341.0110 | Public water/sewer | ok | mismatch | publicUtilities.water: expected "not\_found", got "unavailable"; publicUtilities.sewer: expected "not\_found", got "unavailable" |
| 43341.0110 | Zoning | ok | mismatch | zoning.code: expected "LTA", got null; zoning.jurisdiction: expected "Spokane County", got "Jurisdiction unknown" |
| 43341.0110 | Assessment | ok | mismatch | assessment.propertyClass: expected "11", got null |
| 47071.9003 | Public water/sewer | ok | mismatch | publicUtilities.waterProviders: expected "Whitworth Water District #​2", got \["Whitworth Water District 2"\]; publicUtilities.sewer: expected "not\_found", got "unavailable" |
| 47071.9003 | Assessment | ok | mismatch | assessment.propertyClass: expected "18", got null |
| 46301.9025 | Assessment | ok | mismatch | assessment.propertyClass: expected "85", got null |
| 57302.9016 | Zoning | ok | mismatch | zoning.code: expected "RCV", got null |
| 57302.9016 | Assessment | ok | mismatch | assessment.propertyClass: expected "18", got null |
| 37094.9101 | Assessment | ok | mismatch | assessment.propertyClass: expected "11", got null |
| 48121.9001 | Zoning | ok | mismatch | zoning.code: expected "FZ", got null; zoning.jurisdiction: expected "Spokane County", got "Jurisdiction unknown" |
| 48121.9001 | Assessment | ok | mismatch | assessment.propertyClass: expected "88", got null |
| 48136.9052 | Assessment | ok | mismatch | assessment.propertyClass: expected "88", got null |
| 32322.9002 | Assessment | ok | mismatch | assessment.propertyClass: expected "83", got null |

### Newly unavailable

| Parcel | Layer | Was | Now | Detail |
|---|---|---|---|---|
| 35204.2729 | Property tax | ok | unavailable | unavailable: The county tax site did not answer automated lookups. Open the tax bill on the county site. |
| 35234.0602 | Public water/sewer | ok | unavailable | water unavailable; sewer likely \(Spokane County Utilities\) 5 m |
| 35234.0602 | Property tax | ok | unavailable | unavailable: The county tax site did not answer automated lookups. Open the tax bill on the county site. |
| 13013.2211 | Property tax | ok | unavailable | unavailable: The county tax site did not answer automated lookups. Open the tax bill on the county site. |
| 57344.0125 | Public water/sewer | ok | unavailable | water likely \(Moab Irrigation Dist #​20\); sewer unavailable |
| 57344.0125 | Zoning rules | ok | unavailable | not requested: no zoning code returned \(the browser skips this call too\) |
| 57344.0125 | Property tax | ok | unavailable | unavailable: The county tax site did not answer automated lookups. Open the tax bill on the county site. |
| 43341.0110 | Zoning rules | ok | unavailable | not requested: no zoning code returned \(the browser skips this call too\) |
| 47071.9003 | Zoning | ok | unavailable | Zoning lookup unavailable – jurisdiction unknown · overlays: none mapped; overlay layers unavailable: shoreline, channel\_migration, channel\_migration, aquifer\_recharge, wetland, wetland\_buffer, wetla… |
| 47071.9003 | Zoning rules | ok | unavailable | not requested: no zoning code returned \(the browser skips this call too\) |
| 47071.9003 | Property tax | ok | unavailable | unavailable: The county tax site did not answer automated lookups. Open the tax bill on the county site. |
| 46301.9025 | Public water/sewer | ok | unavailable | water likely \(Pasadena Park Irr Dist 17\); sewer unavailable |
| 46301.9025 | Zoning | ok | unavailable | Zoning lookup unavailable – jurisdiction unknown · overlays: none mapped; overlay layers unavailable: shoreline, channel\_migration, channel\_migration, aquifer\_recharge, wetland, wetland\_buffer, wetla… |
| 46301.9025 | Zoning rules | ok | unavailable | not requested: no zoning code returned \(the browser skips this call too\) |
| 46301.9025 | Property tax | ok | unavailable | unavailable: The county tax site did not answer automated lookups. Open the tax bill on the county site. |
| 57302.9016 | Public water/sewer | ok | unavailable | water unavailable; sewer unavailable |
| 57302.9016 | Zoning rules | ok | unavailable | not requested: no zoning code returned \(the browser skips this call too\) |
| 37094.9101 | Public water/sewer | ok | unavailable | water likely \(Whitworth Water District 2\); sewer unavailable |
| 37094.9101 | Zoning | ok | unavailable | Zoning lookup unavailable – jurisdiction unknown · overlays: none mapped; overlay layers unavailable: shoreline, channel\_migration, channel\_migration, aquifer\_recharge, wetland, wetland\_buffer, wetla… |
| 37094.9101 | Zoning rules | ok | unavailable | not requested: no zoning code returned \(the browser skips this call too\) |
| 37094.9101 | Property tax | ok | unavailable | unavailable: The county tax site did not answer automated lookups. Open the tax bill on the county site. |
| 48121.9001 | Public water/sewer | ok | unavailable | water unavailable; sewer unavailable |
| 48121.9001 | Zoning rules | ok | unavailable | not requested: no zoning code returned \(the browser skips this call too\) |
| 48121.9001 | Property tax | ok | unavailable | unavailable: The county tax site did not answer automated lookups. Open the tax bill on the county site. |
| 48136.9052 | Public water/sewer | ok | unavailable | water unavailable; sewer unavailable |
| 48136.9052 | Zoning | ok | unavailable | Zoning lookup unavailable – jurisdiction unknown · overlays: none mapped; overlay layers unavailable: shoreline, channel\_migration, channel\_migration, aquifer\_recharge, wetland, wetland\_buffer, wetla… |
| 48136.9052 | Zoning rules | ok | unavailable | not requested: no zoning code returned \(the browser skips this call too\) |
| 48136.9052 | Property tax | ok | unavailable | unavailable: The county tax site did not answer automated lookups. Open the tax bill on the county site. |
| 32322.9002 | Public water/sewer | ok | unavailable | water unavailable; sewer unavailable |
| 32322.9002 | Zoning | ok | unavailable | Zoning lookup unavailable – jurisdiction unknown · overlays: none mapped; overlay layers unavailable: shoreline, channel\_migration, channel\_migration, aquifer\_recharge, wetland, wetland\_buffer, wetla… |
| 32322.9002 | Zoning rules | ok | unavailable | not requested: no zoning code returned \(the browser skips this call too\) |
| 32322.9002 | Property tax | ok | unavailable | unavailable: The county tax site did not answer automated lookups. Open the tax bill on the county site. |

