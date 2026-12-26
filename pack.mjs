import { join } from 'node:path';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { checkKnowledgePublishV5, openKnowledgeImageV5 } from '@knolo/core';
import { here, readJson, saveJson, invoke } from './mcp.mjs';

export const editions = ['before', 'after'];

/** 将 cards 中属于 edition 的卡片转成独立文档，返回按文件名索引的正文。 */
export function documents(cards, edition) {
  assert.ok(editions.includes(edition));
  const docs = new Map();
  for (const card of cards) {
    assert.match(card.key, /^[a-z][a-z0-9-]{0,48}$/);
    assert.ok(card.edition === undefined || editions.includes(card.edition));
    if (card.edition && card.edition !== edition) continue;
    for (const text of [card.heading, card.note]) {
      assert.ok(
        typeof text === 'string' && text.trim() === text && text.length > 0 && !/[\r\n]/.test(text)
      );
    }
    const name = card.key + '.md';
    assert.ok(!docs.has(name), 'Duplicate card key: ' + name);
    docs.set(name, '# ' + card.heading + '\n\n' + card.note + '\n');
  }
  assert.ok(docs.size);
  return docs;
}

/** 对照来源文档 docs 校验镜像 bytes 每一块的来源及正文，返回检查通过的两个固定标识。 */
export function inspectImage(bytes, docs) {
  const scan = checkKnowledgePublishV5(bytes, { license: 'Apache-2.0' });
  assert.equal(scan.ok, true);
  assert.deepEqual(scan.overrides, []);
  assert.deepEqual(scan.findings, []);
  const image = openKnowledgeImageV5(bytes).materialize();
  const expected = new Set(
    [...docs].map(([name, body]) => 'source: cards/' + name + '\nlocator: lines 1-4\n\n' + body.trim())
  );
  assert.equal(image.objects.length, expected.size);
  for (const obj of image.objects) {
    assert.equal(obj.kind, 'chunk');
    assert.equal(obj.meta.scope, 'files');
    assert.ok(expected.delete(new TextDecoder().decode(obj.bytes)), 'Unexpected card content');
  }
  assert.equal(expected.size, 0);
  return { sha256: createHash('sha256').update(bytes).digest('hex'), stateRoot: image.stateRoot };
}

/** 在空目录 dir 中按显式清单构建两个版本，返回相对路径和固定标识，不扫描使用者主目录。 */
export async function build(dir) {
  const cards = await readJson(join(here, 'cards.json'));
  const pins = {};
  for (const edition of editions) {
    const dirName = join(dir, 'build-' + edition);
    const root = join(dirName, 'cards');
    const output = join(dirName, 'box');
    const exported = join(dirName, 'export');
    const config = join(dirName, 'config.json');
    const docs = documents(cards, edition);
    await mkdir(root, { recursive: true });
    for (const [name, text] of docs) await writeFile(join(root, name), text, 'utf8');
    // 所有范围都显式给出空根，仅开放由本次虚构卡片生成的目录。
    await saveJson(config, {
      grokHome: dirName,
      output,
      agentId: 'builder',
      agents: ['builder'],
      autoRebuild: false,
      scopes: {
        files: { roots: [root] },
        skills: { roots: [] },
        memory: { roots: [] },
        transcripts: { roots: [] },
      },
    });
    invoke(dirName, 'box', 'build', '--config', config);
    const result = JSON.parse(
      invoke(
        dirName,
        'box',
        'export',
        '--config',
        config,
        '--scope',
        'files',
        '--out',
        exported,
        '--license',
        'Apache-2.0'
      )
    );
    assert.equal(result.ok, true);
    assert.deepEqual(result.findings, []);
    assert.deepEqual(result.overrides, []);
    assert.deepEqual(
      result.images.map((i) => i.scope),
      ['files']
    );
    const exportedImage = join(exported, 'files.v5');
    const bytes = await readFile(exportedImage);
    const image = edition + '.v5';
    const policy = 'policy.json';
    const pin = inspectImage(bytes, docs);
    assert.equal(result.images[0].sha256, pin.sha256);
    assert.equal(result.images[0].stateRoot, pin.stateRoot);
    await copyFile(exportedImage, join(dir, image));
    const sourcePolicy = join(output, policy);
    if (edition === 'before') await copyFile(sourcePolicy, join(dir, policy));
    else assert.deepEqual(await readJson(sourcePolicy), await readJson(join(dir, policy)));
    pins[edition] = { image, policy, ...pin };
  }
  await saveJson(join(dir, 'pins.json'), pins);
  return pins;
}
