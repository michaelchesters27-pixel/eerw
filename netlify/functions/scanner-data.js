const { json, supabaseRequest, verifyUserFromBearer, activeAccessForEmail, validPreview, verifyAdminToken } = require('./_shared');


function sanitizeZoneReason(reason) {
  let text = String(reason || '');
  text = text.replace(/Active-zone memory:[\s\S]*?before removing this best active (?:demand|supply)\.\s*/gi, ' ');
  text = text.replace(/Waiting for 2 closed M5 candles (?:below|above) [\d.,-]+ before removing this best active (?:demand|supply)\.\s*/gi, ' ');
  return text.replace(/\s+/g, ' ').trim();
}

function cleanZones(zones) {
  return Array.isArray(zones) ? zones.map(z => ({ ...z, reason: sanitizeZoneReason(z?.reason || '') })) : [];
}

function zoneIsUsable(z) {
  const status = String(z?.status || 'active').toLowerCase();
  const lockStatus = String(z?.lock_status || '').toLowerCase();
  return !status.includes('broken') && !status.includes('failed') && !status.includes('inactive') && !status.includes('expired')
    && !lockStatus.includes('broken') && !lockStatus.includes('failed');
}

function zoneDedupeKey(z) {
  const type = String(z?.type || '').toLowerCase();
  const fingerprint = String(z?.zone_fingerprint || '').trim();
  if (fingerprint) return `${type}:${fingerprint}`;
  const low = Math.round(Number(z?.low || 0) * 100) / 100;
  const high = Math.round(Number(z?.high || 0) * 100) / 100;
  return `${type}:${low}:${high}`;
}

function mergeActiveZoneBook(currentZones = [], recentZones = [], maxPerSide = 12) {
  const seen = new Set();
  const all = [];
  for (const z of [...cleanZones(currentZones), ...cleanZones(recentZones)]) {
    if (!z || !Number.isFinite(Number(z.low)) || !Number.isFinite(Number(z.high))) continue;
    const type = String(z.type || '').toLowerCase();
    if (type !== 'demand' && type !== 'supply') continue;
    if (!zoneIsUsable(z)) continue;
    const key = zoneDedupeKey(z);
    if (seen.has(key)) continue;
    seen.add(key);
    all.push({ ...z, status: z.status || 'active' });
  }
  const demand = all.filter(z => String(z.type).toLowerCase() === 'demand').sort((a, b) => Number(b.score || 0) - Number(a.score || 0)).slice(0, maxPerSide);
  const supply = all.filter(z => String(z.type).toLowerCase() === 'supply').sort((a, b) => Number(b.score || 0) - Number(a.score || 0)).slice(0, maxPerSide);
  return [...demand, ...supply];
}

async function readRecentActiveZonesFallback() {
  try {
    const rows = await supabaseRequest('xau_smart_money_zones?select=*&order=created_at.desc&limit=160');
    return cleanZones(rows);
  } catch (_) {
    return [];
  }
}

async function readOptionalLiveState() {
  const symbol = encodeURIComponent('XAU/USD');
  const candidates = [
    `xau_live_price_state?select=*&symbol=eq.${symbol}&order=updated_at.desc&limit=1`,
    `xau_websocket_live_state?select=*&symbol=eq.${symbol}&order=updated_at.desc&limit=1`,
    `xau_live_state?select=*&symbol=eq.${symbol}&order=updated_at.desc&limit=1`,
  ];
  for (const path of candidates) {
    try {
      const rows = await supabaseRequest(path);
      if (Array.isArray(rows) && rows[0]) return rows[0];
    } catch (_) {}
  }
  return null;
}

async function isAllowed(event) {
  const adminToken = event.headers['x-admin-token'] || '';
  if (adminToken && verifyAdminToken(adminToken)) {
    return { ok: true, type: 'admin', email: 'admin' };
  }
  const previewToken = event.headers['x-preview-token'] || '';
  if (previewToken) {
    const preview = await validPreview(previewToken);
    if (preview) return { ok: true, type: 'preview', email: preview.email };
  }
  const user = await verifyUserFromBearer(event.headers.authorization || '');
  if (user?.email) {
    const sub = await activeAccessForEmail(user.email);
    if (sub) return { ok: true, type: 'subscriber', email: user.email };
    return { ok: false, message: 'Your subscription is not active. Start the 7 Day Trial for £1 to unlock the scanner.' };
  }
  return { ok: false, message: 'Access required. Start the 7 Day Trial for £1 or login with an active account.' };
}

exports.handler = async function (event) {
  try {
    const access = await isAllowed(event);
    if (!access.ok) return json(401, { allowed: false, message: access.message });
    const futureCutoff = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    const cutoffFilter = `created_at=lte.${encodeURIComponent(futureCutoff)}`;
    const validScanFilter = `${cutoffFilter}&scan_key=not.is.null`;
    const latestRows = await supabaseRequest(`xau_smart_money_scans?select=*&${validScanFilter}&order=created_at.desc&limit=1`);
    const latest = Array.isArray(latestRows) ? latestRows[0] : null;
    let zones = [];
    let lockedZones = [];
    if (latest?.id) {
      const latestZones = cleanZones(await supabaseRequest(`xau_smart_money_zones?select=*&scan_id=eq.${encodeURIComponent(latest.id)}&order=type.asc,score.desc&limit=32`));
      const recentActiveZones = await readRecentActiveZonesFallback();
      // Keep the dynamic zone book visible while a new scan is writing.
      // This returns active zones from recent completed reads as well as the newest scan, without using locked plotting zones.
      zones = mergeActiveZoneBook(latestZones, recentActiveZones, 12);
      lockedZones = cleanZones(await supabaseRequest('xau_smart_money_trading_zones?select=*&order=type.asc').catch(() => []));
    }
    const history = await supabaseRequest(`xau_smart_money_scans?select=scan_key,created_at,verdict,mtf_bias,market_state,institutional_confidence,confidence,price&${validScanFilter}&order=created_at.desc&limit=240`);
    const timerHistory = await supabaseRequest(`xau_smart_money_scans?select=scan_key,created_at,m5_bos_level,m5_choch_level&${validScanFilter}&order=created_at.desc&limit=360`);
    const live = await readOptionalLiveState();
    return json(200, { allowed: true, access_type: access.type, latest, zones, lockedZones, history, timerHistory, live });
  } catch (err) {
    return json(500, { error: err.message || 'Scanner data failed.' });
  }
};
