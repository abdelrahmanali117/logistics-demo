import { test } from 'node:test';
import assert from 'node:assert/strict';
import { vehicles as seedVehicles, buildShipments } from '../src/seedData.js';
import { solveStraightLine, buildVroomRequest, decodePolyline } from '../src/routing.js';
import { suggest, totalsOf } from '../src/planner.js';

const vehicles = seedVehicles.map((v, i) => ({ ...v, _id: `v${i}` }));
const shipments = buildShipments(30).map((s, i) => ({ ...s, _id: `s${i}` }));
const available = vehicles.filter((v) => v.status === 'available');
const solve = async (vs, ss) => solveStraightLine(vs, ss);

const fittingFor = (sel) => {
  const t = totalsOf(sel);
  return available.filter((v) => v.capacity.weightKg >= t.weightKg && v.capacity.volumeM3 >= t.volumeM3 && t.requires.every((r) => v.features.includes(r)));
};

test('polyline decoding (Google reference example)', () => {
  const pts = decodePolyline('_p~iF~ps|U_ulLnnqC_mqNvxq`@');
  assert.deepEqual(pts, [[-120.2, 38.5], [-120.95, 40.7], [-126.453, 43.252]]);
});

test('VROOM request: capacities, amounts, skills', () => {
  const sel = shipments.filter((s) => s.requires.includes('refrigerated')).slice(0, 2);
  const req = buildVroomRequest([vehicles[4], vehicles[1]], sel);
  assert.deepEqual(req.vehicles[0].capacity, [3000, 16000]);
  assert.equal(req.vehicles[0].skills.length, 1);   // reefer has the skill
  assert.equal(req.vehicles[1].skills.length, 0);   // van does not
  assert.equal(req.shipments.length, 2);
  assert.ok(req.shipments.every((s) => s.skills.length === 1 && s.pickup.id === s.delivery.id));
});

test('single-vehicle suggestion ranks fitting vehicles by cost, pickups before drops', async () => {
  const sel = shipments.filter((s) => !s.requires.length).slice(0, 3);
  const out = await suggest({ shipments: sel, fitting: fittingFor(sel), available, solve });
  assert.equal(out.mode, 'single');
  assert.ok(out.options.length >= 1);
  for (let i = 1; i < out.options.length; i++) assert.ok(out.options[i].costAED >= out.options[i - 1].costAED);
  const r = out.options[0].routes[0];
  assert.equal(r.stops[0].type, 'start');
  for (const ref of r.shipmentRefs) {
    const p = r.stops.findIndex((s) => s.type === 'pickup' && s.shipmentRefs.includes(ref));
    const d = r.stops.findIndex((s) => s.type === 'drop' && s.shipmentRefs.includes(ref));
    assert.ok(p > 0 && d > p, `${ref} picked up before drop`);
  }
  assert.ok(r.utilization.weightPct <= 100);
  assert.ok(r.geometry.coordinates.length >= 2);
});

test('refrigerated shipments only go to the reefer', async () => {
  const sel = shipments.filter((s) => s.requires.includes('refrigerated')).slice(0, 2);
  assert.ok(sel.length > 0);
  const out = await suggest({ shipments: sel, fitting: fittingFor(sel), available, solve });
  assert.ok(out.options.every((o) => o.routes[0].vehicle.features.includes('refrigerated')));
});

test('too heavy for one vehicle -> split mode', async () => {
  const sel = shipments.filter((s) => !s.requires.length);
  assert.equal(fittingFor(sel).length, 0);
  const out = await suggest({ shipments: sel, fitting: [], available, solve });
  assert.equal(out.mode, 'split');
  const routes = out.options[0].routes;
  assert.ok(routes.length > 1);
  for (const r of routes) assert.ok(r.load.weightKg <= r.vehicle.capacity.weightKg + 1e-6);
  const placed = routes.flatMap((r) => r.shipmentRefs).length + out.unassignedRefs.length;
  assert.equal(placed, sel.length);
});
