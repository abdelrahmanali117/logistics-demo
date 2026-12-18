// Drivers: seed data and the matching rules shared by both backends.
// Names are fictional. Every driver is based at one of the collection points.

const DAY = 86_400_000;
const inDays = (d) => new Date(Date.now() + d * DAY);

// Which licence class a vehicle type needs
export const LICENCE_FOR = {
  motorbike: 'motorcycle',
  van: 'light',
  light_truck: 'heavy',
  medium_truck: 'heavy',
  heavy_truck: 'heavy',
  trailer: 'heavy'
};

// Which certifications a load needs, from the shipments' required equipment
export const CERT_FOR = { refrigerated: 'cold_chain' };
export const CERT_LABEL = { cold_chain: 'Cold chain', adr: 'Dangerous goods (ADR)', forklift: 'Forklift' };

export const SHIFT_MINUTES = 600; // a 10-hour shift
export const BUFFER_MIN = 30; // hours left must cover the trip plus a buffer

export function needsFor(route, requires = []) {
  return {
    licenceClass: LICENCE_FOR[route.vehicle.type] || 'heavy',
    certs: [...new Set(requires.map((r) => CERT_FOR[r]).filter(Boolean))],
    minutes: route.durationMin + BUFFER_MIN
  };
}

// Twelve drivers. certs: [type, days until expiry]; negative = expired.
export function seedDrivers() {
  const d = (employeeId, name, nameAr, base, classes, certs, languages, minutesLeft = SHIFT_MINUTES, status = 'available') => ({
    employeeId, name, nameAr, phone: `+971 50 ${employeeId.slice(-3)} ${String(4100 + Number(employeeId.slice(-3))).slice(-4)}`,
    baseCode: base,
    licence: { number: `DXB-${employeeId.slice(-3)}-${classes.join('').length}${employeeId.slice(-2)}`, classes, expires: inDays(400) },
    certifications: certs.map(([type, days]) => ({ type, expires: inDays(days) })),
    languages, minutesLeft, status
  });
  return [
    d('DRV-101', 'Imran Qureshi', 'عمران قريشي', 'ALQZ', ['light', 'heavy'], [['cold_chain', 200]], ['en', 'ur']),
    d('DRV-102', 'Saeed Al Marri', 'سعيد المري', 'RAK', ['light', 'heavy'], [['cold_chain', 90], ['adr', 300]], ['ar', 'en']),
    d('DRV-103', 'Joseph Mathew', 'جوزيف ماثيو', 'JAFZA', ['light', 'heavy'], [['forklift', 500]], ['en', 'ml']),
    d('DRV-104', 'Arjun Nair', 'أرجون ناير', 'DIP', ['light', 'heavy'], [], ['en', 'hi']),
    d('DRV-105', 'Khalid Hassan', 'خالد حسن', 'DWC', ['light', 'heavy'], [['cold_chain', -12]], ['ar', 'en']),
    d('DRV-106', 'Ramon Santos', 'رامون سانتوس', 'QUS', ['light'], [], ['en', 'tl']),
    d('DRV-107', 'Bilal Ahmed', 'بلال أحمد', 'ALQZ', ['light'], [['cold_chain', 150]], ['en', 'ur', 'ar']),
    d('DRV-108', 'Tariq Mahmoud', 'طارق محمود', 'RAK', ['light', 'heavy'], [['cold_chain', 365]], ['ar', 'en'], 120),
    d('DRV-109', 'Nikhil Varma', 'نيخيل فارما', 'ALQZ', ['motorcycle'], [], ['en', 'hi']),
    d('DRV-110', 'Omar Farouk', 'عمر فاروق', 'QUS', ['motorcycle', 'light'], [], ['ar', 'en']),
    d('DRV-111', 'Peter Mwangi', 'بيتر موانجي', 'JAFZA', ['light', 'heavy'], [], ['en', 'sw']),
    d('DRV-112', 'Faisal Rahman', 'فيصل رحمن', 'DIP', ['light', 'heavy'], [['adr', 200]], ['en', 'bn'], SHIFT_MINUTES, 'off_duty')
  ];
}

// The snapshot copied onto a trip at dispatch: who drove it, as they were on that day
export function driverSnapshot(dr) {
  return {
    driverId: dr._id,
    employeeId: dr.employeeId,
    name: dr.name,
    nameAr: dr.nameAr,
    phone: dr.phone,
    licenceNumber: dr.licence?.number ?? dr.licenceNumber,
    certifications: (dr.certifications || []).map((c) => c.type ?? c)
  };
}

export function driverReason(dr, needs) {
  const parts = [`Driver: ${dr.name}`];
  if (needs.certs.length) parts.push(`${needs.certs.map((c) => CERT_LABEL[c] || c).join(', ')} certified`);
  parts.push(`${(dr.minutesLeft / 60).toFixed(1)} h left in shift`);
  if (dr.distanceM != null) parts.push(`based ${(dr.distanceM / 1000).toFixed(1)} km from the vehicle`);
  return parts.join(', ');
}

/**
 * Give every route in every option a qualified driver, without using one driver twice in an option.
 * findDriver(near, needs, excludeIds) is the database-specific query; near is the vehicle's start position.
 * shipments: the selected shipments, to work out each route's required equipment.
 */
export async function assignDrivers(result, findDriver, shipments) {
  const reqById = new Map(shipments.map((s) => [String(s._id), s.requires || []]));
  for (const option of result.options) {
    const used = [];
    for (const route of option.routes) {
      const requires = [...new Set(route.shipmentIds.flatMap((id) => reqById.get(String(id)) || []))];
      const needs = needsFor(route, requires);
      const dr = await findDriver(route.stops[0].location, needs, used);
      if (dr) {
        used.push(dr._id);
        route.driver = driverSnapshot(dr);
        option.reasons?.push(driverReason(dr, needs));
      } else {
        route.driver = null;
        option.noDriver = true;
        const what = [`a ${needs.licenceClass} licence`, ...needs.certs.map((c) => CERT_LABEL[c] || c), `${(needs.minutes / 60).toFixed(1)} h left`];
        option.reasons?.push(`No available driver for ${route.vehicle.plate} with ${what.join(', ')}`);
      }
    }
  }
  return result;
}

// Trip view: the same shape from both databases
export function tripShape({ plan, vehicle, driver, stops, manifest, pod }) {
  const byRef = new Map(manifest.map((m) => [m.ref, m]));
  const podBySeq = new Map();
  for (const e of pod) {
    if (!podBySeq.has(e.seq)) podBySeq.set(e.seq, { seq: e.seq, status: e.status, receivedBy: e.receivedBy, note: e.note, at: e.at, refs: [] });
    podBySeq.get(e.seq).refs.push(...(e.refs || [e.ref]));
  }
  return {
    _id: plan._id,
    status: plan.status,
    vehicle,
    driver,
    distanceKm: plan.distanceKm,
    durationMin: plan.durationMin,
    geometry: plan.geometry,
    stops: stops.map((st) => ({
      seq: st.seq, type: st.type, name: st.name, location: st.location, arrivalMin: st.arrivalMin,
      shipments: (st.shipmentRefs || []).map((r) => byRef.get(r)).filter(Boolean),
      pod: podBySeq.get(st.seq) || null
    }))
  };
}
