import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { here, readJson } from './mcp.mjs';
import { editions } from './pack.mjs';
import { materials, fromEvidence } from './proof.mjs';

/** 从已验证的虚构镜像构造离线视图所需的最少字段。无入参，返回两个固定版本的查询记录与卡片。 */
async function snapshot() {
  const data = await materials(here);
  const suite = await readJson(join(here, 'cases.json'));
  const bundles = await readJson(join(here, 'evidence.json'));
  // 回执与请求、版本、返回范围的绑定已在此验证。界面不重新实现引擎，也不发出实时请求。
  const report = await fromEvidence(data, suite, bundles);
  const pins = Object.fromEntries(editions.map((key) => [key, data[key].pin]));
  const cards = {};
  let index = 0;
  for (const entry of report) {
    for (const trial of entry.trials) {
      for (const key of editions) {
        const row = trial[key];
        const { receipt } = bundles[index];
        assert.equal(receipt.query, trial.query);
        assert.equal(receipt.imageId, key);
        row.index = index++;
        row.receiptId = receipt.receiptId;
        // 只展示已授权返回的虚构卡片。标题和摘要从相同对象字节中提取，排名沿用回执顺序。
        for (const id of row.objects) {
          const bytes = data[key].reader.getObject(id).bytes;
          const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
          const match = /^source: (cards\/[a-z0-9-]+\.md)\nlocator: lines 1-4\n\n# (.+)\n\n(.+)$/u.exec(
            text
          );
          assert.ok(match, 'Unrecognized fixture card');
          const [, source, heading, note] = match;
          cards[id] = { source, heading, note };
        }
      }
    }
  }
  return { report, cards, pins, count: index };
}

/** 绑定模板内单个资源的内容摘要。参数 body 是完整内联资源文本，返回浏览器策略中的内容源。 */
function sourceHash(body) {
  return "'sha256-" + createHash('sha256').update(body).digest('base64') + "'";
}

/** 将已复验的快照嵌入静态模板。无参数，返回不依赖服务器且禁止联网的完整页面。 */
async function render() {
  const page = (await readFile(join(here, 'viewer-template.html'), 'utf8')).replace(/\r\n?/g, '\n');
  const [, script] = page.match(/<script>([\s\S]*?)<\/script>/);
  const [, style] = page.match(/<style>([\s\S]*?)<\/style>/);
  // JSON 作为纯数据节点读出；转义左尖括号，保证文档内容不改变脚本标签的边界。
  const payload = JSON.stringify(await snapshot()).replaceAll('<', '\\u003c');
  return page
    .replace('__SCRIPT__', sourceHash(script))
    .replace('__STYLE__', sourceHash(style))
    .replace('__SNAPSHOT__', () => payload);
}

const args = process.argv.slice(2);
const path = join(here, 'review.html');
if (args.length === 0) {
  await writeFile(path, await render(), 'utf8');
  console.log('Wrote review.html from verified fixture receipts.');
} else if (args.length === 1 && args[0] === '--check') {
  assert.ok(
    (await readFile(path, 'utf8')) === (await render()),
    'Stale review.html. Run node viewer.mjs'
  );
  console.log('review.html matches the verified fixture receipts and template.');
} else {
  throw new Error('Usage: node viewer.mjs [--check]');
}
