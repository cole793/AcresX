// Bulk ArcGIS REST reads for the parcel list (docs/explore-index.md section 2, "Pull plan"):
// count, page by OBJECTID, and attribute/outline lookups by id list. Named fields only (never
// owner or mailing fields), form POSTs (id lists make long queries), retries with backoff, and a
// polite pause between pages. Requests go through globalThis.fetch, so pipeline/runtime.mjs adds
// the job's User-Agent and counts them.
import { PAGE_RETRIES, PAGE_RETRY_BACKOFF_MS, PAGE_JSON_RETRIES, PAGE_JSON_RETRY_BACKOFF_MS, PAGE_FALLBACK_SIZES, PAGE_DELAY_MS } from './config.mjs';
import { CHALLENGE_TEXT } from './runtime.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const defaults = () => ({ retries: PAGE_RETRIES, backoffMs: PAGE_RETRY_BACKOFF_MS, jsonRetries: PAGE_JSON_RETRIES, jsonBackoffMs: PAGE_JSON_RETRY_BACKOFF_MS, wait: sleep, log: message => console.error(message) });
const retry = defaults();
// Tests only: shorter retries, a recorded wait, a quiet log. Keys not given keep their value.
export function setPageRetry(options = {}) {
  for (const key of Object.keys(retry)) if (options[key] !== undefined) retry[key] = options[key];
}
export function resetPageRetry() { Object.assign(retry, defaults()); }

// A short, safe description of an answer that could not be used: status, content type, size and
// the start of the body with whitespace collapsed and any query string cut (the requests are form
// POSTs, but an error page may echo a link). Bulk pages carry named non-personal fields only.
export function describeAnswer(response, text, { chars = 200 } = {}) {
  const type = String(response?.headers?.get?.('Content-Type') || 'no content type').replace(/\s+/g, ' ').slice(0, 80);
  const bytes = new TextEncoder().encode(String(text)).byteLength;
  const start = String(text).replace(/\s+/g, ' ').trim().replace(/\?[^\s"'<>]*/g, '?…');
  return `HTTP ${response?.status}, ${type}, ${bytes} bytes: ${JSON.stringify(start.slice(0, chars))}${start.length > chars ? '…' : ''}`;
}

// A Cloudflare challenge: the cf-mitigated header, or an HTML page with the challenge text.
function isChallenge(response, text) {
  if (String(response?.headers?.get?.('cf-mitigated') || '').toLowerCase() === 'challenge') return true;
  return /text\/html/i.test(response?.headers?.get?.('Content-Type') || '') && CHALLENGE_TEXT.test(text);
}

function failure(message, kind) { const error = new Error(message); error.kind = kind; return error; }

// fetchImpl: defaults to globalThis.fetch (the job's runtime); the data store's bulk pulls pass the
// live fetch so they are never answered from the store they are filling.
// Retries: a network error, timeout, non-403 HTTP error or ArcGIS {error} is asked again after
// backoffMs[i], at most `retries` more times. A body that is not JSON (cut off, an error page) has
// its own slower schedule (jsonBackoffMs, at most `jsonRetries` more times), and the error it ends
// with carries describeAnswer(). Never asked again: a request the host guard refused (budget,
// paused, stopped), an HTTP 403, a challenge page. Every try is a new request through fetchImpl /
// globalThis.fetch, so the job's host guard paces it and counts it against the host's budget.
export async function queryJson(layerUrl, params, { retries = retry.retries, backoffMs = retry.backoffMs, jsonRetries = retry.jsonRetries, jsonBackoffMs = retry.jsonBackoffMs, timeoutMs = 60000, label = 'query', fetchImpl, onBytes, log = retry.log } = {}) {
  const body = new URLSearchParams({ f: 'json', ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])) });
  let failures = 0, jsonFailures = 0;
  for (let tries = 1; ; tries++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let error;
    try {
      const response = await (fetchImpl || globalThis.fetch)(`${layerUrl}/query`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body, signal: controller.signal });
      const text = await response.text();
      onBytes?.(text.length);
      if (isChallenge(response, text)) throw failure(`${label}: challenge page, not asked again (${describeAnswer(response, text)})`, 'challenge');
      if (!response.ok) throw failure(`${label}: HTTP ${response.status}`, response.status === 403 ? 'forbidden' : 'retry');
      let data;
      try { data = JSON.parse(text); } catch (parseError) {
        // The parser's own words ("Unexpected end of JSON input"), without any quoted body text.
        const why = String(parseError?.message || '').replace(/\s+/g, ' ').replace(/,? ".*$/s, '').slice(0, 60);
        throw failure(`${label}: invalid JSON (${why ? `${why}; ` : ''}${describeAnswer(response, text)})`, 'json');
      }
      if (data?.error) throw failure(`${label}: ${data.error.message || 'query error'}${data.error.details?.length ? ` (${data.error.details.join('; ')})` : ''}`, 'retry');
      return data;
    } catch (caught) {
      error = caught?.name === 'AbortError' ? failure(`${label}: timed out after ${Math.round(timeoutMs / 1000)} s`, 'retry') : caught;
    } finally { clearTimeout(timer); }
    // A refused host (runtime host guard), a 403 or a challenge page is not asked again.
    if (error?.name === 'HostRefused' || error?.kind === 'forbidden' || error?.kind === 'challenge') throw error;
    let waitMs;
    if (error?.kind === 'json') {
      if (++jsonFailures > jsonRetries) throw failure(error.message.replace(': invalid JSON (', `: invalid JSON after ${tries} tries (`), 'json');
      waitMs = jsonBackoffMs[Math.min(jsonFailures - 1, jsonBackoffMs.length - 1)] || 0;
      log?.(`${error.message}; asking again in ${Math.round(waitMs / 1000)} s (retry ${jsonFailures} of ${jsonRetries})`);
    } else {
      if (++failures > retries) throw error;
      waitMs = backoffMs[Math.min(failures - 1, backoffMs.length - 1)] || 0;
    }
    await retry.wait(waitMs);
  }
}

export async function countRows(layerUrl, where = '1=1', options = {}) {
  const data = await queryJson(layerUrl, { where, returnCountOnly: 'true' }, options);
  return Number(data?.count) || 0;
}

// Every row of the layer (attributes only unless returnGeometry), in OBJECTID order.
// onPage({ rows, offset }) is called per page.
// Smaller pages: a page still invalid JSON after queryJson's retries is asked again from the same
// offset with the next smaller size (PAGE_FALLBACK_SIZES, e.g. 2000 -> 1000 -> 500), and the rest
// of the pull keeps that size (a server that cannot answer one page of 2000 is not asked for the
// next 107; this also bounds the extra requests). The offset never moves on a failed page, so
// the same rows are covered once each. Only the smallest size failing fails the pull.
export async function pageAll(layerUrl, { where = '1=1', outFields, pageSize = 2000, fallbackSizes = PAGE_FALLBACK_SIZES, returnGeometry = false, outSR, delayMs = PAGE_DELAY_MS, label = 'page', onPage, maxRows = Infinity, log = retry.log } = {}) {
  const sizes = [pageSize, ...fallbackSizes.filter(s => s > 0 && s < pageSize).sort((a, b) => b - a)];
  let level = 0, size = sizes[0];
  const rows = [];
  for (let offset = 0; offset < maxRows;) {
    let data;
    try {
      data = await queryJson(layerUrl, {
        where, outFields, orderByFields: 'OBJECTID', resultOffset: offset, resultRecordCount: size,
        returnGeometry: returnGeometry ? 'true' : 'false', ...(outSR ? { outSR } : {})
      }, { label: `${label} @${offset}${level ? ` (${size} a page)` : ''}` });
    } catch (error) {
      if (error?.kind !== 'json' || level + 1 >= sizes.length) throw error;
      const next = sizes[++level];
      log?.(`${label} @${offset}: still invalid JSON at ${size} rows a page; asking again with ${next} rows a page, from this offset on`);
      size = next;
      continue;
    }
    const features = Array.isArray(data?.features) ? data.features : [];
    rows.push(...features);
    onPage?.({ rows: features, offset });
    if (features.length < size && !data?.exceededTransferLimit) break;
    if (!features.length) break;
    offset += size;
    if (delayMs) await sleep(delayMs);
  }
  return rows;
}

// SQL string literal for an id from a county layer (ids are digits and dots for Spokane; any
// quote is doubled anyway).
export const sqlString = v => `'${String(v).replace(/'/g, "''")}'`;
