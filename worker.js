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

  // Mañana en horario Uruguay (UTC-3)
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
    return env.ASSETS.fetch(request);
  },
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(runNightlyAutoPlan(env));
  }
};
