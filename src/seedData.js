import { consigneeAr, placeAr, goodsFor } from './searchData.js';

// Demo seed data for Dubai / Northern Emirates. Coordinates are [lng, lat] (GeoJSON order).
// All names are fictional except public place/area names.

const pt = (lng, lat) => ({ type: 'Point', coordinates: [lng, lat] });

export const collectionPoints = [
  { code: 'JAFZA', name: 'Jebel Ali Free Zone Hub', area: 'Jebel Ali', location: pt(55.0606, 25.0118) },
  { code: 'ALQZ', name: 'Al Quoz Industrial 3 Depot', area: 'Al Quoz', location: pt(55.2280, 25.1360) },
  { code: 'DIP', name: 'Dubai Investments Park Yard', area: 'DIP', location: pt(55.1600, 24.9850) },
  { code: 'DWC', name: 'Dubai South Logistics District', area: 'Dubai South', location: pt(55.1590, 24.8960) },
  { code: 'QUS', name: 'Al Qusais Industrial Depot', area: 'Al Qusais', location: pt(55.3880, 25.2860) },
  { code: 'RAK', name: 'Ras Al Khor Cold Store', area: 'Ras Al Khor', location: pt(55.3550, 25.1900) }
];

export const destinations = [
  { name: 'Dubai Marina', location: pt(55.1400, 25.0800) },
  { name: 'Downtown Dubai', location: pt(55.2744, 25.1972) },
  { name: 'Business Bay', location: pt(55.2620, 25.1850) },
  { name: 'DIFC', location: pt(55.2800, 25.2130) },
  { name: 'Deira City Centre', location: pt(55.3300, 25.2530) },
  { name: 'Dubai Silicon Oasis', location: pt(55.3800, 25.1180) },
  { name: 'Arabian Ranches', location: pt(55.2700, 25.0550) },
  { name: 'Mirdif', location: pt(55.4200, 25.2200) },
  { name: 'Jumeirah Lakes Towers', location: pt(55.1420, 25.0700) },
  { name: 'Palm Jumeirah', location: pt(55.1380, 25.1124) },
  { name: 'Al Barsha', location: pt(55.2000, 25.1100) },
  { name: 'Jumeirah 1', location: pt(55.2600, 25.2200) },
  { name: 'Motor City', location: pt(55.2350, 25.0450) },
  { name: 'Dubai Hills', location: pt(55.2450, 25.1050) },
  { name: 'Al Nahda, Sharjah', location: pt(55.3700, 25.3000) },
  { name: 'International City', location: pt(55.4100, 25.1650) }
];

// capacity.volumeM3 in cubic metres, costPerKm in AED (illustrative)
export const vehicles = [
  { plate: 'DXB-M 4471', name: 'Express Bike', type: 'motorbike', capacity: { weightKg: 30, volumeM3: 0.08 }, costPerKm: 0.3, features: [], status: 'available', location: pt(55.2050, 25.1520) },
  { plate: 'DXB-K 2310', name: 'City Van', type: 'van', capacity: { weightKg: 900, volumeM3: 6 }, costPerKm: 0.9, features: [], status: 'available', location: pt(55.2520, 25.1180) },
  { plate: 'DXB-K 8802', name: 'Long-wheelbase Van', type: 'van', capacity: { weightKg: 1300, volumeM3: 10 }, costPerKm: 1.1, features: [], status: 'available', location: pt(55.3600, 25.2700) },
  { plate: 'DXB-T 1187', name: '3-ton Box Truck', type: 'light_truck', capacity: { weightKg: 3000, volumeM3: 18 }, costPerKm: 1.6, features: ['tail_lift'], status: 'available', location: pt(55.1850, 24.9700) },
  { plate: 'DXB-T 5530', name: '3-ton Reefer', type: 'light_truck', capacity: { weightKg: 3000, volumeM3: 16 }, costPerKm: 1.9, features: ['refrigerated'], status: 'available', location: pt(55.3300, 25.1750) },
  { plate: 'DXB-H 7012', name: '7-ton Truck', type: 'medium_truck', capacity: { weightKg: 7000, volumeM3: 35 }, costPerKm: 2.4, features: ['tail_lift'], status: 'available', location: pt(55.0900, 25.0350) },
  { plate: 'DXB-H 3398', name: '10-ton Truck', type: 'heavy_truck', capacity: { weightKg: 10000, volumeM3: 45 }, costPerKm: 3.0, features: [], status: 'available', location: pt(55.1850, 24.9100) },
  { plate: 'DXB-X 6620', name: '40ft Trailer', type: 'trailer', capacity: { weightKg: 24000, volumeM3: 80 }, costPerKm: 4.2, features: [], status: 'maintenance', location: pt(55.0450, 24.9900) }
];

const consignees = [
  'Marina Home Living', 'Oasis Pharmacy', 'Gulf Electronics', 'Desert Bloom Florist', 'Al Noor Supermarket',
  'Skyline Office Supplies', 'Palm Café Group', 'Crescent Hardware', 'Falcon Sports', 'Pearl Bakery',
  'Atlas Furniture', 'Harbor Medical', 'Nomad Outdoor', 'Saffron Kitchens', 'Dune Fitness'
];

// Deterministic pseudo-random so every reset produces the same demo
function rng(seed) {
  let s = seed;
  return () => (s = (s * 16807) % 2147483647) / 2147483647;
}

export function buildShipments(count = 30) {
  const r = rng(42);
  const g = rng(7); // separate stream so adding fields never changes the existing demo data
  const out = [];
  for (let i = 0; i < count; i++) {
    const cp = collectionPoints[Math.floor(r() * collectionPoints.length)];
    const dest = destinations[Math.floor(r() * destinations.length)];
    // Mix of parcels, pallets and heavy freight
    const bucket = r();
    let weightKg, volumeM3;
    if (bucket < 0.15) { weightKg = Math.round(2 + r() * 18); volumeM3 = +(0.01 + r() * 0.04).toFixed(2); }
    else if (bucket < 0.7) { weightKg = Math.round(60 + r() * 440); volumeM3 = +(0.3 + r() * 2.2).toFixed(1); }
    else { weightKg = Math.round(600 + r() * 1900); volumeM3 = +(2 + r() * 6).toFixed(1); }
    const requiresCold = cp.code === 'RAK' && r() < 0.8;
    const consignee = consignees[Math.floor(r() * consignees.length)];
    const goods = goodsFor[consignee];
    out.push({
      ref: `SHP-${1001 + i}`,
      consignee,
      consigneeAr: consigneeAr[consignee],
      description: goods[Math.floor(g() * goods.length)],
      weightKg,
      volumeM3,
      requires: requiresCold ? ['refrigerated'] : [],
      pickup: { code: cp.code, name: cp.name, location: cp.location },
      destination: { name: dest.name, nameAr: placeAr[dest.name], location: dest.location },
      status: 'pending',
      createdAt: new Date(Date.now() - Math.floor(r() * 36) * 3600_000)
    });
  }
  return out;
}
