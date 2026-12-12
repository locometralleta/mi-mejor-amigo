// worker.js — Sirve index.html y atiende /api/routes de forma segura en Cloudflare Workers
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

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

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
      let url = `${HEIGIT_BASE}/geocode/search?api_key=${encodeURIComponent(apiKey)}&text=${encodeURIComponent(q)}&size=5`;
      if (body.focusLat && body.focusLng) {
        url += `&focus.point.lat=${Number(body.focusLat)}&focus.point.lon=${Number(body.focusLng)}`;
      }
      const gRes = await fetch(url);
      const gJson = await gRes.json();
      if (!gRes.ok) return json({ ok: false, message: gJson.error?.message || 'Error geocodificando.' });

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

      const optRes = await fetch(`${HEIGIT_BASE}/optimization`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: apiKey },
        body: JSON.stringify(vroomPayload)
      });
      const optJson = await optRes.json();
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
      const dirRes = await fetch(`${HEIGIT_BASE}/v2/directions/driving-car/geojson`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: apiKey },
        body: JSON.stringify({ coordinates: coords })
      });
      const dirJson = await dirRes.json();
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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/routes' && request.method === 'POST') {
      return handleRoutesApi(request, env);
    }
    return env.ASSETS.fetch(request);
  }
};
