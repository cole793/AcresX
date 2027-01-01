// POST /api/cost-context: parcel facts the development-cost estimate needs that no other route
// returns (public/local-cost-model.js; the counties with local prices: Spokane, Kootenai,
// Yellowstone and Gallatin, each with a county road centerline layer).
//   Request: { state, county, lat, lon }  (the parcel interior point); the parcel index job also
//            sends the outline `geometry`, which adds roadAccess.frontage (src/services/road-access.js),
//            honoured only for the job's in-process calls (INDEX_JOB below).
//   Answer:  { roadAccess: <src/services/road-access.js answer>,
//              watershed: <src/states/washington/wria.js answer> (Washington only) }
// Each part degrades on its own; the route itself always answers 200 with both keys.

import { json } from '../shared/http.js';
import { lookupRoadAccess } from './road-access.js';
import { lookupWria } from '../states/washington/wria.js';

// The parcel index job's in-process env marker (pipeline/assemble.mjs makeApi). A Symbol key can
// never come from an HTTP request or a Cloudflare binding, so only the job can ask for the
// boundary (frontage) measure and its extra road-layer queries; anyone else's `geometry` is
// dropped and the answer is the point-only one the browser gets.
export const INDEX_JOB = Symbol('acresx.index-job');

export async function lookupCostContext(body = {}) {
  const wa = String(body.state || '').toUpperCase().trim() === 'WA';
  const [roadAccess, watershed] = await Promise.all([
    lookupRoadAccess(body),
    wa ? lookupWria(body) : Promise.resolve({ available: false, status: 'not_applicable' })
  ]);
  return { roadAccess, watershed };
}

export async function handleCostContext(request, env) {
  let body;
  try { body = await request.json(); } catch { return json({ error: 'JSON body required.' }, 400, 'no-store'); }
  if (!body || typeof body !== 'object') body = {};
  if (env?.[INDEX_JOB] !== true) { const { geometry, ...rest } = body; body = rest; }
  const answer = await lookupCostContext(body);
  const complete = answer.roadAccess.available && (answer.watershed.available || answer.watershed.status === 'not_applicable');
  return json(answer, 200, complete ? 'public, max-age=3600, s-maxage=86400' : 'no-store');
}
