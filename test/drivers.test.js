import { test } from 'node:test';
import assert from 'node:assert/strict';
import { needsFor, assignDrivers, tripShape, seedDrivers } from '../src/drivers.js';

const route = (type, ids, min = 60) => ({ vehicle: { type, plate: 'P' }, shipmentIds: ids, durationMin: min, stops: [{ location: { type: 'Point', coordinates: [55, 25] } }] });

test('needs: licence from vehicle type, cold chain from refrigerated loads, minutes include a buffer', () => {
  assert.deepEqual(needsFor(route('light_truck', []), ['refrigerated']), { licenceClass: 'heavy', certs: ['cold_chain'], minutes: 90 });
  assert.deepEqual(needsFor(route('van', []), []).certs, []);
});

test('assignDrivers never uses one driver twice in an option, and flags a missing driver', async () => {
  const result = { options: [{ routes: [route('van', ['a']), route('van', ['b']), route('van', ['c'])], reasons: [] }] };
  const pool = [{ _id: 1, name: 'One', minutesLeft: 600, certifications: [] }, { _id: 2, name: 'Two', minutesLeft: 600, certifications: [] }];
  await assignDrivers(result, async (_near, _needs, exclude) => pool.find((d) => !exclude.includes(d._id)) || null, [{ _id: 'a', requires: [] }, { _id: 'b', requires: [] }, { _id: 'c', requires: [] }]);
  const o = result.options[0];
  assert.deepEqual(o.routes.map((r) => r.driver?.driverId ?? null), [1, 2, null]);
  assert.equal(o.noDriver, true);
});

test('tripShape groups per-shipment proof-of-delivery rows by stop', () => {
  const t = tripShape({
    plan: { _id: 'x', status: 'active' }, vehicle: {}, driver: null,
    stops: [{ seq: 0, type: 'start', shipmentRefs: [] }, { seq: 1, type: 'drop', shipmentRefs: ['A', 'B'] }],
    manifest: [{ ref: 'A' }, { ref: 'B' }],
    pod: [{ seq: 1, ref: 'A', status: 'delivered' }, { seq: 1, ref: 'B', status: 'delivered' }]
  });
  assert.deepEqual(t.stops[1].pod.refs, ['A', 'B']);
  assert.equal(t.stops[1].shipments.length, 2);
});

test('seed has an expired cold-chain certificate and an off-duty driver for the demo', () => {
  const d = seedDrivers();
  assert.ok(d.some((x) => x.certifications.some((c) => c.type === 'cold_chain' && c.expires < new Date())));
  assert.ok(d.some((x) => x.status === 'off_duty'));
});
