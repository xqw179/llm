import test from 'node:test';
import assert from 'node:assert/strict';
import { series, topModels, distribution } from '../ui/src/components/overview/dashboard.js';

test('UTC daily totals respect the boundary and gaps', () => {
  const points = series([{date:'2026-12-31', calls:4, input_tokens:9, output_tokens:6, cost_usd:0.3},
    {date:'2026-12-30', calls:6}], Date.parse('2027-01-02T00:00:00Z'), 3);
  assert.deepEqual(points[0], {date:'2026-12-31', calls:4, tokens:15, cost:0.3});
  assert.deepEqual(points.map(p => p.calls), [4,0,0]);
});
test('rank groups across providers before limiting to five', () => {
  const groups = [2,5,4,3,2,1].map((calls, model) => ({calls,model}));
  assert.deepEqual(topModels([...groups,{model:0,calls:4}]), [[0,6],[1,5],[2,4],[3,3],[4,2]]);
});
test('each upstream is counted once, disabled takes precedence', () => {
  const data = {provider_status:[1,2,3,4].map(id => ({id,enabled:id!==4})),
    healthy_routes:[{targets:[{provider_id:1},{provider_id:4}]}]};
  assert.deepEqual(distribution(data,[1,2].map(provider_id => ({provider_id,available:false}))),[1,1,1,1]);
});
