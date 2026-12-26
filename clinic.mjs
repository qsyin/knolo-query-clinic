import { readJson, mounted, here, workspace } from './mcp.mjs';
import { editions } from './pack.mjs';
import { join, dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import assert from 'node:assert/strict';

export const limit = 8;

/** 将待测文本 input 规范化为词序列。只接受无操作符的普通查询，避免改写已有表达式。 */
export function words(input) {
  if (typeof input !== 'string') throw new Error('Query must be a string');
  const normalized = input.normalize('NFKC').trim();
  const parts = normalized.split(/\s+/u);
  if (
    parts.length > 8 ||
    Buffer.byteLength(normalized) > 512 ||
    parts.some((w) => !/^[\p{L}\p{N}][\p{L}\p{M}\p{N}]*$/u.test(w) || /^or$/i.test(w))
  ) {
    throw new Error(
      'Use 1–8 plain words (letters and digits only), up to 512 bytes, without OR or quotes.'
    );
  }
  return parts;
}

/** 按覆盖词数、起点顺序枚举 input 的所有单段引号方案。返回原文和每一种连续区间，右端不包含在内。 */
export function candidates(input) {
  const tokens = words(input);
  const choices = [{ query: tokens.join(' '), start: 0, width: 0 }];
  for (let width = 1; width <= tokens.length; width++) {
    for (let start = 0; start + width <= tokens.length; start++) {
      const copy = tokens.slice();
      copy[start] = '"' + copy[start];
      copy[start + width - 1] += '"';
      choices.push({ query: copy.join(' '), start, width });
    }
  }
  return choices;
}

/** 校验 suite 中的用例编号、查询和目标原文，返回校验后的数组。 */
export function validateCases(suite) {
  if (!Array.isArray(suite) || !suite.length || suite.length > 40)
    throw new Error('Expected 1–40 cases');
  const ids = new Set();
  for (const c of suite) {
    if (!c || typeof c.id !== 'string' || !/^[a-z0-9-]{1,40}$/.test(c.id) || ids.has(c.id)) {
      throw new Error('Each case needs a unique lower-case id');
    }
    ids.add(c.id);
    words(c.query);
    if (
      typeof c.expect !== 'string' ||
      !c.expect.trim() ||
      c.expect.trim() !== c.expect ||
      c.expect.length > 1000
    ) {
      throw new Error('Provide a short, non-empty literal expectation for ' + c.id);
    }
  }
  return suite;
}

/** 根据原用例 spec、查询回执 receipt 及按命中顺序取回的文本 excerpts 生成可比较的核对结果。 */
export function assess(spec, receipt, excerpts) {
  const { plan, hits, resultRoot, planRoot } = receipt.queryResult;
  const terms = plan.textQuery.terms;
  assert.equal(plan.limit, limit, 'A top-one request cannot establish uniqueness');
  assert.equal(receipt.hitCount, excerpts.length);
  assert.deepEqual(
    receipt.authorization.allowedHits.map((h) => h.objectId),
    hits.map((h) => h.objectId)
  );
  assert.equal(hits.length, excerpts.length);
  assert.equal(receipt.match, excerpts.length ? plan.textQuery.mode : 'none');
  const covered = new Set(terms.flatMap((t) => t.text.split(' ')));
  const lost = [...new Set(words(spec.query).map((t) => t.toLowerCase()))].filter(
    (w) => !covered.has(w)
  );
  const wanted = excerpts.flatMap((text, i) => (text.includes(spec.expect) ? [i] : []));
  // 判据相互独立。命中第一条、完整性校验成功、实际采用的词全部匹配，都不能单独判定通过。
  const issues = [];
  if (!hits.length) issues.push('empty');
  else if (receipt.match !== 'all') issues.push('partial');
  if (hits.length > 1) issues.push('ambiguous');
  if (lost.length) issues.push('dropped');
  if (hits.length && !wanted.length) issues.push('wrong');
  return {
    terms: terms.map((t) => (t.phrase ? '"' + t.text + '"' : t.text)),
    match: receipt.match,
    lost,
    issues,
    wanted,
    objects: hits.map((h) => h.objectId),
    planRoot,
    resultRoot,
  };
}

/** 汇总 spec 对应的全部试验 trials，返回原样采用、改写或等待补充信息，平局时保留全部最短方案。 */
export function choose(spec, trials) {
  const list = candidates(spec.query);
  assert.deepEqual(
    trials.map((t) => t.query),
    list.map((t) => t.query),
    'Missing, reordered or extra probes'
  );
  const good = trials.flatMap((t, i) => (editions.every((id) => t[id].issues.length === 0) ? [i] : []));
  const best = good.length ? good.filter((i) => list[i].width === list[good[0]].width) : [];
  const action = !best.length ? 'HOLD' : best[0] === 0 ? 'KEEP' : 'QUOTE';
  return { ...spec, action, best, trials: trials.map((t, i) => ({ ...t, ...list[i] })) };
}

/** 读取一个版本 edition 的一次实际 MCP 查询。ctx 是当前会话，query 为不含预期答案的候选文本，返回回执和原文。 */
async function observe(ctx, edition, query) {
  const result = await ctx.call('knolo_search', { query, imageIds: [edition], limit });
  assert.equal(result.receipts.length, 1);
  const summary = result.receipts[0];
  assert.equal(summary.imageId, edition);
  assert.match(summary.receiptId, /^qr_[a-f0-9]+$/);
  const receipt = await readJson(join(ctx.audit, summary.receiptId + '.json'));
  assert.equal(receipt.receiptId, summary.receiptId);
  assert.equal(receipt.stateRoot, ctx.pins[edition].stateRoot);
  assert.equal(receipt.byteSha256, ctx.pins[edition].sha256);
  assert.equal(receipt.authorization.decision, 'allow');
  assert.equal(receipt.stateRoot, summary.stateRoot);
  assert.equal(receipt.match, summary.match);
  assert.equal(receipt.query, query);
  assert.equal(receipt.imageId, edition);
  assert.equal(receipt.queryResult.planRoot, summary.planRoot);
  assert.equal(receipt.queryResult.resultRoot, summary.resultRoot);
  assert.deepEqual(
    result.hits.map(({ objectId, start, end }) => ({ objectId, start, end })),
    receipt.returned
  );
  assert.deepEqual(
    result.hits.map((h) => h.objectId),
    receipt.queryResult.hits.map((h) => h.objectId)
  );
  const excerpts = [];
  for (const hit of result.hits) {
    assert.equal(hit.imageId, edition);
    assert.equal(hit.receiptId, receipt.receiptId);
    assert.equal(hit.stateRoot, receipt.stateRoot);
    const { objectId, stateRoot, imageId, start, end } = hit;
    const got = await ctx.call('knolo_get', { objectId, stateRoot, imageId, start, end });
    assert.equal(got.objectId, objectId);
    assert.equal(got.stateRoot, stateRoot);
    assert.equal(got.content, hit.excerpt);
    excerpts.push(got.content);
  }
  return { receipt, excerpts };
}

/** 遍历 suite 中的全部候选。在两个版本上分别调用 lookup，返回可复算的完整选择记录。 */
export async function evaluate(suite, lookup) {
  const report = [];
  for (const spec of validateCases(suite)) {
    const trials = [];
    for (const { query } of candidates(spec.query)) {
      const trial = { query };
      for (const edition of editions) {
        const { receipt, excerpts } = await lookup(edition, query);
        assert.equal(receipt.query, query, 'Receipt does not belong to this query');
        assert.equal(receipt.imageId, edition, 'Receipt does not belong to this edition');
        trial[edition] = assess(spec, receipt, excerpts);
      }
      trials.push(trial);
    }
    report.push(choose(spec, trials));
  }
  return report;
}

/** 在临时空间 dir 挂载 base 中由 pins 固定的镜像，测试 suite。可选 capture 回调接收每份原始回执。返回评估记录。 */
export async function run(dir, base, pins, suite, capture) {
  validateCases(suite);
  return mounted(dir, base, pins, async (ctx) =>
    evaluate(suite, async (edition, query) => {
      const observation = await observe(ctx, edition, query);
      if (capture) await capture(ctx, observation.receipt);
      return observation;
    })
  );
}

/** 将结果 report 汇总成可读的终端文本，标明每个原始查询的未通过原因及最短候选。 */
export function summary(report) {
  const lines = [];
  for (const result of report) {
    const pick =
      result.best.map((i) => result.trials[i].query).join('  |  ') || 'need context or new evidence';
    const original = editions.map((id) => result.trials[0][id].issues.join('+') || 'ok');
    lines.push(result.action.padEnd(6) + result.id.padEnd(10) + original.join(' -> ') + '   ' + pick);
  }
  const count = report.reduce((n, r) => n + r.trials.length * editions.length, 0);
  lines.push(
    report.length +
      (report.length === 1 ? ' case, ' : ' cases, ') +
      count +
      ' MCP searches across two pins.'
  );
  return lines.join('\n');
}

/** 将 report 与显式选择 plan 对照，返回需要重新审阅的编号。只有显式的 null 可以保留未解决项。 */
export function checkPlan(report, plan) {
  if (!plan || Array.isArray(plan) || typeof plan !== 'object')
    throw new Error('Expected a decision map');
  const extra = new Set(Object.keys(plan));
  const changes = [];
  for (const { id, best, trials } of report) {
    const known = extra.delete(id);
    const matches = best.length ? best.some((i) => trials[i].query === plan[id]) : plan[id] === null;
    if (!known || !matches) changes.push(id);
  }
  return [...changes, ...extra];
}

/** 展开一个用例 row 的所有候选，返回标有实际词项、命中数和问题的两版对照文本。 */
export function explain(row) {
  const lines = [row.id + '   * = shortest passing choice on both pins'];
  for (const [i, trial] of row.trials.entries()) {
    lines.push((row.best.includes(i) ? '* ' : '  ') + trial.query);
    for (const id of editions) {
      const t = trial[id];
      const rank = t.wanted.map((j) => j + 1).join(',') || '–';
      const lost = t.lost.length ? '   lost ' + t.lost.join(', ') : '';
      lines.push(
        '    ' +
          id.padEnd(7) +
          (t.issues.join('+') || 'ok') +
          '   match ' +
          t.match +
          '   rank ' +
          rank +
          '/' +
          t.objects.length +
          '   terms [' +
          t.terms.join(', ') +
          ']' +
          lost
      );
    }
  }
  return lines.join('\n');
}

/** 解析参数 argv 运行本地对比并打印报告。检查模式下，偏离预期的决策返回退出码 2。 */
async function main(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      pins: { type: 'string' },
      cases: { type: 'string' },
      json: { type: 'boolean' },
      plan: { type: 'string' },
      explain: { type: 'string' },
      check: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log(
      [
        'node clinic.mjs [--pins pins.json] [--cases cases.json] [--json | --explain ID] [--check [--plan FILE]]',
        '--explain ID tests just one case and prints the plan and outcome for each probe.',
        '--check exits 2 if any raw query fails. With --plan, it exits 2 on a changed decision instead.',
        'A decision maps an ID to one shortest passing search, or null to require a hold. Errors exit 1.',
      ].join('\n')
    );
    return 0;
  }
  if (values.plan !== undefined && !values.check) throw new Error('Use --plan with --check');
  if (values.explain !== undefined && (values.json || values.check)) {
    throw new Error('Use --explain by itself or with --pins and --cases');
  }
  const path = resolve(values.pins || join(here, 'pins.json'));
  const pins = await readJson(path);
  const suite = validateCases(await readJson(values.cases || join(here, 'cases.json')));
  const selected = values.explain === undefined ? suite : suite.filter((c) => c.id === values.explain);
  if (!selected.length) throw new Error('Unknown case id');
  const plan = values.plan === undefined ? undefined : await readJson(values.plan);
  const report = await workspace((dir) => run(dir, dirname(path), pins, selected));
  const changes = !values.check
    ? []
    : plan === undefined
      ? report.filter((r) => r.action !== 'KEEP').map((r) => r.id)
      : checkPlan(report, plan);
  if (values.json)
    console.log(JSON.stringify({ pins, report, ...(values.check ? { changes } : {}) }, null, 2));
  else if (values.explain) console.log(explain(report[0]));
  else console.log(summary(report));
  if (changes.length) console.error('Review required for ' + changes.join(', '));
  return changes.length ? 2 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
