const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../script.js'), 'utf8');
const extract = (start, end) => source.slice(source.indexOf('  function ' + start), source.indexOf('  function ' + end));
const context = { STACK_ITEM_LIMIT: 12, clamp: (value, min, max) => Math.max(min, Math.min(max, value)) };
vm.runInNewContext(extract('planLetters(', 'ensureProSplitState(') +
  extract('planAnimationStack(', 'drawAnimationStack('), context);
const { planAnimationStack, stackPanelDigit } = context;

test('Stack animation hands off one step on rollover', () => {
  const plan = planAnimationStack({ items: [{ style: 'bar' }, { style: 'ring' }, { style: 'letters' }] }, 64_000);
  const [bar, ring, letters] = plan.panels;
  assert.equal(stackPanelDigit(bar.radix - 0.5, bar), bar.radix - 0.5);
  assert.equal(stackPanelDigit(bar.radix - 0.5, ring), 0);
  assert.equal(stackPanelDigit(bar.radix, bar), 0);
  assert.equal(stackPanelDigit(bar.radix, ring), 1);
  assert.equal(stackPanelDigit(letters.stride, ring), 0);
  assert.equal(stackPanelDigit(letters.stride, letters), 1);
  assert.equal(letters.radix, letters.letters.frames + 1);
});

test('An outer rollover advances exactly one frame inside a nested stack', () => {
  const stack = { items: [{ style: 'bar' }, { style: 'pie' }] };
  const plan = planAnimationStack({ items: [{ style: 'ring' }, { style: 'multibar', settings: { stack } }] }, 64_000);
  const [ring, nested] = plan.panels;
  const [innerBar, innerPie] = nested.nested.panels;
  assert.equal(stackPanelDigit(stackPanelDigit(ring.radix, nested), innerBar), 1);
  assert.equal(stackPanelDigit(stackPanelDigit(ring.radix, nested), innerPie), 0);
  assert.equal(stackPanelDigit(stackPanelDigit(ring.radix * innerPie.stride, nested), innerBar), 0);
  assert.equal(stackPanelDigit(stackPanelDigit(ring.radix * innerPie.stride, nested), innerPie), 1);
});
