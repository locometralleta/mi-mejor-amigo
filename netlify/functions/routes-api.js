// netlify/functions/routes-api.js
// Backend seguro para geocodificación, optimización VROOM (VRPTW) y rutas reales por calle.

const SUPABASE_URL = 'https://ojxsppywgbirstpwdefz.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_z0EHtO86RiadwUKdZTb7ZQ_-SFSE8hD';
const HEIGIT_BASE = 'https://api.heigit.org';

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

exports.handler = async (event) => {
  const headers = { 'Content-Type': 'application/json' };
  if (event.httpMethod !== 'POST') return { statusCode: 405, headers, body: JSON.stringify({ ok: false, message: 'Método no permitido' }) };

  try {
    // 1. Verificar que el usuario esté autenticado en Supabase
    const authHeader = event.headers.authorization || event.headers.Authorization || '';
    const token = authHeader.replace(/^Bearer\s+/i, '').trim();
    if (!token) return { statusCode: 401, headers, body: JSON.stringify({ ok: false, message: 'Sesión no autorizada.' }) };

    const userRes = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` }
    });
    if (!userRes.ok) return { statusCode: 401, headers, body: JSON.stringify({ ok: false, message: 'Token de sesión inválido.' }) };

    // 2. Verificar API Key privada en Netlify
    const apiKey = process.env.HEIGIT_API_KEY;
    if (!apiKey) {
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          ok: false,
          missingConfig: true,
          message: 'Falta configurar la variable HEIGIT_API_KEY en Netlify (Site configuration → Environment variables).'
        })
      };
    }

    const body = JSON.parse(event.body || '{}');

    // A) GEOCODIFICAR DIRECCIÓN (Pelias / HeiGIT)
    if (body.action === 'geocode') {
      const q = String(body.query || '').trim();
      if (!q) return { statusCode: 400, headers, body: JSON.stringify({ ok: false, message: 'Dirección vacía.' }) };

      let url = `${HEIGIT_BASE}/geocode/search?api_key=${encodeURIComponent(apiKey)}&text=${encodeURIComponent(q)}&size=5`;
      if (body.focusLat && body.focusLng) {
        url += `&focus.point.lat=${Number(body.focusLat)}&focus.point.lon=${Number(body.focusLng)}`;
      }
      const gRes = await fetch(url);
      const gJson = await gRes.json();
      if (!gRes.ok) return { statusCode: 200, headers, body: JSON.stringify({ ok: false, message: gJson.error?.message || 'Error geocodificando.' }) };

      const candidates = (gJson.features || []).map(f => ({
        lng: f.geometry.coordinates[0],
        lat: f.geometry.coordinates[1],
        label: f.properties?.label || f.properties?.name || q
      }));
      return { statusCode: 200, headers, body: JSON.stringify({ ok: true, candidates }) };
    }

    // B) OPTIMIZAR RECORRIDO REAL CON VENTANAS HORARIAS Y CAPACIDAD (VROOM)
    if (body.action === 'optimize') {
      const { vehicle, stops } = body;
      if (!vehicle?.startLng || !vehicle?.startLat || !vehicle?.endLng || !vehicle?.endLat) {
        return { statusCode: 200, headers, body: JSON.stringify({ ok: false, message: 'Faltan las coordenadas de salida/llegada del vehículo o guardería.' }) };
      }
      if (!Array.isArray(stops) || stops.length === 0) {
        return { statusCode: 200, headers, body: JSON.stringify({ ok: false, message: 'No hay paradas pendientes para optimizar.' }) };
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

      const optRes = await fetch(`${HEIGIT_BASE}/optimization`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: apiKey },
        body: JSON.stringify(vroomPayload)
      });
      const optJson = await optRes.json();
      if (!optRes.ok || optJson.code !== 0) {
        return { statusCode: 200, headers, body: JSON.stringify({ ok: false, message: optJson.error || 'Error en el motor de optimización.' }) };
      }

      const route = optJson.routes?.[0];
      const orderedStops = [];
      const coords = [];

      if (route && Array.isArray(route.steps)) {
        route.steps.forEach(step => {
          if (step.type === 'start' || step.type === 'end') {
            coords.push(step.location);
          } else if (step.type === 'job') {
            const orig = stops[step.job - 1];
            coords.push(step.location);
            orderedStops.push({
              ...orig,
              eta: secToHHMM(step.arrival),
              loadAfter: step.load?.[0] ?? 0
            });
          }
        });
      }

      const unassigned = (optJson.unassigned || []).map(u => {
        const orig = stops[u.id - 1];
        return { id: orig?.id, dogNames: orig?.dogNames, clientName: orig?.clientName, window: `${orig?.windowMin}-${orig?.windowMax}` };
      });

      // Obtener geometría real por calles (Directions V2)
      let geometry = null;
      let totalMeters = route?.distance || 0;
      let totalSeconds = route?.duration || 0;

      if (coords.length >= 2) {
        const dirRes = await fetch(`${HEIGIT_BASE}/v2/directions/driving-car/geojson`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: apiKey },
          body: JSON.stringify({ coordinates: coords })
        });
        if (dirRes.ok) {
          const dirJson = await dirRes.json();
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

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          ok: true,
          orderedStops,
          unassigned,
          geometry,
          departureTime: startStep ? secToHHMM(startStep.arrival) : (vehicle.availStart || '07:30'),
          returnTime: endStep ? secToHHMM(endStep.arrival) : '',
          estimatedKm: Math.round((totalMeters / 1000) * 10) / 10,
          estimatedMin: Math.round(totalSeconds / 60)
        })
      };
    }

    // C) RECALCULAR DISTANCIA Y ETAS DE UN ORDEN MANUAL SIN REORDENAR (Directions V2)
    if (body.action === 'directions') {
      const { vehicle, stops, departureTime } = body;
      const coords = [
        [Number(vehicle.startLng), Number(vehicle.startLat)],
        ...stops.map(s => [Number(s.lng), Number(s.lat)]),
        [Number(vehicle.endLng), Number(vehicle.endLat)]
      ];
      const dirRes = await fetch(`${HEIGIT_BASE}/v2/directions/driving-car/geojson`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: apiKey },
        body: JSON.stringify({ coordinates: coords })
      });
      const dirJson = await dirRes.json();
      if (!dirRes.ok) return { statusCode: 200, headers, body: JSON.stringify({ ok: false, message: dirJson.error?.message || 'Error calculando ruta.' }) };

      const feat = dirJson.features?.[0];
      const segments = feat?.properties?.segments || [];
      let cursorSec = toSec(departureTime || vehicle.availStart || '07:30');
      const conflicts = [];

      const updatedStops = stops.map((st, idx) => {
        const segDur = segments[idx]?.duration || 0;
        cursorSec += segDur;
        const eta = secToHHMM(cursorSec);
        if (st.windowMax && cursorSec > toSec(st.windowMax)) {
          conflicts.push({ id: st.id, dogNames: st.dogNames, clientName: st.clientName, eta, window: `${st.windowMin}-${st.windowMax}` });
        }
        cursorSec += (Number(st.serviceMin) || 10) * 60;
        return { ...st, eta };
      });

      const lastSeg = segments[segments.length - 1]?.duration || 0;
      const returnTime = secToHHMM(cursorSec + lastSeg);
      const totalMeters = feat?.properties?.summary?.distance || 0;
      const totalSeconds = feat?.properties?.summary?.duration || 0;

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          ok: true,
          orderedStops: updatedStops,
          unassigned: conflicts,
          geometry: feat?.geometry || null,
          departureTime: departureTime || vehicle.availStart || '07:30',
          returnTime,
          estimatedKm: Math.round((totalMeters / 1000) * 10) / 10,
          estimatedMin: Math.round(totalSeconds / 60)
        })
      };
    }

    return { statusCode: 400, headers, body: JSON.stringify({ ok: false, message: 'Acción desconocida.' }) };
  } catch (err) {
    return { statusCode: 500, headers, body: JSON.stringify({ ok: false, message: err.message }) };
  }
};
