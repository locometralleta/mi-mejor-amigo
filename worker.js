// worker.js — Sirve index.html, atiende /api/routes y /api/sheets/sync en Cloudflare Workers
const SUPABASE_URL = 'https://ojxsppywgbirstpwdefz.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_z0EHtO86RiadwUKdZTb7ZQ_-SFSE8hD';
const HEIGIT_BASE = 'https://api.heigit.org';

const MAX_SHEETS_BODY_BYTES = 256 * 1024; // 256 KB máx. durante la recepción
const MAX_SHEETS_RECORDS_PER_BATCH = 500;
const EXISTING_LOOKUP_CHUNK_SIZE = 100;
const SHEET_COL_LETTERS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L'];

const toSec = (hhmm = '09:00') => {
  const [h, m] = String(hhmm).split(':').map(Number);
  return (Number(h) || 0) * 3600 + (Number(m) || 0) * 60;
};

const secToHHMM = (sec) => {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(s / 3600) % 24;
  const m = Math.floor((s % 3600) / 60);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
};

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

async function fetchJsonSafe(url, options = {}) {
  const res = await fetch(url, options);
  const raw = await res.text();
  let data = null;
  try {
    data = raw ? JSON.parse(raw) : {};
  } catch {
    throw new Error(`Respuesta no válida del servicio de mapas (HTTP ${res.status}).`);
  }
  return { res, data };
}

async function sha256Hex(input) {
  const bytes = new TextEncoder().encode(String(input));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const enc = new TextEncoder();
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b))
  ]);
  const viewA = new Uint8Array(hashA);
  const viewB = new Uint8Array(hashB);
  let diff = 0;
  for (let i = 0; i < viewA.length; i++) {
    diff |= viewA[i] ^ viewB[i];
  }
  return diff === 0;
}

async function readJsonBodyWithLimit(request, maxBytes) {
  const contentLengthHeader = request.headers.get('Content-Length');
  if (contentLengthHeader !== null) {
    const declaredLen = Number(contentLengthHeader);
    if (!Number.isFinite(declaredLen) || declaredLen < 0 || declaredLen > maxBytes) {
      return { ok: false, httpStatus: 413, message: 'El tamaño de la solicitud excede el límite permitido.' };
    }
  }

  if (!request.body) {
    return { ok: false, httpStatus: 400, message: 'El cuerpo de la solicitud está vacío.' };
  }

  const reader = request.body.getReader();
  const chunks = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;

      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        try { await reader.cancel('Payload excede el límite de 256 KB.'); } catch {}
        return { ok: false, httpStatus: 413, message: 'El tamaño del cuerpo excede el límite de 256 KB.' };
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }

  if (totalBytes === 0) {
    return { ok: false, httpStatus: 400, message: 'El cuerpo de la solicitud está vacío.' };
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  let rawText;
  try {
    rawText = new TextDecoder('utf-8', { fatal: true }).decode(merged);
  } catch {
    return { ok: false, httpStatus: 400, message: 'Codificación UTF-8 inválida en el cuerpo.' };
  }

  if (!rawText.trim()) {
    return { ok: false, httpStatus: 400, message: 'El cuerpo de la solicitud está vacío.' };
  }

  try {
    const body = JSON.parse(rawText);
    return { ok: true, body };
  } catch {
    return { ok: false, httpStatus: 400, message: 'El cuerpo recibido no es JSON válido.' };
  }
}

function normalizeSheetColumns(rawCols) {
  if (!rawCols || typeof rawCols !== 'object') return null;
  const normalized = {};
  if (Array.isArray(rawCols)) {
    SHEET_COL_LETTERS.forEach((col, idx) => {
      const val = rawCols[idx];
      normalized[col] = val === null || val === undefined ? '' : String(val).trim();
    });
    return normalized;
  }
  const upperMap = {};
  for (const [k, v] of Object.entries(rawCols)) {
    upperMap[String(k).trim().toUpperCase()] = v;
  }
  for (const col of SHEET_COL_LETTERS) {
    const val = upperMap[col];
    normalized[col] = val === null || val === undefined ? '' : String(val).trim();
  }
  return normalized;
}

function normalizeCellForHash(val) {
  return String(val ?? '').trim().replace(/\s+/g, ' ');
}

function normalizeColumnsForHash(columns) {
  const out = {};
  for (const col of SHEET_COL_LETTERS) {
    out[col] = normalizeCellForHash(columns?.[col]);
  }
  return out;
}

function normalizeTextLower(val) {
  return String(val ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function extractOwnerCore(colB) {
  const raw = normalizeTextLower(colB);
  if (!raw) return '';
  return raw
    .replace(/\b(ir\s+a\s+buscar\w*|buscar\w*|lo\s+trae\w*|la\s+trae\w*|los\s+trae\w*|las\s+trae\w*|trae\w*|luego|entre|de\s+(mañana|tarde|noche)|a\s+partir|apartir)\b.*$/i, '')
    .replace(/\b\d{1,2}(:\d{2}|y\d{2})?\s*(hs|am|pm)?\b.*$/i, '')
    .replace(/[,;:\-]+$/, '')
    .trim();
}

function computeIdentitySignals(columns) {
  const fecha = normalizeTextLower(columns?.A);
  const ownerCore = extractOwnerCore(columns?.B);
  const petName = normalizeTextLower(columns?.C);
  const dateRange = normalizeTextLower(columns?.D);

  const hasStrongAnchor = Boolean(petName && (dateRange || fecha || ownerCore));
  const coreSignature = hasStrongAnchor
    ? `${fecha}|${ownerCore}|${petName}|${dateRange}`
    : '';

  return { fecha, ownerCore, petName, dateRange, coreSignature };
}

async function validateAndNormalizeSheetRecord(
  item,
  defaultSpreadsheetId,
  defaultSheetId,
  defaultSheetName,
  idx
) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    return { valid: false, index: idx, rowNumber: null, reason: 'El registro debe ser un objeto JSON.' };
  }

  const spreadsheetId = String(item.spreadsheetId ?? item.spreadsheet_id ?? defaultSpreadsheetId ?? '').trim();
  const rawSheetId = item.sheetId ?? item.sheet_id ?? defaultSheetId;
  const sheetId = rawSheetId === undefined || rawSheetId === null ? '' : String(rawSheetId).trim();
  const sheetName = String(item.sheetName ?? item.sheet_name ?? item.tabName ?? defaultSheetName ?? '').trim();
  const rowNumRaw = item.rowNumber ?? item.row_number ?? item.row;
  const rowNumber = Number(rowNumRaw);

  if (!spreadsheetId) {
    return { valid: false, index: idx, rowNumber: Number.isInteger(rowNumber) ? rowNumber : null, reason: 'Falta spreadsheetId.' };
  }
  if (!sheetId) {
    return { valid: false, index: idx, rowNumber: Number.isInteger(rowNumber) ? rowNumber : null, reason: 'Falta sheetId (identificador de la pestaña).' };
  }
  if (!sheetName) {
    return { valid: false, index: idx, rowNumber: Number.isInteger(rowNumber) ? rowNumber : null, reason: 'Falta sheetName (nombre de la pestaña).' };
  }
  if (!Number.isInteger(rowNumber) || rowNumber < 1) {
    return { valid: false, index: idx, rowNumber: null, reason: 'Falta rowNumber o no es un entero positivo.' };
  }

  const rawColsSource = item.columns ?? item.cols ?? item.data ?? item.sourceData ?? item.source_data;
  const columns = normalizeSheetColumns(rawColsSource);
  if (!columns) {
    return { valid: false, index: idx, rowNumber, reason: 'Faltan las columnas A–L (columns).' };
  }

  const hasBookingColumns = SHEET_COL_LETTERS.slice(1).some((col) => columns[col] !== '');
  if (!hasBookingColumns) {
    return {
      valid: false,
      index: idx,
      rowNumber,
      reason: 'Fila sin datos en columnas B–L (solo fecha o fila vacía).'
    };
  }

  const hashColumns = normalizeColumnsForHash(columns);
  const sourceHash = await sha256Hex(JSON.stringify(hashColumns));
  const signals = computeIdentitySignals(hashColumns);

  return {
    valid: true,
    index: idx,
    spreadsheetId,
    sheetId,
    sheetName,
    rowNumber,
    columns,
    sourceHash,
    signals
  };
}

async function fetchExistingTabRecords(srvKey, tabPairs) {
  const existingByTab = new Map();
  if (!srvKey || !tabPairs.length) return existingByTab;

  const sbHeaders = { apikey: srvKey, Authorization: `Bearer ${srvKey}` };
  for (const { spreadsheetId, sheetId } of tabPairs) {
    const tabKey = `${spreadsheetId}::${sheetId}`;
    const url = `${SUPABASE_URL}/rest/v1/sheet_sync_records?select=source_key,spreadsheet_id,sheet_id,sheet_name,row_number,source_hash,sync_status,booking_id,error_message,source_data,updated_at,last_synced_at&spreadsheet_id=eq.${encodeURIComponent(spreadsheetId)}&sheet_id=eq.${encodeURIComponent(sheetId)}&order=row_number.asc`;
    const res = await fetch(url, { headers: sbHeaders });
    const raw = await res.text();
    let rows;
    try {
      rows = raw ? JSON.parse(raw) : [];
    } catch {
      throw new Error(`Respuesta inesperada consultando sheet_sync_records (HTTP ${res.status}).`);
    }
    if (!res.ok) {
      throw new Error(rows?.message || `Error consultando sheet_sync_records (HTTP ${res.status}).`);
    }

    const enriched = (Array.isArray(rows) ? rows : []).map((r) => {
      const normalizedStoredCols = normalizeSheetColumns(r.source_data) || {};
      return {
        ...r,
        signals: computeIdentitySignals(normalizeColumnsForHash(normalizedStoredCols))
      };
    });
    existingByTab.set(tabKey, enriched);
  }
  return existingByTab;
}

async function generateUniqueSourceKey(spreadsheetId, sheetId, rowNumber, sourceHash, usedKeysSet) {
  let attempt = 0;
  while (true) {
    const seed = attempt === 0
      ? `${spreadsheetId}::${sheetId}::${rowNumber}::${sourceHash}`
      : `${spreadsheetId}::${sheetId}::${rowNumber}::${sourceHash}::${attempt}`;
    const digest = await sha256Hex(seed);
    const candidate = `sh_${digest.slice(0, 32)}`;
    if (!usedKeysSet.has(candidate)) {
      usedKeysSet.add(candidate);
      return candidate;
    }
    attempt++;
  }
}

async function parseSupabaseError(res) {
  const raw = await res.text();
  try {
    const parsed = raw ? JSON.parse(raw) : {};
    return { parsed, message: parsed?.message || `Error en Supabase (HTTP ${res.status}).` };
  } catch {
    return { parsed: null, message: `Respuesta inesperada de Supabase (HTTP ${res.status}).` };
  }
}

async function handleSheetsSync(request, env) {
  try {
    const expectedSecret = env.SHEETS_SYNC_SECRET;
    if (!expectedSecret) {
      return json({ ok: false, message: 'SHEETS_SYNC_SECRET no está configurado en Cloudflare.' }, 500);
    }

    const providedSecret = (request.headers.get('X-Sheets-Secret') || '').trim();
    const isAuthorized = await timingSafeEqualStr(providedSecret, expectedSecret);
    if (!isAuthorized) {
      return json({ ok: false, message: 'No autorizado.' }, 401);
    }

    const contentType = (request.headers.get('Content-Type') || '').toLowerCase();
    if (!contentType.includes('application/json')) {
      return json({ ok: false, message: 'Content-Type debe ser application/json.' }, 415);
    }

    const readResult = await readJsonBodyWithLimit(request, MAX_SHEETS_BODY_BYTES);
    if (!readResult.ok) {
      return json({ ok: false, message: readResult.message }, readResult.httpStatus);
    }

    const body = readResult.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return json({ ok: false, message: 'El JSON raíz debe ser un objeto.' }, 400);
    }

    if (typeof body.dryRun !== 'boolean') {
      return json({
        ok: false,
        message: 'El campo dryRun es obligatorio y debe ser un booleano real (true o false).'
      }, 400);
    }
    const dryRun = body.dryRun;

    const defaultSpreadsheetId = body.spreadsheetId ?? body.spreadsheet_id ?? '';
    const defaultSheetId = body.sheetId ?? body.sheet_id ?? null;
    const defaultSheetName = body.sheetName ?? body.sheet_name ?? body.tabName ?? '';

    let rawItems;
    if (Array.isArray(body.records)) rawItems = body.records;
    else if (Array.isArray(body.rows)) rawItems = body.rows;
    else rawItems = [body];

    if (rawItems.length === 0) {
      return json({ ok: false, message: 'No se recibieron registros para procesar.' }, 400);
    }
    if (rawItems.length > MAX_SHEETS_RECORDS_PER_BATCH) {
      return json({
        ok: false,
        message: `Máximo ${MAX_SHEETS_RECORDS_PER_BATCH} registros por solicitud.`
      }, 400);
    }

    const checks = await Promise.all(
      rawItems.map((item, idx) =>
        validateAndNormalizeSheetRecord(
          item,
          defaultSpreadsheetId,
          defaultSheetId,
          defaultSheetName,
          idx
        )
      )
    );

    const invalidRecords = checks
      .filter((c) => !c.valid)
      .map((c) => ({ index: c.index, rowNumber: c.rowNumber ?? null, reason: c.reason }));

    const validIncoming = [];
    const seenTabRow = new Set();
    for (const c of checks) {
      if (!c.valid) continue;
      const tabRowKey = `${c.spreadsheetId}::${c.sheetId}::${c.rowNumber}`;
      if (seenTabRow.has(tabRowKey)) {
        invalidRecords.push({
          index: c.index,
          rowNumber: c.rowNumber,
          reason: 'Número de fila duplicado dentro del mismo lote.'
        });
        continue;
      }
      seenTabRow.add(tabRowKey);
      validIncoming.push(c);
    }

    if (validIncoming.length === 0) {
      return json({
        ok: false,
        message: invalidRecords[0]?.reason || 'Ningún registro pasó la validación.',
        dryRun,
        persisted: false,
        summary: {
          received: rawItems.length,
          valid: 0,
          invalid: invalidRecords.length,
          created: 0,
          updatedToReview: 0,
          movedUnchanged: 0,
          unchanged: 0,
          ambiguousReview: 0,
          pendingReview: 0
        },
        records: [],
        invalidRecords
      }, 400);
    }

    const srvKey = env.SUPABASE_SERVICE_ROLE_KEY;
    if (!dryRun && !srvKey) {
      return json({
        ok: false,
        message: 'Falta configurar SUPABASE_SERVICE_ROLE_KEY en Cloudflare.'
      }, 500);
    }

    const tabPairsMap = new Map();
    for (const inc of validIncoming) {
      const k = `${inc.spreadsheetId}::${inc.sheetId}`;
      if (!tabPairsMap.has(k)) {
        tabPairsMap.set(k, { spreadsheetId: inc.spreadsheetId, sheetId: inc.sheetId });
      }
    }

    const existingByTab = srvKey
      ? await fetchExistingTabRecords(srvKey, [...tabPairsMap.values()])
      : new Map();

    const nowIso = new Date().toISOString();
    const toInsertNew = [];
    const toUpdateReview = [];
    const unchangedStationaryKeys = [];
    const unchangedMoved = [];
    const plannedResults = [];

    for (const [tabKey] of tabPairsMap) {
      const tabIncoming = validIncoming.filter((inc) => `${inc.spreadsheetId}::${inc.sheetId}` === tabKey);
      const tabExisting = existingByTab.get(tabKey) || [];

      const usedSourceKeys = new Set(tabExisting.map((r) => r.source_key));
      const claimedExistingKeys = new Set();
      const matchedByIncomingIdx = new Map();

      const incomingHashCounts = new Map();
      const incomingCoreCounts = new Map();
      for (const inc of tabIncoming) {
        incomingHashCounts.set(inc.sourceHash, (incomingHashCounts.get(inc.sourceHash) || 0) + 1);
        if (inc.signals.coreSignature) {
          incomingCoreCounts.set(inc.signals.coreSignature, (incomingCoreCounts.get(inc.signals.coreSignature) || 0) + 1);
        }
      }

      // PASO 1: Coincidencia exacta por source_hash (conserva sync_status, booking_id y error_message)
      for (const inc of tabIncoming) {
        const hashMatches = tabExisting.filter(
          (ex) => !claimedExistingKeys.has(ex.source_key) && ex.source_hash === inc.sourceHash
        );
        const batchHashCount = incomingHashCounts.get(inc.sourceHash) || 0;

        if (hashMatches.length === 1 && batchHashCount === 1) {
          const ex = hashMatches[0];
          claimedExistingKeys.add(ex.source_key);
          const moved =
            Number(ex.row_number) !== inc.rowNumber ||
            String(ex.sheet_name || '') !== inc.sheetName;
          matchedByIncomingIdx.set(inc.index, {
            existing: ex,
            action: moved ? 'moved_unchanged' : 'unchanged'
          });
        } else if (hashMatches.length > 1) {
          const sameRowMatches = hashMatches.filter((ex) => Number(ex.row_number) === inc.rowNumber);
          if (sameRowMatches.length === 1 && batchHashCount <= hashMatches.length) {
            const ex = sameRowMatches[0];
            claimedExistingKeys.add(ex.source_key);
            const moved = String(ex.sheet_name || '') !== inc.sheetName;
            matchedByIncomingIdx.set(inc.index, {
              existing: ex,
              action: moved ? 'moved_unchanged' : 'unchanged'
            });
          } else {
            matchedByIncomingIdx.set(inc.index, {
              existing: null,
              action: 'ambiguous_review',
              reviewReason: 'Múltiples registros con la misma huella de contenido; requiere revisión manual.'
            });
          }
        } else if (hashMatches.length === 1 && batchHashCount > 1) {
          matchedByIncomingIdx.set(inc.index, {
            existing: null,
            action: 'ambiguous_review',
            reviewReason: 'Múltiples filas entrantes idénticas compiten por el mismo registro; requiere revisión manual.'
          });
        }
      }

      // PASO 2: Contenido modificado -> buscar correspondencia inequívoca sin confiar solo en rowNumber
      for (const inc of tabIncoming) {
        if (matchedByIncomingIdx.has(inc.index)) continue;

        if (inc.signals.coreSignature) {
          const coreMatches = tabExisting.filter(
            (ex) => !claimedExistingKeys.has(ex.source_key) && ex.signals.coreSignature === inc.signals.coreSignature
          );
          const batchCoreCount = incomingCoreCounts.get(inc.signals.coreSignature) || 0;

          if (coreMatches.length === 1 && batchCoreCount === 1) {
            const ex = coreMatches[0];
            claimedExistingKeys.add(ex.source_key);
            matchedByIncomingIdx.set(inc.index, {
              existing: ex,
              action: 'updated_to_review'
            });
            continue;
          }
          if (coreMatches.length > 1 || (coreMatches.length >= 1 && batchCoreCount > 1)) {
            matchedByIncomingIdx.set(inc.index, {
              existing: null,
              action: 'ambiguous_review',
              reviewReason: 'Múltiples coincidencias posibles por datos de reserva; requiere revisión manual.'
            });
            continue;
          }
        }

        const atSameRow = tabExisting.filter(
          (ex) => !claimedExistingKeys.has(ex.source_key) && Number(ex.row_number) === inc.rowNumber
        );
        if (atSameRow.length === 1) {
          const ex = atSameRow[0];
          const sameOwnerAndPet =
            Boolean(inc.signals.ownerCore && inc.signals.petName) &&
            ex.signals.ownerCore === inc.signals.ownerCore &&
            ex.signals.petName === inc.signals.petName;

          if (sameOwnerAndPet) {
            claimedExistingKeys.add(ex.source_key);
            matchedByIncomingIdx.set(inc.index, {
              existing: ex,
              action: 'updated_to_review'
            });
            continue;
          }

          if (ex.booking_id) {
            matchedByIncomingIdx.set(inc.index, {
              existing: null,
              action: 'ambiguous_review',
              reviewReason: 'La fila correspondía a otra reserva vinculada; requiere revisión manual sin reasignar booking_id.'
            });
            continue;
          }
        } else if (atSameRow.length > 1) {
          matchedByIncomingIdx.set(inc.index, {
            existing: null,
            action: 'ambiguous_review',
            reviewReason: 'Múltiples registros previos en la misma fila; requiere revisión manual.'
          });
          continue;
        }

        // PASO 3: Registro nuevo
        matchedByIncomingIdx.set(inc.index, {
          existing: null,
          action: 'created'
        });
      }

      for (const inc of tabIncoming) {
        const match = matchedByIncomingIdx.get(inc.index);

        if (match.action === 'unchanged' || match.action === 'moved_unchanged') {
          const ex = match.existing;
          if (match.action === 'moved_unchanged') {
            unchangedMoved.push({
              source_key: ex.source_key,
              row_number: inc.rowNumber,
              sheet_name: inc.sheetName,
              updated_at: nowIso,
              last_synced_at: nowIso
            });
          } else {
            unchangedStationaryKeys.push(ex.source_key);
          }

          plannedResults.push({
            sourceKey: ex.source_key,
            sourceHash: ex.source_hash,
            spreadsheetId: inc.spreadsheetId,
            sheetId: inc.sheetId,
            sheetName: inc.sheetName,
            rowNumber: inc.rowNumber,
            syncStatus: ex.sync_status,
            syncAction: match.action,
            hasBookingLink: Boolean(ex.booking_id),
            updatedAt: match.action === 'moved_unchanged' ? nowIso : (ex.updated_at || nowIso),
            lastSyncedAt: nowIso
          });
        } else if (match.action === 'updated_to_review') {
          const ex = match.existing;
          toUpdateReview.push({
            source_key: ex.source_key,
            spreadsheet_id: inc.spreadsheetId,
            sheet_id: inc.sheetId,
            sheet_name: inc.sheetName,
            row_number: inc.rowNumber,
            source_hash: inc.sourceHash,
            sync_status: 'review',
            error_message: null,
            source_data: inc.columns,
            updated_at: nowIso,
            last_synced_at: nowIso
          });

          plannedResults.push({
            sourceKey: ex.source_key,
            sourceHash: inc.sourceHash,
            spreadsheetId: inc.spreadsheetId,
            sheetId: inc.sheetId,
            sheetName: inc.sheetName,
            rowNumber: inc.rowNumber,
            syncStatus: 'review',
            syncAction: 'updated_to_review',
            hasBookingLink: Boolean(ex.booking_id),
            updatedAt: nowIso,
            lastSyncedAt: nowIso
          });
        } else {
          const newSourceKey = await generateUniqueSourceKey(
            inc.spreadsheetId,
            inc.sheetId,
            inc.rowNumber,
            inc.sourceHash,
            usedSourceKeys
          );

          toInsertNew.push({
            spreadsheet_id: inc.spreadsheetId,
            sheet_id: inc.sheetId,
            sheet_name: inc.sheetName,
            row_number: inc.rowNumber,
            source_key: newSourceKey,
            source_hash: inc.sourceHash,
            sync_status: 'review',
            error_message: match.reviewReason || null,
            source_data: inc.columns,
            updated_at: nowIso,
            last_synced_at: nowIso
          });

          plannedResults.push({
            sourceKey: newSourceKey,
            sourceHash: inc.sourceHash,
            spreadsheetId: inc.spreadsheetId,
            sheetId: inc.sheetId,
            sheetName: inc.sheetName,
            rowNumber: inc.rowNumber,
            syncStatus: 'review',
            syncAction: match.action,
            hasBookingLink: false,
            updatedAt: nowIso,
            lastSyncedAt: nowIso
          });
        }
      }
    }

    if (!dryRun) {
      const sbHeaders = {
        apikey: srvKey,
        Authorization: `Bearer ${srvKey}`,
        'Content-Type': 'application/json'
      };

      if (toInsertNew.length > 0) {
        const insertRes = await fetch(`${SUPABASE_URL}/rest/v1/sheet_sync_records?on_conflict=source_key`, {
          method: 'POST',
          headers: { ...sbHeaders, Prefer: 'resolution=merge-duplicates,return=minimal' },
          body: JSON.stringify(toInsertNew)
        });
        if (!insertRes.ok) {
          const err = await parseSupabaseError(insertRes);
          return json({ ok: false, message: err.message }, 502);
        }
      }

      for (const modItem of toUpdateReview) {
        const patchModRes = await fetch(
          `${SUPABASE_URL}/rest/v1/sheet_sync_records?source_key=eq.${encodeURIComponent(modItem.source_key)}`,
          {
            method: 'PATCH',
            headers: sbHeaders,
            body: JSON.stringify({
              spreadsheet_id: modItem.spreadsheet_id,
              sheet_id: modItem.sheet_id,
              sheet_name: modItem.sheet_name,
              row_number: modItem.row_number,
              source_hash: modItem.source_hash,
              sync_status: 'review',
              error_message: null,
              source_data: modItem.source_data,
              updated_at: modItem.updated_at,
              last_synced_at: modItem.last_synced_at
            })
          }
        );
        if (!patchModRes.ok) {
          const err = await parseSupabaseError(patchModRes);
          return json({ ok: false, message: err.message }, 502);
        }
      }

      for (let i = 0; i < unchangedStationaryKeys.length; i += EXISTING_LOOKUP_CHUNK_SIZE) {
        const chunk = unchangedStationaryKeys.slice(i, i + EXISTING_LOOKUP_CHUNK_SIZE);
        const inFilter = encodeURIComponent(`(${chunk.join(',')})`);
        const patchRes = await fetch(
          `${SUPABASE_URL}/rest/v1/sheet_sync_records?source_key=in.${inFilter}`,
          {
            method: 'PATCH',
            headers: sbHeaders,
            body: JSON.stringify({ last_synced_at: nowIso })
          }
        );
        if (!patchRes.ok) {
          const err = await parseSupabaseError(patchRes);
          return json({ ok: false, message: err.message }, 502);
        }
      }

      for (const movedItem of unchangedMoved) {
        const patchMovedRes = await fetch(
          `${SUPABASE_URL}/rest/v1/sheet_sync_records?source_key=eq.${encodeURIComponent(movedItem.source_key)}`,
          {
            method: 'PATCH',
            headers: sbHeaders,
            body: JSON.stringify({
              row_number: movedItem.row_number,
              sheet_name: movedItem.sheet_name,
              updated_at: movedItem.updated_at,
              last_synced_at: movedItem.last_synced_at
            })
          }
        );
        if (!patchMovedRes.ok) {
          const err = await parseSupabaseError(patchMovedRes);
          return json({ ok: false, message: err.message }, 502);
        }
      }
    }

    const createdCount = plannedResults.filter((r) => r.syncAction === 'created').length;
    const updatedToReviewCount = plannedResults.filter((r) => r.syncAction === 'updated_to_review').length;
    const movedUnchangedCount = plannedResults.filter((r) => r.syncAction === 'moved_unchanged').length;
    const unchangedCount = plannedResults.filter((r) => r.syncAction === 'unchanged').length;
    const ambiguousReviewCount = plannedResults.filter((r) => r.syncAction === 'ambiguous_review').length;
    const pendingReviewCount = plannedResults.filter((r) => r.syncStatus === 'review').length;

    return json({
      ok: true,
      dryRun,
      persisted: !dryRun,
      summary: {
        received: rawItems.length,
        valid: validIncoming.length,
        invalid: invalidRecords.length,
        created: createdCount,
        updatedToReview: updatedToReviewCount,
        movedUnchanged: movedUnchangedCount,
        unchanged: unchangedCount,
        ambiguousReview: ambiguousReviewCount,
        pendingReview: pendingReviewCount
      },
      records: plannedResults,
      invalidRecords
    });
  } catch (err) {
    return json({ ok: false, message: err.message || 'Error interno procesando sincronización.' }, 500);
  }
}

async function handleRoutesApi(request, env) {
  try {
    const authHeader = request.headers.get('authorization') || '';
    const token = authHeader.replace(/^Bearer\s+/i, '').trim();
    if (!token) return json({ ok: false, message: 'Sesión no autorizada.' }, 401);

    const userRes = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` }
    });
    if (!userRes.ok) return json({ ok: false, message: 'Token de sesión inválido.' }, 401);

    const apiKey = env.HEIGIT_API_KEY;
    if (!apiKey) {
      return json({
        ok: false,
        missingConfig: true,
        message: 'Falta configurar HEIGIT_API_KEY en Cloudflare (Settings → Variables and Secrets).'
      });
    }

    const body = await request.json();

    if (body.action === 'geocode') {
      const q = String(body.query || '').trim();
      if (!q) return json({ ok: false, message: 'Dirección vacía.' }, 400);

      let url = `${HEIGIT_BASE}/pelias/v1/search?text=${encodeURIComponent(q)}&size=5`;
      if (body.focusLat != null && body.focusLng != null && body.focusLat !== '' && body.focusLng !== '') {
        url += `&focus.point.lat=${Number(body.focusLat)}&focus.point.lon=${Number(body.focusLng)}`;
      }

      const { res: gRes, data: gJson } = await fetchJsonSafe(url, {
        headers: { Authorization: apiKey }
      });
      if (!gRes.ok) {
        return json({ ok: false, message: gJson.error?.message || gJson.error || `Error geocodificando (HTTP ${gRes.status}).` });
      }

      const candidates = (gJson.features || []).map(f => ({
        lng: f.geometry.coordinates[0],
        lat: f.geometry.coordinates[1],
        label: f.properties?.label || f.properties?.name || q
      }));
      return json({ ok: true, candidates });
    }

    if (body.action === 'optimize') {
      const { vehicle, stops } = body;
      if (!vehicle?.startLng || !vehicle?.startLat || !vehicle?.endLng || !vehicle?.endLat) {
        return json({ ok: false, message: 'Faltan las coordenadas de salida/llegada del vehículo o guardería.' });
      }
      if (!Array.isArray(stops) || stops.length === 0) {
        return json({ ok: false, message: 'No hay paradas pendientes para optimizar.' });
      }

      const vroomPayload = {
        vehicles: [{
          id: 1,
          profile: 'driving-car',
          start: [Number(vehicle.startLng), Number(vehicle.startLat)],
          end: [Number(vehicle.endLng), Number(vehicle.endLat)],
          capacity: [Math.max(1, Number(vehicle.capacity) || 4)],
          time_window: [toSec(vehicle.availStart || '07:30'), toSec(vehicle.availEnd || '20:00')]
        }],
        jobs: stops.map((st, idx) => {
          const dogs = Math.max(1, Number(st.dogsCount) || 1);
          const minSec = toSec(st.windowMin || '07:30');
          const maxSec = Math.max(minSec + 300, toSec(st.windowMax || '20:00'));
          return {
            id: idx + 1,
            location: [Number(st.lng), Number(st.lat)],
            service: Math.max(60, (Number(st.serviceMin) || 10) * 60),
            pickup: st.type === 'pickup' ? [dogs] : [0],
            delivery: st.type === 'dropoff' ? [dogs] : [0],
            time_windows: [[minSec, maxSec]]
          };
        })
      };

      const { res: optRes, data: optJson } = await fetchJsonSafe(`${HEIGIT_BASE}/vroom/v0`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: apiKey },
        body: JSON.stringify(vroomPayload)
      });
      if (!optRes.ok || optJson.code !== 0) {
        return json({ ok: false, message: optJson.error || 'Error en el motor de optimización.' });
      }

      const route = optJson.routes?.[0];
      const orderedStops = [];
      const coords = [];

      if (route && Array.isArray(route.steps)) {
        route.steps.forEach(step => {
          if (step.type === 'start' || step.type === 'end') coords.push(step.location);
          else if (step.type === 'job') {
            const orig = stops[step.job - 1];
            coords.push(step.location);
            orderedStops.push({ ...orig, eta: secToHHMM(step.arrival), loadAfter: step.load?.[0] ?? 0 });
          }
        });
      }

      const unassigned = (optJson.unassigned || []).map(u => {
        const orig = stops[u.id - 1];
        return { id: orig?.id, dogNames: orig?.dogNames, clientName: orig?.clientName, window: `${orig?.windowMin}-${orig?.windowMax}` };
      });

      let geometry = null, totalMeters = route?.distance || 0, totalSeconds = route?.duration || 0;
      if (coords.length >= 2) {
        const { res: dirRes, data: dirJson } = await fetchJsonSafe(`${HEIGIT_BASE}/openrouteservice/v2/directions/driving-car/geojson`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: apiKey },
          body: JSON.stringify({ coordinates: coords })
        });
        if (dirRes.ok) {
          const feat = dirJson.features?.[0];
          if (feat) {
            geometry = feat.geometry;
            totalMeters = feat.properties?.summary?.distance ?? totalMeters;
            totalSeconds = feat.properties?.summary?.duration ?? totalSeconds;
          }
        }
      }

      const startStep = route?.steps?.find(s => s.type === 'start');
      const endStep = route?.steps?.find(s => s.type === 'end');

      return json({
        ok: true, orderedStops, unassigned, geometry,
        departureTime: startStep ? secToHHMM(startStep.arrival) : (vehicle.availStart || '07:30'),
        returnTime: endStep ? secToHHMM(endStep.arrival) : '',
        estimatedKm: Math.round((totalMeters / 1000) * 10) / 10,
        estimatedMin: Math.round(totalSeconds / 60)
      });
    }

    if (body.action === 'directions') {
      const { vehicle, stops, departureTime } = body;
      const coords = [
        [Number(vehicle.startLng), Number(vehicle.startLat)],
        ...stops.map(s => [Number(s.lng), Number(s.lat)]),
        [Number(vehicle.endLng), Number(vehicle.endLat)]
      ];
      const { res: dirRes, data: dirJson } = await fetchJsonSafe(`${HEIGIT_BASE}/openrouteservice/v2/directions/driving-car/geojson`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: apiKey },
        body: JSON.stringify({ coordinates: coords })
      });
      if (!dirRes.ok) return json({ ok: false, message: dirJson.error?.message || 'Error calculando ruta.' });

      const feat = dirJson.features?.[0];
      const segments = feat?.properties?.segments || [];
      let cursorSec = toSec(departureTime || vehicle.availStart || '07:30');
      const conflicts = [];

      const updatedStops = stops.map((st, idx) => {
        cursorSec += (segments[idx]?.duration || 0);
        const eta = secToHHMM(cursorSec);
        if (st.windowMax && cursorSec > toSec(st.windowMax)) {
          conflicts.push({ id: st.id, dogNames: st.dogNames, clientName: st.clientName, eta, window: `${st.windowMin}-${st.windowMax}` });
        }
        cursorSec += (Number(st.serviceMin) || 10) * 60;
        return { ...st, eta };
      });

      const lastSeg = segments[segments.length - 1]?.duration || 0;
      return json({
        ok: true,
        orderedStops: updatedStops,
        unassigned: conflicts,
        geometry: feat?.geometry || null,
        departureTime: departureTime || vehicle.availStart || '07:30',
        returnTime: secToHHMM(cursorSec + lastSeg),
        estimatedKm: Math.round(((feat?.properties?.summary?.distance || 0) / 1000) * 10) / 10,
        estimatedMin: Math.round((feat?.properties?.summary?.duration || 0) / 60)
      });
    }

    return json({ ok: false, message: 'Acción desconocida.' }, 400);
  } catch (err) {
    return json({ ok: false, message: err.message }, 500);
  }
}

async function runNightlyAutoPlan(env) {
  const srvKey = env.SUPABASE_SERVICE_ROLE_KEY;
  const apiKey = env.HEIGIT_API_KEY;
  if (!srvKey || !apiKey) return;

  const sbHeaders = { apikey: srvKey, Authorization: `Bearer ${srvKey}`, 'Content-Type': 'application/json' };
  const setRes = await fetch(`${SUPABASE_URL}/rest/v1/app_settings?id=eq.main&select=*`, { headers: sbHeaders });
  const settings = (await setRes.json())?.[0];
  if (!settings || !settings.auto_plan_next_day) return;

  const tomorrowStr = new Date(Date.now() - 3 * 3600000 + 86400000).toISOString().slice(0, 10);
  const [vehRes, cliRes, dogRes, bookRes] = await Promise.all([
    fetch(`${SUPABASE_URL}/rest/v1/route_vehicles?active=eq.true&select=*`, { headers: sbHeaders }),
    fetch(`${SUPABASE_URL}/rest/v1/clients?select=*`, { headers: sbHeaders }),
    fetch(`${SUPABASE_URL}/rest/v1/dogs?select=*`, { headers: sbHeaders }),
    fetch(`${SUPABASE_URL}/rest/v1/bookings?status=neq.Cancelado&select=*`, { headers: sbHeaders })
  ]);
  const veh = (await vehRes.json())?.[0];
  const clients = await cliRes.json();
  const dogs = await dogRes.json();
  const bookings = await bookRes.json();
  if (!veh?.start_lat || !veh?.start_lng || !Array.isArray(bookings)) return;

  const stops = [];
  bookings.forEach(b => {
    const cli = clients.find(c => c.id === b.client_id);
    if (!cli?.lat || !cli?.lng) return;
    const t = b.transfer || {};
    const dogNames = (b.dog_ids || []).map(id => dogs.find(d => d.id === id)?.name).filter(Boolean).join(', ') || 'Mascota';
    const dogsCount = (b.dog_ids || []).length || 1;
    if (t.needsPickup && b.check_in_date === tomorrowStr) {
      stops.push({ id:`${b.id}_pickup`, bookingId:b.id, type:'pickup', dogNames, dogsCount, clientId:cli.id, clientName:cli.name, phone:cli.phone, address:t.pickupAddress||cli.address||'', lat:cli.lat, lng:cli.lng, windowMin:t.pickupWindowMin||t.pickupTime||'08:00', windowMax:t.pickupWindowMax||'09:00', preferredTime:t.pickupTime||'08:30', serviceMin:Number(t.pickupServiceMin)||10, notes:t.pickupNotes||b.notes||'', status:'Pendiente' });
    }
    if (t.needsDropoff && b.check_out_date === tomorrowStr) {
      stops.push({ id:`${b.id}_dropoff`, bookingId:b.id, type:'dropoff', dogNames, dogsCount, clientId:cli.id, clientName:cli.name, phone:cli.phone, address:t.dropoffAddress||cli.address||'', lat:cli.lat, lng:cli.lng, windowMin:t.dropoffWindowMin||t.dropoffTime||'17:30', windowMax:t.dropoffWindowMax||'19:00', preferredTime:t.dropoffTime||'18:00', serviceMin:Number(t.dropoffServiceMin)||10, notes:t.dropoffNotes||b.notes||'', status:'Pendiente' });
    }
  });
  if (!stops.length) return;

  const vroomPayload = {
    vehicles: [{ id:1, profile:'driving-car', start:[Number(veh.start_lng), Number(veh.start_lat)], end:[Number(veh.end_lng||veh.start_lng), Number(veh.end_lat||veh.start_lat)], capacity:[Math.max(1, Number(veh.capacity)||4)], time_window:[toSec(veh.avail_start||'07:30'), toSec(veh.avail_end||'20:00')] }],
    jobs: stops.map((st, i) => ({ id:i+1, location:[Number(st.lng), Number(st.lat)], service:Math.max(60,(st.serviceMin||10)*60), pickup:st.type==='pickup'?[st.dogsCount]:[0], delivery:st.type==='dropoff'?[st.dogsCount]:[0], time_windows:[[toSec(st.windowMin), Math.max(toSec(st.windowMin)+300, toSec(st.windowMax))]] }))
  };
  const optRes = await fetch(`${HEIGIT_BASE}/vroom/v0`, { method:'POST', headers:{ 'Content-Type':'application/json', Authorization:apiKey }, body:JSON.stringify(vroomPayload) });
  if (!optRes.ok) return;
  const optJson = await optRes.json();
  if (optJson.code !== 0) return;

  const route = optJson.routes?.[0], orderedStops = [], coords = [];
  (route?.steps || []).forEach(s => {
    if (s.type === 'start' || s.type === 'end') coords.push(s.location);
    else if (s.type === 'job') { coords.push(s.location); orderedStops.push({ ...stops[s.job-1], eta:secToHHMM(s.arrival) }); }
  });
  const unassigned = (optJson.unassigned || []).map(u => { const o = stops[u.id-1]; return { id:o?.id, dogNames:o?.dogNames, clientName:o?.clientName, window:`${o?.windowMin}-${o?.windowMax}` }; });

  let geometry = null, dist = route?.distance || 0, dur = route?.duration || 0;
  if (coords.length >= 2) {
    const dRes = await fetch(`${HEIGIT_BASE}/openrouteservice/v2/directions/driving-car/geojson`, { method:'POST', headers:{ 'Content-Type':'application/json', Authorization:apiKey }, body:JSON.stringify({ coordinates:coords }) });
    if (dRes.ok) { const dj = await dRes.json(); const f = dj.features?.[0]; if (f) { geometry = f.geometry; dist = f.properties?.summary?.distance ?? dist; dur = f.properties?.summary?.duration ?? dur; } }
  }
  const stStep = route?.steps?.find(s=>s.type==='start'), enStep = route?.steps?.find(s=>s.type==='end');
  if (orderedStops.length) { orderedStops[0].departureTime = stStep ? secToHHMM(stStep.arrival) : veh.avail_start; orderedStops[0].returnTime = enStep ? secToHHMM(enStep.arrival) : ''; }
  const estKm = Math.round((dist/1000)*10)/10;

  await fetch(`${SUPABASE_URL}/rest/v1/daily_routes`, {
    method: 'POST',
    headers: { ...sbHeaders, Prefer: 'resolution=merge-duplicates' },
    body: JSON.stringify({ id:`${tomorrowStr}_combined`, route_date:tomorrowStr, route_mode:'combined', vehicle_id:veh.id, status:'borrador', stops:orderedStops, unassigned, geometry, estimated_km:estKm, estimated_min:Math.round(dur/60), estimated_cost:Math.round(estKm*(veh.cost_per_km||0)), is_real_calculation:true, auto_generated:true, updated_at:new Date().toISOString() })
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/diagnostico') {
  return json({
    ok: true,
    supabaseConfigurado: Boolean(env.SUPABASE_SERVICE_ROLE_KEY),
    sheetsConfigurado: Boolean(env.SHEETS_SYNC_SECRET),
    heigitConfigurado: Boolean(env.HEIGIT_API_KEY)
  });
}
    if (url.pathname === '/api/routes' && request.method === 'POST') {
      return handleRoutesApi(request, env);
    }
    if (url.pathname === '/api/sheets/sync') {
      if (request.method !== 'POST') {
        return json({ ok: false, message: 'Método no permitido. Usa POST.' }, 405);
      }
      return handleSheetsSync(request, env);
    }
    return env.ASSETS.fetch(request);
  },
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(runNightlyAutoPlan(env));
  }
};
