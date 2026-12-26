import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { mkdir, readFile, copyFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { openKnowledgeImageV5, verifyKnoloReceiptBundleV1 } from '@knolo/core';
import assert from 'node:assert/strict';
import { here, readJson, saveJson, invoke, workspace } from './mcp.mjs';
import { build, editions, documents, inspectImage } from './pack.mjs';
import { evaluate, run, summary, validateCases } from './clinic.mjs';

const canon = ['before.v5', 'after.v5', 'policy.json', 'pins.json'];
const proofs = ['evidence.json', 'receipt.json', 'verify.json', 'cite.json'];
const specimen = 'studio "B rack 27"';

/** 从指定目录 base 中加载演示镜像，与 cards.json 逐项核对，返回按版本索引的只读材料。 */
export async function materials(base) {
  const pins = await readJson(join(base, 'pins.json'));
  const cards = await readJson(join(here, 'cards.json'));
  const policy = await readJson(join(base, 'policy.json'));
  const data = {};
  for (const id of editions) {
    const bytes = await readFile(join(base, id + '.v5'));
    const pin = inspectImage(bytes, documents(cards, id));
    assert.deepEqual(pins[id], { image: id + '.v5', policy: 'policy.json', ...pin });
    data[id] = { bytes, pin, policy, reader: openKnowledgeImageV5(bytes) };
  }
  return data;
}

/** 将 bundle 与 edition 对应的材料 material 和请求 query 绑定，返回原始记录与实际返回的字节片段。 */
export function readTrial(material, edition, query, bundle) {
  const check = verifyKnoloReceiptBundleV1(bundle, material.bytes);
  assert.equal(check.ok, true);
  assert.equal(check.integrity, 'record-and-replay');
  assert.equal(check.decision, 'allow');
  assert.equal(check.stateRoot, material.pin.stateRoot);
  assert.equal(check.byteSha256, material.pin.sha256);
  assert.deepEqual(bundle.policy, material.policy);
  assert.deepEqual(bundle.receipt.caller, { agentId: 'reviewer', sessionId: 'public-fixture' });
  const r = bundle.receipt;
  assert.equal(r.imageId, edition);
  assert.equal(r.query, query);
  assert.deepEqual(
    r.returned.map((h) => h.objectId),
    r.authorization.allowedHits.map((h) => h.objectId)
  );
  const excerpts = r.returned.map(({ objectId, start, end }) => {
    const obj = material.reader.getObject(objectId);
    assert.equal(obj.kind, 'chunk');
    // 演示卡片都能完整放入 4096 字节，任何截段都不属于这组公开证据。
    assert.equal(start, 0);
    assert.equal(end, obj.bytes.length);
    return new TextDecoder('utf-8', { fatal: true }).decode(obj.bytes.subarray(start, end));
  });
  return { receipt: r, excerpts };
}

/** 根据 suite 中的原始问题逐一重演 bundles；data 提供两个版本的镜像。返回可复算的核对结果。 */
export async function fromEvidence(data, suite, bundles) {
  let cursor = 0;
  const seen = new Set();
  const report = await evaluate(suite, (edition, query) => {
    const bundle = bundles[cursor++];
    assert.ok(bundle, 'Missing trial at index ' + (cursor - 1));
    const item = readTrial(data[edition], edition, query, bundle);
    assert.ok(!seen.has(item.receipt.receiptId), 'Reused trial');
    seen.add(item.receipt.receiptId);
    return item;
  });
  assert.equal(cursor, bundles.length, 'Extra trial after final query');
  return report;
}

/** 在临时目录 dir 中用镜像 image 核验回执文件 receipt，返回两份官方命令解析后的原始输出。 */
function official(dir, receipt = join(dir, 'receipt.json'), image = join(dir, 'after.v5')) {
  const verify = JSON.parse(invoke(dir, 'cli', 'receipt', 'verify', receipt, '--pack', image));
  const cite = JSON.parse(invoke(dir, 'cli', 'receipt', 'cite', receipt, '--pack', image));
  assert.equal(verify.ok, true);
  assert.equal(verify.integrity, 'record-and-replay');
  assert.equal(verify.decision, 'allow');
  assert.equal(cite.version, 'knolo-verified-answer-v1');
  assert.deepEqual(cite.pack, { byteSha256: verify.byteSha256, stateRoot: verify.stateRoot });
  return { verify, cite };
}

/** 在会话 ctx 中导出刚拿到的 receipt 到 path，确认回执未变化，返回官方完整证据包。 */
async function exportBundle(ctx, receipt, path) {
  const result = JSON.parse(
    invoke(ctx.dir, 'cli', 'receipt', 'export', receipt.receiptId, '--config', ctx.config, '--out', path)
  );
  assert.equal(result.ok, true);
  const bundle = await readJson(path);
  assert.deepEqual(bundle.receipt, receipt);
  return bundle;
}

/** 在 dir 临时会话中对 id 用例复测。files 指定输入文件，destination 可选，返回每个最短方案在两版上的官方结果。 */
export async function exportCase(dir, id, files = {}, destination) {
  const path = resolve(files.pins ?? join(here, 'pins.json'));
  const base = dirname(path);
  const pins = await readJson(path);
  const cases = validateCases(await readJson(files.cases ?? join(here, 'cases.json')));
  const suite = cases.filter((c) => c.id === id);
  if (!suite.length) throw new Error('Unknown case id');
  const records = new Map();
  const report = await run(dir, base, pins, suite, (ctx, receipt) => {
    records.set(receipt.imageId + ' ' + receipt.query, { ctx, receipt });
  });
  const [row] = report;
  const proofs = [];
  // 枚举全部候选之后才知道最短方案。无解时不创建目录，平局时保留所有最短解。
  for (const i of row.best) {
    const query = row.trials[i].query;
    for (const edition of editions) {
      const { ctx, receipt } = records.get(edition + ' ' + query);
      const file = i + '-' + edition + '.json';
      const out = join(dir, file);
      await exportBundle(ctx, receipt, out);
      const { verify, cite } = official(dir, out, resolve(base, pins[edition].image));
      assert.equal(verify.receiptId, receipt.receiptId);
      assert.equal(verify.byteSha256, pins[edition].sha256);
      assert.equal(verify.stateRoot, pins[edition].stateRoot);
      proofs.push({ query, edition, file, verify, cite });
    }
  }
  if (destination && proofs.length) {
    // 导出的回执包含查询与策略，只响应明确的本地另存请求，不覆盖现有目录。
    await mkdir(destination, { mode: 0o700 });
    for (const { file } of proofs) await copyFile(join(dir, file), join(destination, file));
    await saveJson(join(destination, 'results.json'), proofs);
  }
  return { report, proofs };
}

/** 在创建的临时目录 dir 重新构建并导出全部真实回执。destination 必须是新目录，避免覆盖已发布证据。 */
async function capture(dir, destination) {
  const pins = await build(dir);
  const suite = await readJson(join(here, 'cases.json'));
  const bundles = [];
  /** 将本次会话 ctx 中的一条 receipt 交给官方导出器，保存其实际内容，无返回值。 */
  async function collect(ctx, receipt) {
    const path = join(dir, receipt.receiptId + '.bundle.json');
    const bundle = await exportBundle(ctx, receipt, path);
    bundles.push(bundle);
    if (receipt.imageId === 'after' && receipt.query === specimen) {
      await copyFile(path, join(dir, 'receipt.json'));
    }
  }
  const live = await run(dir, dir, pins, suite, collect);
  const data = await materials(dir);
  const saved = await fromEvidence(data, suite, bundles);
  assert.deepEqual(saved, live);
  const { verify, cite } = official(dir);
  await saveJson(join(dir, 'verify.json'), verify);
  await saveJson(join(dir, 'cite.json'), cite);
  await saveJson(join(dir, 'evidence.json'), bundles);
  await mkdir(destination);
  for (const f of [...canon, ...proofs]) await copyFile(join(dir, f), join(destination, f));
  console.log(summary(live));
  console.log('Exported and replayed ' + bundles.length + ' genuine bundles. Saved to ' + destination);
}

/** 将存档 base 里的资料逐件验证，dir 为临时重建目录；live 为真时再发起完整 MCP 对比。返回稳定报告。 */
export async function verifyAll(base, dir, live = false) {
  const pins = await build(dir);
  for (const name of canon) {
    const bytes = await readFile(join(base, name));
    const rebuilt = await readFile(join(dir, name));
    assert.ok(bytes.equals(rebuilt), 'Rebuild mismatch: ' + name);
  }
  for (const id of editions) {
    const basic = JSON.parse(invoke(dir, 'cli', 'verify', join(dir, pins[id].image)));
    assert.equal(basic.verified, true);
    assert.equal(basic.stateRoot, pins[id].stateRoot);
  }
  const data = await materials(base);
  const suite = await readJson(join(here, 'cases.json'));
  const bundles = await readJson(join(base, 'evidence.json'));
  const report = await fromEvidence(data, suite, bundles);
  const selected = bundles.filter((b) => b.receipt.imageId === 'after' && b.receipt.query === specimen);
  assert.equal(selected.length, 1);
  const receiptFile = join(base, 'receipt.json');
  assert.deepEqual(selected[0], await readJson(receiptFile));
  await copyFile(receiptFile, join(dir, 'receipt.json'));
  const { verify, cite } = official(dir);
  assert.deepEqual(verify, await readJson(join(base, 'verify.json')));
  assert.deepEqual(cite, await readJson(join(base, 'cite.json')));
  assert.equal(
    cite.bundleSha256,
    'sha256-' +
      createHash('sha256')
        .update(await readFile(receiptFile))
        .digest('hex')
  );
  const rack = report.find((r) => r.id === 'rack');
  assert.deepEqual(
    rack.best.map((i) => rack.trials[i].query),
    [specimen]
  );
  if (live) {
    // 时间、耗时和回执编号每次都不同，只比较计划、排名、命中对象、结果根及独立判定。
    const fresh = await run(dir, dir, pins, suite);
    assert.deepEqual(fresh, report);
  }
  return report;
}

/** 根据 args 选择验证、重新查询或另存新证据；只为显式的构建命令写持久文件，无返回值。 */
async function main(args) {
  const [cmd, out] = args;
  if (cmd === 'smoke' && args.length === 1) {
    const { report, proofs } = await workspace((dir) => exportCase(dir, 'rack'));
    assert.deepEqual(
      proofs.map((p) => p.query),
      [specimen, specimen]
    );
    const { verify, cite } = proofs.find((p) => p.edition === 'after');
    console.log(summary(report));
    console.log('Fresh knolo receipt verify\n' + JSON.stringify(verify, null, 2));
    console.log('Fresh knolo receipt cite\n' + JSON.stringify(cite, null, 2));
    return;
  }
  if (cmd === 'export') {
    const { values, positionals } = parseArgs({
      args: args.slice(1),
      allowPositionals: true,
      options: { pins: { type: 'string' }, cases: { type: 'string' } },
    });
    if (positionals.length !== 2)
      throw new Error('npm run export -- ID NEW_DIRECTORY [--pins FILE] [--cases FILE]');
    const [id, destination] = positionals;
    const { report, proofs } = await workspace((dir) =>
      exportCase(dir, id, values, resolve(destination))
    );
    console.log(summary(report));
    if (proofs.length)
      console.log('Saved ' + proofs.length + ' verified bundles and results.json in ' + destination);
    else {
      console.error('HOLD. No evidence directory written.');
      process.exitCode = 2;
    }
    return;
  }
  if (cmd === 'build' && out && args.length === 2) {
    await workspace((dir) => capture(dir, resolve(out)));
    return;
  }
  if (args.length !== 1 || !['verify', 'replay'].includes(cmd)) {
    throw new Error(
      'node proof.mjs smoke | verify | replay | build NEW_DIRECTORY | export ID NEW_DIRECTORY'
    );
  }
  const fresh = cmd === 'replay';
  const report = await workspace((dir) => verifyAll(here, dir, fresh));
  console.log(summary(report));
  console.log(
    'Both images rebuilt byte for byte. Every bundle replayed. CLI verify and cite agree with the saved outputs.'
  );
  if (fresh) console.log('Fresh MCP observations match the saved evidence.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv.slice(2));
}
