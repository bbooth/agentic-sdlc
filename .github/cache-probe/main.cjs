const crypto = require('crypto');
const { ACTIONS_RESULTS_URL: url, ACTIONS_RUNTIME_TOKEN: token, ACTIONS_CACHE_MODE: mode, GITHUB_RUN_ID: run, GITHUB_JOB: job } = process.env;
const version = crypto.createHash('sha256').update('tru-128-probe').digest('hex');
const call = async (method, body) => {
  const r = await fetch(new URL(`twirp/github.actions.results.api.v1.CacheService/${method}`, url), {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(30000),
  });
  const j = await r.json().catch(() => ({}));
  // Never the signed URLs: only whether there was one.
  console.log(`${job} ${method}: HTTP ${r.status} ok=${j.ok} url=${Boolean(j.signed_upload_url || j.signed_download_url)} code=${j.code || ''} msg=${j.msg || ''}`);
  return j;
};
(async () => {
  console.log(`mode=${mode}`);
  const key = `tru-128-${run}`;
  const c = await call('CreateCacheEntry', { key: `${key}-${job}`, version });
  if (c.signed_upload_url) {
    const data = Buffer.from('probe');
    const up = await fetch(c.signed_upload_url, { method: 'PUT', headers: { 'x-ms-blob-type': 'BlockBlob' }, body: data });
    console.log(`upload HTTP ${up.status}`);
    await call('FinalizeCacheEntryUpload', { key: `${key}-${job}`, version, size_bytes: String(data.length) });
  }
  // The default job's entry: both jobs look for the same one.
  await call('GetCacheEntryDownloadURL', { key: `${key}-default`, restore_keys: [], version });
})();
