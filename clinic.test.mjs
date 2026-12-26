import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { copyFile, mkdir, readdir } from 'node:fs/promises';
import { assess, candidates, checkPlan, choose, explain, validateCases, words } from './clinic.mjs';
import { here, readJson, saveJson, workspace } from './mcp.mjs';
import { exportCase, fromEvidence, materials, readTrial } from './proof.mjs';

test('normalize plain queries before counting words and UTF-8 bytes', () => {
  assert.deepEqual(words('  Ｂ　２７\tCafe\u0301 展台 乙  '), ['B', '27', 'Café', '展台', '乙']);
  const atLimit = '灯'.repeat(170) + '27';
  assert.equal(Buffer.byteLength(atLimit), 512);
  assert.deepEqual(words(atLimit), [atLimit]);
  for (const invalid of [
    null,
    '',
    '   ',
    'a b c d e f g h i',
    atLimit + 'a',
    'red ＯＲ blue',
    'red or blue',
    '"red"',
    'red-box',
    '\u0301a',
  ]) {
    assert.throws(() => words(invalid), /Query must|plain words/);
  }
});

test('enumerate every single span exactly once, without adding or reordering words', () => {
  // 按左右端点独立生成预期集合，用重复词检查起点不同的引号不会被合并。
  for (let n = 1; n <= 8; n++) {
    const tokens = ['bin', 'A2', 'bin', 'lamp', '展台', '乙', 'rack', '27'].slice(0, n);
    const query = tokens.join(' ');
    const expected = [{ query, start: 0, width: 0 }];
    for (let left = 0; left < n; left++) {
      for (let right = left + 1; right <= n; right++) {
        const phrase = '"' + tokens.slice(left, right).join(' ') + '"';
        const edited = [...tokens.slice(0, left), phrase, ...tokens.slice(right)].join(' ');
        expected.push({ query: edited, start: left, width: right - left });
      }
    }
    expected.sort((a, b) => a.width - b.width || a.start - b.start);
    assert.deepEqual(candidates(query), expected);
  }
});

test('reject duplicate case IDs, out-of-range counts and misleading literal expectations', () => {
  const rows = Array.from({ length: 40 }, (_, i) => ({
    id: 'q-' + i,
    query: 'paper crane',
    expect: 'ivory',
  }));
  assert.deepEqual(validateCases(rows), rows);
  for (const invalid of [
    [],
    [...rows, { ...rows[0], id: 'extra' }],
    [rows[0], rows[0]],
    [null],
    [{ ...rows[0], id: 'two words' }],
  ]) {
    assert.throws(() => validateCases(invalid), /cases|unique/);
  }
  for (const expect of [null, '', '  ', ' ivory', 'ivory ', 'x'.repeat(1001)]) {
    assert.throws(() => validateCases([{ ...rows[0], expect }]), /literal/);
  }
});

// 读取发布时的原始镜像和官方回执，从镜像里的实际返回范围重算九组结果。
const data = await materials(here);
const suite = await readJson(join(here, 'cases.json'));
const bundles = await readJson(join(here, 'evidence.json'));
const report = await fromEvidence(data, suite, bundles);
const { rack, screen, booth, cover, shift, changed, partial, control } = Object.fromEntries(
  report.map((row) => [row.id, row])
);

test('the decision file covers every case, accepts either tie and never silently waives a hold', async () => {
  const plan = await readJson(join(here, 'reviewed.json'));
  assert.deepEqual(checkPlan(report, plan), []);
  assert.deepEqual(checkPlan(report, { ...plan, cover: 'matte "red cover"' }), []);
  const { changed: omitted, ...subset } = plan;
  assert.equal(omitted, null);
  assert.deepEqual(checkPlan(report, subset), ['changed']);
  assert.deepEqual(checkPlan(report, { ...plan, rack: '"studio B rack 27"', extra: null }), [
    'rack',
    'extra',
  ]);
  assert.deepEqual(checkPlan(report, { ...plan, control: null, partial: partial.query }), [
    'partial',
    'control',
  ]);
  assert.throws(() => checkPlan(report, null), /decision map/);
});

test('the explanation shows the effective terms, intended rank and the only shortest repair', () => {
  const text = explain(rack);
  assert.match(text, /rank 2\/3   terms \[studio, rack\]   lost b, 27/);
  assert.deepEqual(
    text.split('\n').filter((line) => line.startsWith('* ')),
    ['* studio "B rack 27"']
  );
  assert.doesNotMatch(explain(shift), /^\* /m);
});

test('an all-match alone conceals the change in how many raw cases pass', () => {
  for (const [id, expected] of [
    ['before', 4],
    ['after', 1],
  ]) {
    const raw = report.map((r) => r.trials[0][id]);
    assert.equal(raw.filter((t) => t.match === 'all').length, 7);
    assert.equal(raw.filter((t) => !t.issues.length).length, expected);
  }
  assert.equal(report.filter((r) => r.action === 'KEEP').length, 1);
  assert.equal(report.filter((r) => r.best.length).length, 6);
});

test('every image object has only the declared card path, line range and files scope', async () => {
  const cards = await readJson(join(here, 'cards.json'));
  for (const [edition, size] of [
    ['before', 10],
    ['after', 16],
  ]) {
    const sources = cards.filter((c) => !c.edition || c.edition === edition);
    const paths = sources.map((c) => 'cards/' + c.key + '.md');
    const { objects } = data[edition].reader.materialize();
    assert.equal(objects.length, size);
    assert.deepEqual(objects.map((o) => o.meta.path).sort(), paths.sort());
    for (const { meta } of objects) {
      assert.deepEqual(meta, { path: meta.path, scope: 'files', locator: 'lines 1-4' });
    }
  }
});

test('replay 104 bundles and recover all minimal decisions across the two pins', () => {
  assert.equal(bundles.length, 104);
  assert.deepEqual(
    report.map((r) => [r.id, r.action, ...r.best.map((i) => r.trials[i].query)]),
    [
      ['rack', 'QUOTE', 'studio "B rack 27"'],
      ['bin', 'QUOTE', 'bin "A2"'],
      ['screen', 'QUOTE', '"folding silk screen"'],
      ['booth', 'QUOTE', '"展台 乙"'],
      ['cover', 'QUOTE', '"matte red" cover', 'matte "red cover"'],
      ['shift', 'HOLD'],
      ['changed', 'HOLD'],
      ['partial', 'HOLD'],
      ['control', 'KEEP', 'paper crane'],
    ]
  );
});

test('an all-match can lose two identifiers and demote the intended card to rank two', () => {
  const { before, after } = rack.trials[0];
  for (const x of [before, after]) {
    assert.equal(x.match, 'all');
    assert.deepEqual(x.terms, ['studio', 'rack']);
    assert.deepEqual(x.lost, ['b', '27']);
  }
  assert.deepEqual(before.issues, ['dropped']);
  assert.equal(before.objects.length, 1);
  assert.equal(after.objects.length, 3);
  assert.deepEqual(after.wanted, [1]);
  const fixed = rack.trials[rack.best[0]];
  assert.deepEqual(fixed.after.objects, [after.objects[1]]);
  assert.deepEqual(fixed.before.objects, before.objects);
  assert.ok(rack.trials.filter((t) => t.width < 3).every((t) => t.after.lost.length));
});

test('opposite two-word fixes on different editions require one shared three-word fix', () => {
  const pairs = screen.trials.filter((t) => t.width === 2);
  assert.deepEqual(
    pairs.map((t) => [t.before.issues, t.after.issues]),
    [
      [[], ['ambiguous']],
      [['ambiguous'], []],
    ]
  );
  assert.equal(screen.trials[screen.best[0]].width, 3);
});

test('a unique Chinese result still fails when the plan drops the booth label', () => {
  assert.deepEqual(booth.trials[0].after.issues, ['empty', 'dropped']);
  const short = booth.trials.find((t) => t.query === '展台 "乙"').after;
  assert.deepEqual(short.wanted, [0]);
  assert.deepEqual(short.lost, ['展台']);
  assert.deepEqual(short.issues, ['dropped']);
});

test('discard longer passing spans, including every edit when the raw query works', () => {
  for (const row of [cover, control]) {
    const full = row.trials.at(-1);
    assert.deepEqual([full.before.issues, full.after.issues], [[], []]);
    assert.ok(row.best.every((i) => row.trials[i].width < full.width));
  }
  assert.deepEqual(control.best, [0]);
});

test('the same verified search can fail a different, case-sensitive expectation', async () => {
  // 只改对照组的预期文本，不改搜索词或镜像，同一批回执应当产生不同判定。
  const queries = new Set(control.trials.map((t) => t.query));
  const records = bundles.filter((b) => queries.has(b.receipt.query));
  const spec = { id: control.id, query: control.query, expect: control.expect.toUpperCase() };
  const [rerun] = await fromEvidence(data, [spec], records);
  assert.equal(rerun.action, 'HOLD');
  assert.ok(
    rerun.trials.every((t) => t.before.issues.includes('wrong') && t.after.issues.includes('wrong'))
  );
});

test('withhold a fix for ambiguous context, changed content and partial matches', () => {
  assert.ok(shift.trials.every((t) => t.after.issues.includes('ambiguous')));
  assert.ok(
    changed.trials.every((t) => t.after.objects.length === 1 && t.after.issues.includes('wrong'))
  );
  const one = partial.trials[0].after;
  assert.equal(one.objects.length, 1);
  assert.deepEqual(one.wanted, [0]);
  assert.deepEqual(one.issues, ['partial']);
  assert.deepEqual(partial.trials.at(-1).after.issues, ['empty']);
});

test('refuse to claim minimality with omitted, duplicated or reordered probes', () => {
  const [a, b, ...rest] = rack.trials;
  for (const trials of [
    [a, ...rest],
    [a, a, ...rest],
    [b, a, ...rest],
  ]) {
    assert.throws(() => choose(rack, trials), /probes/);
  }
});

test('bind the published specimen to the expected query, edition, excerpt and result limit', async () => {
  const specimen = await readJson(join(here, 'receipt.json'));
  const query = 'studio "B rack 27"';
  const { receipt, excerpts } = readTrial(data.after, 'after', query, specimen);
  assert.equal(excerpts.length, 1);
  assert.ok(excerpts[0].includes('Pull the lilac cloth.'));
  assert.throws(() => readTrial(data.after, 'after', rack.query, specimen));
  assert.throws(() => readTrial(data.after, 'before', query, specimen));
  assert.throws(() => readTrial(data.before, 'after', query, specimen));
  assert.throws(() => assess(rack, receipt, []));
  // 仅修改内存里的评估输入，确保只取第一名的结果无法用来判断唯一性。
  const single = structuredClone(receipt);
  single.queryResult.plan.limit = 1;
  assert.throws(() => assess(rack, single, excerpts), /top-one/);
});

test('require exactly one distinct receipt per edition and probe', async () => {
  const first = suite[0];
  const subset = bundles.slice(0, 2 * rack.trials.length);
  await assert.rejects(fromEvidence(data, [first], subset.slice(0, -1)), /Missing trial/);
  await assert.rejects(fromEvidence(data, [first], [...subset, subset[0]]), /Extra trial/);
  const again = { ...first, id: 'repeat' };
  await assert.rejects(fromEvidence(data, [first, again], [...subset, ...subset]), /Reused trial/);
});

test('export both ties from a custom suite with renamed local images and relative policies', async () => {
  await workspace(async (root) => {
    const base = join(root, 'new editions');
    await mkdir(base);
    const config = { pins: join(base, 'releases.json'), cases: join(root, 'inputs.json') };
    const pins = await readJson(join(here, 'pins.json'));
    for (const [id, pin] of Object.entries(pins)) {
      pin.image = 'volume ' + id + '.v5';
      await copyFile(join(here, id + '.v5'), join(base, pin.image));
    }
    await copyFile(join(here, 'policy.json'), join(base, 'policy.json'));
    await saveJson(config.pins, pins);
    await saveJson(config.cases, [{ id: 'sample', query: cover.query, expect: cover.expect }]);
    const out = join(root, 'proof');
    const { proofs } = await workspace((dir) => exportCase(dir, 'sample', config, out));
    assert.deepEqual(proofs, await readJson(join(out, 'results.json')));
    assert.equal(proofs.length, 4);
    for (const p of proofs) {
      const bundle = await readJson(join(out, p.file));
      const { receipt, excerpts } = readTrial(data[p.edition], p.edition, p.query, bundle);
      assert.equal(receipt.receiptId, p.verify.receiptId);
      assert.equal(p.cite.pack.stateRoot, pins[p.edition].stateRoot);
      assert.ok(excerpts[0].includes(cover.expect));
    }
  });
});

test('a live HOLD leaves the output location untouched', async () => {
  await workspace(async (root) => {
    const result = await workspace((dir) => exportCase(dir, 'changed', {}, join(root, 'proof')));
    assert.equal(result.report[0].action, 'HOLD');
    assert.deepEqual(result.proofs, []);
    assert.deepEqual(await readdir(root), []);
  });
});
