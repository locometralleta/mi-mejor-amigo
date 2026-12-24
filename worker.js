// worker.js — Sirve index.html, atiende /api/routes, /api/sheets/sync y /api/sheets/import (simulación)
const SUPABASE_URL = 'https://ojxsppywgbirstpwdefz.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_z0EHtO86RiadwUKdZTb7ZQ_-SFSE8hD';
const HEIGIT_BASE = 'https://api.heigit.org';

const MAX_SHEETS_BODY_BYTES = 256 * 1024; // 256 KB máx. durante la recepción
const MAX_SHEETS_RECORDS_PER_BATCH = 500;
const EXISTING_LOOKUP_CHUNK_SIZE = 100;
const SHEET_COL_LETTERS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L'];
const SHEET_IMPORT_SIMULATION_ONLY = true; // Etapa 1 de importación: solo simulación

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

function buildSupabaseServiceHeaders(srvKey, extraHeaders = {}) {
  if (!srvKey) {
    return { ok: false, message: 'Falta configurar SUPABASE_SERVICE_ROLE_KEY en Cloudflare.' };
  }
  if (srvKey === SUPABASE_ANON_KEY || srvKey.startsWith('sb_publishable_')) {
    return {
      ok: false,
      message: 'SUPABASE_SERVICE_ROLE_KEY contiene una clave pública (publishable); debe ser sb_secret_... o service_role.'
    };
  }
  if (srvKey.startsWith('eyJ')) {
    try {
      const parts = srvKey.split('.');
      if (parts.length === 3) {
        const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
        const payload = JSON.parse(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4)));
        if (payload?.role && payload.role !== 'service_role') {
          return {
            ok: false,
            message: `SUPABASE_SERVICE_ROLE_KEY tiene rol "${payload.role}" en lugar de "service_role".`
          };
        }
      }
    } catch {}
  }

  const authHeaders = srvKey.startsWith('sb_secret_')
    ? { apikey: srvKey }
    : { apikey: srvKey, Authorization: `Bearer ${srvKey}` };

  return { ok: true, headers: { ...authHeaders, ...extraHeaders } };
}

async function readJsonBodyWithLimit(request, maxBytes, allowEmpty = false) {
  const contentLengthHeader = request.headers.get('Content-Length');
  if (contentLengthHeader !== null) {
    const declaredLen = Number(contentLengthHeader);
    if (!Number.isFinite(declaredLen) || declaredLen < 0 || declaredLen > maxBytes) {
      return { ok: false, httpStatus: 413, message: 'El tamaño de la solicitud excede el límite permitido.' };
    }
  }

  if (!request.body) {
    if (allowEmpty) return { ok: true, body: {} };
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
    if (allowEmpty) return { ok: true, body: {} };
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
    if (allowEmpty) return { ok: true, body: {} };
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

function normalizeFoldLower(val) {
  return String(val ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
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

async function fetchExistingTabRecords(sbHeaders, tabPairs) {
  const existingByTab = new Map();
  if (!sbHeaders || !tabPairs.length) return existingByTab;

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

    const keyCheck = buildSupabaseServiceHeaders(env.SUPABASE_SERVICE_ROLE_KEY, { 'Content-Type': 'application/json' });
    if (!dryRun && !keyCheck.ok) {
      return json({ ok: false, message: keyCheck.message }, 500);
    }

    const tabPairsMap = new Map();
    for (const inc of validIncoming) {
      const k = `${inc.spreadsheetId}::${inc.sheetId}`;
      if (!tabPairsMap.has(k)) {
        tabPairsMap.set(k, { spreadsheetId: inc.spreadsheetId, sheetId: inc.sheetId });
      }
    }

    const existingByTab = keyCheck.ok
      ? await fetchExistingTabRecords(keyCheck.headers, [...tabPairsMap.values()])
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
      const sbHeaders = keyCheck.headers;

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

/* ============================================================
   SIMULACIÓN DE IMPORTACIÓN AUTOMÁTICA (SOLO LECTURA)
============================================================ */
function isValidCalendarDate(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function toIsoDate(year, month, day) {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function parseReferenceDateColA(rawA) {
  const s = String(rawA ?? '').trim();
  if (!s) return null;
  let m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) {
    const day = Number(m[1]), month = Number(m[2]), year = Number(m[3]);
    if (isValidCalendarDate(year, month, day)) return { year, month, day, iso: toIsoDate(year, month, day) };
  }
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) {
    const year = Number(m[1]), month = Number(m[2]), day = Number(m[3]);
    if (isValidCalendarDate(year, month, day)) return { year, month, day, iso: toIsoDate(year, month, day) };
  }
  return null;
}

function parseDateRangeColD(rawD, refDate) {
  const s = String(rawD ?? '').trim();
  if (!s) return { ok: false, reason: 'Falta rango de fechas en columna D.' };
  if (/\b(o|aprox|ver|\?)\b/i.test(s)) {
    return { ok: false, reason: 'Rango de fechas ambiguo en columna D.' };
  }

  const m = s.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\s*(?:al|a|-|hasta)\s*(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?$/i);
  if (!m) return { ok: false, reason: 'Formato de fechas no reconocido en columna D.' };

  const inD = Number(m[1]), inM = Number(m[2]);
  const outD = Number(m[4]), outM = Number(m[5]);

  let inY = m[3] ? (m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3])) : refDate.year;
  if (!isValidCalendarDate(inY, inM, inD)) {
    return { ok: false, reason: 'Fecha de entrada inválida en columna D.' };
  }

  if (!m[3]) {
    const inMs = Date.UTC(inY, inM - 1, inD);
    const refMs = Date.UTC(refDate.year, refDate.month - 1, refDate.day);
    const diffDays = Math.abs(inMs - refMs) / 86400000;
    if (diffDays > 45) {
      return { ok: false, reason: 'La fecha de entrada (D) no coincide con la fecha de referencia (A).' };
    }
  }

  let outY = m[6] ? (m[6].length === 2 ? 2000 + Number(m[6]) : Number(m[6])) : inY;
  if (!m[6] && outM < inM) {
    outY = inY + 1;
  }
  if (!isValidCalendarDate(outY, outM, outD)) {
    return { ok: false, reason: 'Fecha de salida inválida en columna D.' };
  }

  const checkInDate = toIsoDate(inY, inM, inD);
  const checkOutDate = toIsoDate(outY, outM, outD);
  if (checkOutDate < checkInDate) {
    return { ok: false, reason: 'La fecha de salida es anterior a la de entrada.' };
  }

  return { ok: true, checkInDate, checkOutDate };
}

function parseDaysColE(rawE) {
  const s = String(rawE ?? '').trim();
  if (!s) return { ok: false, reason: 'Falta cantidad de días en columna E.' };
  if (/\b(o|aprox|\?)\b|[\/\-]/i.test(s)) {
    return { ok: false, reason: 'Cantidad de días ambigua en columna E.' };
  }
  const m = s.match(/^(\d+)\s*(?:d[ií]as?)?$/i);
  if (!m) return { ok: false, reason: 'Cantidad de días no reconocida en columna E.' };
  const days = Number(m[1]);
  if (!Number.isInteger(days) || days < 1) {
    return { ok: false, reason: 'Cantidad de días inválida en columna E.' };
  }
  return { ok: true, days };
}

function parseMoneyStrict(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return { present: false, ok: true, value: 0 };
  const cleaned = s.replace(/\$/g, '').replace(/\s+/g, '');
  if (!/^\d+(?:[.,]\d{1,2})?$/.test(cleaned)) {
    return { present: true, ok: false, reason: 'Importe con formato inválido.' };
  }
  const num = Number(cleaned.replace(',', '.'));
  if (!Number.isFinite(num) || num < 0) {
    return { present: true, ok: false, reason: 'Importe numérico inválido.' };
  }
  return { present: true, ok: true, value: num };
}

function parsePetNamesColC(rawC) {
  const s = String(rawC ?? '').trim();
  if (!s) return [];
  return s
    .split(/,|\s+y\s+|\s*&\s*|\//i)
    .map((p) => p.trim())
    .filter(Boolean);
}

function parseTransferFromColBAndF(colB, colF, colG) {
  const bNorm = normalizeFoldLower(colB);
  const fParsed = parseMoneyStrict(colF);
  if (!fParsed.ok) return { ok: false, reason: 'Importe de locomoción (F) inválido.' };

  const fCost = fParsed.present ? fParsed.value : 0;
  const hasPickupCue = /\b(ir\s+a\s+buscar\w*|buscar\w*)\b/i.test(bNorm);
  const hasBringCue = /\b(lo\s+trae\w*|la\s+trae\w*|los\s+trae\w*|las\s+trae\w*|trae\w*)\b/i.test(bNorm);

  let timeStr = '09:00';
  let winMin = '09:00';
  let winMax = '09:00';

  const rangeMatch = bNorm.match(/(\d{1,2})(?::(\d{2}))?\s*(?:a|y|-)\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm|hs)?/);
  if (rangeMatch) {
    let h1 = Number(rangeMatch[1]), m1 = Number(rangeMatch[2] || 0);
    let h2 = Number(rangeMatch[3]), m2 = Number(rangeMatch[4] || 0);
    const mer = rangeMatch[5];
    if (mer === 'pm' && h1 < 12) h1 += 12;
    if (mer === 'pm' && h2 < 12) h2 += 12;
    if (h1 >= 0 && h1 <= 23 && h2 >= 0 && h2 <= 23) {
      winMin = `${String(h1).padStart(2, '0')}:${String(m1).padStart(2, '0')}`;
      winMax = `${String(h2).padStart(2, '0')}:${String(m2).padStart(2, '0')}`;
      timeStr = winMin;
    }
  } else {
    const singleMatch = bNorm.match(/(\d{1,2})(?::|y)(\d{2})?\s*(am|pm|hs)?|\b(\d{1,2})\s*(am|pm|hs)\b/);
    if (singleMatch) {
      let h = Number(singleMatch[1] ?? singleMatch[4]);
      const min = Number(singleMatch[2] || 0);
      const mer = singleMatch[3] ?? singleMatch[5];
      if (mer === 'pm' && h < 12) h += 12;
      if (mer === 'am' && h === 12) h = 0;
      if (h >= 0 && h <= 23 && min >= 0 && min <= 59) {
        timeStr = `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
        winMin = timeStr;
        winMax = timeStr;
      }
    } else if (/\bde\s+tarde\b/.test(bNorm)) {
      timeStr = '16:00'; winMin = '15:00'; winMax = '19:00';
    }
  }

  if (fCost > 0 && !hasPickupCue && !hasBringCue) {
    return { ok: false, reason: 'Tiene costo de locomoción (F), pero no queda claro si es ida o vuelta.' };
  }

  const addr = String(colG ?? '').trim();
  const needsPickup = hasPickupCue;
  const needsDropoff = hasBringCue && fCost > 0;

  return {
    ok: true,
    checkInTime: timeStr,
    checkOutTime: timeStr,
    transfer: {
      needsPickup,
      pickupCost: needsPickup ? fCost : 0,
      pickupAddress: needsPickup ? addr : '',
      pickupTime: needsPickup ? timeStr : '',
      pickupWindowMin: needsPickup ? winMin : '',
      pickupWindowMax: needsPickup ? winMax : '',
      pickupStatus: 'Pendiente',
      needsDropoff,
      dropoffCost: needsDropoff ? fCost : 0,
      dropoffAddress: needsDropoff ? addr : '',
      dropoffTime: needsDropoff ? '18:00' : '',
      dropoffWindowMin: needsDropoff ? '17:30' : '',
      dropoffWindowMax: needsDropoff ? '19:00' : '',
      dropoffStatus: 'Pendiente'
    },
    transferTotal: fCost
  };
}

function matchDogsAndClient(petNames, ownerHint, clientsById, dogsList) {
  const ownerNorm = normalizeFoldLower(ownerHint);
  if (!ownerNorm) {
    return { ok: false, reason: 'Falta nombre del propietario en columna B.' };
  }
  if (!petNames.length) {
    return { ok: false, reason: 'Falta nombre de mascota en columna C.' };
  }

  const matchesClientName = (clientName) => {
    const cn = normalizeFoldLower(clientName);
    if (!cn) return false;
    return cn === ownerNorm || cn.startsWith(ownerNorm + ' ');
  };

  const perPetCandidates = [];
  for (const petRaw of petNames) {
    const petNorm = normalizeFoldLower(petRaw);
    const candidates = dogsList.filter((d) => {
      if (normalizeFoldLower(d.name) !== petNorm) return false;
      const cli = clientsById.get(d.client_id);
      return cli && matchesClientName(cli.name);
    });
    if (candidates.length === 0) {
      return { ok: false, reason: `No se encontró el perro "${petRaw}" para el propietario "${ownerHint}".` };
    }
    perPetCandidates.push({ petRaw, candidates });
  }

  let commonClientIds = [...new Set(perPetCandidates[0].candidates.map((d) => d.client_id))];
  for (let i = 1; i < perPetCandidates.length; i++) {
    const setI = new Set(perPetCandidates[i].candidates.map((d) => d.client_id));
    commonClientIds = commonClientIds.filter((cid) => setI.has(cid));
  }

  if (commonClientIds.length === 0) {
    return { ok: false, reason: 'Los perros indicados no pertenecen al mismo propietario registrado.' };
  }
  if (commonClientIds.length > 1) {
    return { ok: false, reason: `Múltiples propietarios coinciden con "${ownerHint}" y esas mascotas.` };
  }

  const matchedClientId = commonClientIds[0];
  const matchedClient = clientsById.get(matchedClientId);
  const matchedDogs = [];
  for (const item of perPetCandidates) {
    const forClient = item.candidates.filter((d) => d.client_id === matchedClientId);
    if (forClient.length !== 1) {
      return { ok: false, reason: `Coincidencia múltiple o ambigua para el perro "${item.petRaw}".` };
    }
    matchedDogs.push(forClient[0]);
  }

  return { ok: true, client: matchedClient, dogs: matchedDogs };
}

function datesOverlap(inA, outA, inB, outB) {
  return inA <= outB && outA >= inB;
}

function sameDogSet(idsA, idsB) {
  const a = [...new Set(idsA || [])].sort();
  const b = [...new Set(idsB || [])].sort();
  return a.length === b.length && a.every((v, idx) => v === b[idx]);
}

async function authorizeImportRequest(request, env) {
  const sheetSecretHeader = (request.headers.get('X-Sheets-Secret') || '').trim();
  if (sheetSecretHeader && env.SHEETS_SYNC_SECRET) {
    const okSecret = await timingSafeEqualStr(sheetSecretHeader, env.SHEETS_SYNC_SECRET);
    if (okSecret) return { ok: true };
  }

  const authHeader = request.headers.get('authorization') || '';
  const token = authHeader.replace(/^Bearer\s+/i, '').trim();
  if (token) {
    const userRes = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` }
    });
    if (userRes.ok) return { ok: true };
  }

  return { ok: false };
}

async function handleSheetsImportSimulation(request, env) {
  try {
    const auth = await authorizeImportRequest(request, env);
    if (!auth.ok) {
      return json({ ok: false, message: 'No autorizado.' }, 401);
    }

    const readResult = await readJsonBodyWithLimit(request, MAX_SHEETS_BODY_BYTES, true);
    if (!readResult.ok) {
      return json({ ok: false, message: readResult.message }, readResult.httpStatus);
    }

    const body = readResult.body || {};
    if (typeof body !== 'object' || Array.isArray(body)) {
      return json({ ok: false, message: 'El JSON raíz debe ser un objeto.' }, 400);
    }

    if (body.dryRun !== undefined && typeof body.dryRun !== 'boolean') {
      return json({ ok: false, message: 'El campo dryRun debe ser un booleano real (true o false).' }, 400);
    }
    if (SHEET_IMPORT_SIMULATION_ONLY && body.dryRun === false) {
      return json({
        ok: false,
        message: 'La creación automática de reservas aún está deshabilitada. Usa modo simulación (dryRun: true).'
      }, 403);
    }

    const keyCheck = buildSupabaseServiceHeaders(env.SUPABASE_SERVICE_ROLE_KEY);
    if (!keyCheck.ok) {
      return json({ ok: false, message: keyCheck.message }, 500);
    }
    const sbHeaders = keyCheck.headers;

    const filterSpreadsheet = String(body.spreadsheetId ?? '').trim();
    const filterSheetId = body.sheetId !== undefined && body.sheetId !== null ? String(body.sheetId).trim() : '';

    let syncQuery = `${SUPABASE_URL}/rest/v1/sheet_sync_records?select=id,spreadsheet_id,sheet_id,sheet_name,row_number,source_key,source_hash,booking_id,sync_status,error_message,source_data&sync_status=eq.review&order=row_number.asc`;
    if (filterSpreadsheet) syncQuery += `&spreadsheet_id=eq.${encodeURIComponent(filterSpreadsheet)}`;
    if (filterSheetId) syncQuery += `&sheet_id=eq.${encodeURIComponent(filterSheetId)}`;

    const [syncRes, cliRes, dogRes, bookRes] = await Promise.all([
      fetch(syncQuery, { headers: sbHeaders }),
      fetch(`${SUPABASE_URL}/rest/v1/clients?select=id,name,phone,address`, { headers: sbHeaders }),
      fetch(`${SUPABASE_URL}/rest/v1/dogs?select=id,client_id,name`, { headers: sbHeaders }),
      fetch(`${SUPABASE_URL}/rest/v1/bookings?select=id,client_id,dog_ids,check_in_date,check_out_date,days,daily_rate,stay_total,transfer_total,final_total,payment_status,amount_paid,payment_date,payment_method,balance_due,status`, { headers: sbHeaders })
    ]);

    const tableQueries = [
      { table: 'sheet_sync_records', res: syncRes },
      { table: 'clients', res: cliRes },
      { table: 'dogs', res: dogRes },
      { table: 'bookings', res: bookRes }
    ];

    const failedTables = [];
    const parsedTables = {};

    await Promise.all(
      tableQueries.map(async ({ table, res }) => {
        const raw = await res.text();
        let parsed = null;
        try {
          parsed = raw ? JSON.parse(raw) : null;
        } catch {
          parsed = null;
        }

        if (!res.ok) {
          const postgrestCode =
            parsed && (typeof parsed.code === 'string' || typeof parsed.code === 'number')
              ? String(parsed.code)
              : null;

          failedTables.push({
            table,
            httpStatus: res.status,
            postgrestCode
          });
          return;
        }

        if (!Array.isArray(parsed)) {
          failedTables.push({
            table,
            httpStatus: res.status,
            postgrestCode: null
          });
          return;
        }

        parsedTables[table] = parsed;
      })
    );

    if (failedTables.length > 0) {
      const tableOrder = ['sheet_sync_records', 'clients', 'dogs', 'bookings'];
      failedTables.sort((a, b) => tableOrder.indexOf(a.table) - tableOrder.indexOf(b.table));

      const detailText = failedTables
        .map((f) => `${f.table} (HTTP ${f.httpStatus}${f.postgrestCode ? `, código ${f.postgrestCode}` : ''})`)
        .join('; ');

      return json({
        ok: false,
        message: `Error leyendo tablas desde Supabase: ${detailText}.`,
        failedTables
      }, 502);
    }

    const reviewRecords = parsedTables.sheet_sync_records;
    const clientsList = parsedTables.clients;
    const dogsList = parsedTables.dogs;
    const bookingsList = parsedTables.bookings;

    const clientsById = new Map(clientsList.map((c) => [c.id, c]));
    const bookingsById = new Map(bookingsList.map((b) => [b.id, b]));
    const results = [];

    for (const rec of reviewRecords) {
      const cols = normalizeSheetColumns(rec.source_data) || {};
      const baseInfo = {
        sourceKey: rec.source_key,
        sheetName: rec.sheet_name,
        rowNumber: rec.row_number,
        existingBookingId: rec.booking_id || null
      };

      if (rec.booking_id) {
        const linked = bookingsById.get(rec.booking_id);
        if (!linked) {
          results.push({ ...baseInfo, simulationAction: 'needs_review', reason: 'El booking_id vinculado ya no existe en bookings.' });
          continue;
        }
        if (linked.status === 'Cancelado') {
          results.push({ ...baseInfo, simulationAction: 'skip_cancelled', reason: 'Reserva vinculada Cancelada; no se modifica.' });
          continue;
        }
      }

      const refDate = parseReferenceDateColA(cols.A);
      if (!refDate) {
        results.push({ ...baseInfo, simulationAction: 'needs_review', reason: 'Fecha de referencia (A) ausente o inválida.' });
        continue;
      }

      const rangeRes = parseDateRangeColD(cols.D, refDate);
      if (!rangeRes.ok) {
        results.push({ ...baseInfo, simulationAction: 'needs_review', reason: rangeRes.reason });
        continue;
      }

      const daysRes = parseDaysColE(cols.E);
      if (!daysRes.ok) {
        results.push({ ...baseInfo, simulationAction: 'needs_review', reason: daysRes.reason });
        continue;
      }

      const transferRes = parseTransferFromColBAndF(cols.B, cols.F, cols.G);
      if (!transferRes.ok) {
        results.push({ ...baseInfo, simulationAction: 'needs_review', reason: transferRes.reason });
        continue;
      }

      const bathRes = parseMoneyStrict(cols.I);
      const rateRes = parseMoneyStrict(cols.J);
      const depositRes = parseMoneyStrict(cols.H);
      const remRes = parseMoneyStrict(cols.K);
      const totalRes = parseMoneyStrict(cols.L);

      if (!bathRes.ok || !rateRes.ok || !depositRes.ok || !remRes.ok || !totalRes.ok || !totalRes.present || !rateRes.present) {
        results.push({ ...baseInfo, simulationAction: 'needs_review', reason: 'Faltan tarifas/totales (J o L) o tienen formato inválido.' });
        continue;
      }

      const ownerHint = extractOwnerCore(cols.B);
      const petNames = parsePetNamesColC(cols.C);
      const matchRes = matchDogsAndClient(petNames, ownerHint, clientsById, dogsList);
      if (!matchRes.ok) {
        results.push({ ...baseInfo, simulationAction: 'needs_review', reason: matchRes.reason });
        continue;
      }

      const dogsCount = matchRes.dogs.length;
      const days = daysRes.days;
      const bathCost = bathRes.value;
      const expectedStay = totalRes.value - transferRes.transferTotal - bathCost;
      if (expectedStay < 0) {
        results.push({ ...baseInfo, simulationAction: 'needs_review', reason: 'Total (L) menor que locomoción (F) + baño (I).' });
        continue;
      }

      let dailyRatePerDog = null;
      if (dogsCount === 1 && Math.abs(days * rateRes.value - expectedStay) < 0.01) {
        dailyRatePerDog = rateRes.value;
      } else if (dogsCount > 1 && Math.abs(days * rateRes.value - expectedStay) < 0.01) {
        dailyRatePerDog = Math.round((rateRes.value / dogsCount) * 100) / 100;
      } else if (dogsCount > 1 && Math.abs(days * dogsCount * rateRes.value - expectedStay) < 0.01) {
        dailyRatePerDog = rateRes.value;
      } else {
        results.push({
          ...baseInfo,
          simulationAction: 'needs_review',
          reason: 'El total (L) no coincide exactamente con días × tarifa (J) + locomoción (F) + baño (I).'
        });
        continue;
      }

      const depositVal = depositRes.present ? depositRes.value : 0;
      if (depositRes.present && remRes.present && Math.abs(depositVal + remRes.value - totalRes.value) >= 0.01) {
        results.push({ ...baseInfo, simulationAction: 'needs_review', reason: 'Seño (H) + Falta (K) no coincide con el Total (L).' });
        continue;
      }

      let sheetPaid = 0;
      if (depositVal > 0) sheetPaid = Math.min(totalRes.value, depositVal);
      else if (remRes.present && remRes.value <= totalRes.value) sheetPaid = totalRes.value - remRes.value;

      const dogIds = matchRes.dogs.map((d) => d.id);
      const clientId = matchRes.client.id;

      let targetBooking = rec.booking_id ? bookingsById.get(rec.booking_id) : null;
      let simulationAction = 'would_create_booking';

      if (targetBooking) {
        simulationAction = 'would_update_existing';
      } else {
        const overlapping = bookingsList.filter(
          (b) =>
            b.client_id === clientId &&
            (b.dog_ids || []).some((did) => dogIds.includes(did)) &&
            datesOverlap(b.check_in_date, b.check_out_date, rangeRes.checkInDate, rangeRes.checkOutDate)
        );

        const exactActive = overlapping.filter(
          (b) =>
            b.status !== 'Cancelado' &&
            b.check_in_date === rangeRes.checkInDate &&
            b.check_out_date === rangeRes.checkOutDate &&
            sameDogSet(b.dog_ids, dogIds)
        );

        if (exactActive.length === 1 && overlapping.length === 1) {
          targetBooking = exactActive[0];
          simulationAction = 'would_link_existing';
        } else if (overlapping.length > 0) {
          results.push({
            ...baseInfo,
            simulationAction: 'needs_review',
            reason: 'Existe una reserva cancelada o superpuesta en esas fechas para estas mascotas.'
          });
          continue;
        }
      }

      const webHasPayment = targetBooking && (Number(targetBooking.amount_paid || 0) > 0 || targetBooking.payment_status !== 'Pendiente');
      const finalPaid = webHasPayment ? Number(targetBooking.amount_paid || 0) : sheetPaid;
      const finalBalance = Math.max(0, Math.round((totalRes.value - finalPaid) * 100) / 100);
      const finalPayStatus = webHasPayment
        ? targetBooking.payment_status
        : (finalBalance === 0 && totalRes.value > 0 ? 'Pagado' : (finalPaid > 0 ? 'Pago parcial' : 'Pendiente'));

      results.push({
        ...baseInfo,
        simulationAction,
        matchedClientId: clientId,
        matchedDogIds: dogIds,
        targetBookingId: targetBooking?.id || null,
        preservedWebPayment: Boolean(webHasPayment),
        previewBooking: {
          checkInDate: rangeRes.checkInDate,
          checkInTime: transferRes.checkInTime,
          checkOutDate: rangeRes.checkOutDate,
          checkOutTime: transferRes.checkOutTime,
          days,
          dailyRatePerDog,
          stayTotal: expectedStay,
          transferTotal: transferRes.transferTotal,
          bathCost,
          finalTotal: totalRes.value,
          amountPaid: finalPaid,
          balanceDue: finalBalance,
          paymentStatus: finalPayStatus,
          needsPickup: transferRes.transfer.needsPickup,
          needsDropoff: transferRes.transfer.needsDropoff
        }
      });
    }

    const summary = {
      totalReviewRecords: reviewRecords.length,
      wouldCreateBooking: results.filter((r) => r.simulationAction === 'would_create_booking').length,
      wouldLinkExisting: results.filter((r) => r.simulationAction === 'would_link_existing').length,
      wouldUpdateExisting: results.filter((r) => r.simulationAction === 'would_update_existing').length,
      skippedCancelled: results.filter((r) => r.simulationAction === 'skip_cancelled').length,
      needsReview: results.filter((r) => r.simulationAction === 'needs_review').length
    };

    return json({
      ok: true,
      simulationOnly: true,
      persisted: false,
      summary,
      results
    });
  } catch (err) {
    return json({ ok: false, message: err.message || 'Error en simulación de importación.' }, 500);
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
    if (url.pathname === '/api/routes' && request.method === 'POST') {
      return handleRoutesApi(request, env);
    }
    if (url.pathname === '/api/sheets/sync') {
      if (request.method !== 'POST') {
        return json({ ok: false, message: 'Método no permitido. Usa POST.' }, 405);
      }
      return handleSheetsSync(request, env);
    }
    if (url.pathname === '/api/sheets/import') {
      if (request.method !== 'POST') {
        return json({ ok: false, message: 'Método no permitido. Usa POST.' }, 405);
      }
      return handleSheetsImportSimulation(request, env);
    }
    return env.ASSETS.fetch(request);
  },
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(runNightlyAutoPlan(env));
  }
};
