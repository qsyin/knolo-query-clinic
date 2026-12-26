import { spawn, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtemp, readFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

export const here = fileURLToPath(new URL('.', import.meta.url));
const bin = {
  box: join(here, 'node_modules/@knolo/box/bin/knolo-box.mjs'),
  cli: join(here, 'node_modules/@knolo/cli/bin/knolo.mjs'),
  mcp: join(here, 'node_modules/@knolo/mcp/bin/knolo-mcp.mjs'),
};

/** 从 path 指定的 UTF-8 文件中读取 JSON，返回解析结果。 */
export async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

/** 把对象 value 以统一的换行和缩进写到 path，返回文件写入任务。 */
export function saveJson(path, value) {
  return writeFile(path, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

/** 在一次性目录运行 task，将目录路径传给回调并返回其结果，只清理本次创建的目录。 */
export async function workspace(task) {
  const dir = await mkdtemp(join(tmpdir(), 'query-clinic-'));
  try {
    return await task(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** 使用 dir 作为临时家目录和工作目录，返回隔离用户环境的子进程配置。 */
function isolated(dir) {
  const env = { HOME: dir, USERPROFILE: dir, TMPDIR: dir, TEMP: dir, TMP: dir, LANG: 'C.UTF-8' };
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot;
  return { cwd: dir, env, windowsHide: true };
}

/** 在 dir 中用固定的本地入口 tool 执行参数 args，返回标准输出。所有参数直接传给进程。 */
export function invoke(dir, tool, ...args) {
  return execFileSync(process.execPath, [bin[tool], ...args], {
    ...isolated(dir),
    encoding: 'utf8',
    timeout: 30_000,
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
  });
}

/** 启动本地 MCP 子进程。dir 是隔离目录，config 是只读挂载文件，返回请求与关闭方法。 */
function connect(dir, config) {
  const child = spawn(process.execPath, [bin.mcp, '--config', config], {
    ...isolated(dir),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const stream = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let seq = 0,
    pending,
    ended = false,
    reason = '';
  // 单独监听错误并等待关闭，避免启动失败时产生无人接收的拒绝。
  const closed = new Promise((resolve) => child.once('close', resolve));

  /** 遇到服务异常时用 error 拒绝未完成请求，防止把不可用误判为零命中，无返回值。 */
  function fail(error) {
    ended = true;
    pending?.reject(error);
  }

  child.stderr.setEncoding('utf8').on('data', (data) => {
    reason = (reason + data).slice(-500);
  });
  child.on('error', fail);
  child.stdin.on('error', fail);
  child.on('close', (code) => fail(new Error('MCP closed (' + code + ') ' + reason)));
  stream.on('line', (line) => {
    try {
      const answer = JSON.parse(line);
      if (answer.id === undefined) return;
      if (!pending || answer.id !== pending.id) throw new Error('Unexpected MCP response id');
      if (answer.error) pending.reject(new Error(answer.error.message));
      else pending.resolve(answer.result);
    } catch (err) {
      fail(err);
    }
  });

  /** 发送方法 method 和参数 params，串行等待相同编号的响应，返回响应结果。 */
  async function request(method, params) {
    if (ended || pending) throw new Error('MCP unavailable or busy');
    const id = ++seq;
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        pending = { id, resolve, reject };
        timer = setTimeout(() => reject(new Error('MCP timeout: ' + method)), 15_000);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    } finally {
      clearTimeout(timer);
      pending = undefined;
    }
  }

  /** 完成标准协议握手，返回服务定义；后续调用均使用标准输入输出。 */
  async function start() {
    const hello = await request('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'query-clinic', version: '1.0.0' },
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    return hello.serverInfo;
  }

  /** 调用名称为 name 的工具，args 是该工具的参数，返回结构化结果，工具错误直接抛出。 */
  async function call(name, args) {
    const result = await request('tools/call', { name, arguments: args });
    if (result.isError) throw new Error(name + ': ' + result.content[0].text);
    return result.structuredContent ?? JSON.parse(result.content[0].text);
  }

  /** 关闭输入流并等待进程退出，只有超时时才终止本次启动的子进程，无返回值。 */
  async function stop() {
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 2000);
    try {
      await closed;
    } finally {
      clearTimeout(timer);
      stream.close();
    }
  }
  return { start, call, stop };
}

/** 按 pins 固定的两个版本在 dir 内挂载，base 用于解析相对路径。返回 task 在临时会话中运行的结果。 */
export async function mounted(dir, base, pins, task) {
  const audit = join(dir, 'audit');
  const config = join(dir, 'knolo-mcp.json');
  await mkdir(audit);
  for (const id of ['before', 'after']) {
    const pin = pins[id];
    if (!pin || !/^[0-9a-f]{64}$/.test(pin.sha256) || !/^sha256-[0-9a-f]{64}$/.test(pin.stateRoot)) {
      throw new Error('Missing or malformed pin for ' + id);
    }
    invoke(
      dir,
      'cli',
      'mount',
      'add',
      'sha256:' + pin.sha256,
      '--path',
      resolve(base, pin.image),
      '--policy',
      resolve(base, pin.policy),
      '--config',
      config,
      '--id',
      id,
      '--agent',
      'reviewer',
      '--audit-dir',
      audit
    );
  }
  const cfg = await readJson(config);
  assert.equal(cfg.mounts.length, 2);
  for (const m of cfg.mounts) {
    assert.equal(m.stateRoot, pins[m.id].stateRoot);
    assert.equal(m.sha256, pins[m.id].sha256);
  }
  // 只使用刚生成的固定挂载。需要至少两个返回位置才能识别歧义。
  assert.equal(cfg.autoRebuild, undefined);
  await saveJson(config, {
    ...cfg,
    agentId: 'reviewer',
    sessionId: 'public-fixture',
    maxHits: 8,
    maxExcerptBytes: 4096,
  });
  const client = connect(dir, config);
  try {
    await client.start();
    const { mounts } = await client.call('knolo_status', {});
    const { results } = await client.call('knolo_verify', {});
    for (const id of ['before', 'after']) {
      assert.ok(
        mounts.some(
          (m) => m.imageId === id && m.status === 'ready' && m.stateRoot === pins[id].stateRoot
        )
      );
      assert.ok(
        results.some(
          (r) =>
            r.imageId === id &&
            r.valid &&
            r.byteSha256 === pins[id].sha256 &&
            r.stateRoot === pins[id].stateRoot
        )
      );
    }
    return await task({ call: client.call, audit, config, dir, pins });
  } finally {
    await client.stop();
  }
}
