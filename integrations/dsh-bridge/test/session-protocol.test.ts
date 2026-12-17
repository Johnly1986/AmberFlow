/**
 * 会话协议桥面回归：共享向量（生成物内嵌实现）+ 桥公开拒绝 reason/附加键字节。
 *
 * 纯离线（fake-engine 子进程，无浏览器/网络）；真实 `SessionManager.handle` 路径。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { handleSessionTool, SessionManager, type SessionToolArgs } from '../src/session.ts'
import type { BridgeOptions } from '../src/bridge.ts'
import {
  BRIDGE_SESSION_PROTOCOL_VECTORS,
  BRIDGE_SESSION_TOOL_PARAMETERS,
  readBridgeCall,
} from '../src/session-protocol.generated.ts'
import { renderSessionResult } from '../src/index.ts'

const FAKE = path.join(import.meta.dirname, 'fake-engine.cjs')

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

const bridge = {
  repoPath: '/tmp', nodeBin: process.execPath, timeoutMs: 60_000, allowDangerous: false,
  toolPrefix: 'amberflow', envMode: 'inherit', forwardEnv: [],
  decisionModel: { endpoint: '', apiKey: '', model: '' },
  headful: false, appsEnv: {},
} as unknown as BridgeOptions

/** 起一个挂 fake-engine 的桥管理器，完成 open 后把控制权交给断言体（用完 dispose）。 */
async function withFakeScenario(
  scenario: Record<string, unknown>,
  managerOptions: { watchdogMs?: number },
  body: (manager: SessionManager, sid: string) => Promise<void>,
): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-protocol-test-'))
  const scenarioPath = path.join(dir, 'scenario.json')
  fs.writeFileSync(scenarioPath, JSON.stringify({
    autoOpen: { ok: true, url: 'http://fixture.local/page', hosts: ['fixture.local'] },
    ...scenario,
  }))
  const manager = new SessionManager({
    bridge,
    evidenceRoot: path.join(dir, 'evidence'),
    ...managerOptions,
    env: { AF_FAKE_SCENARIO: scenarioPath, AF_FAKE_TRACE: path.join(dir, 'fake-trace.log') },
    spawnArgv: () => [process.execPath, FAKE],
  })
  try {
    const open = await handleSessionTool({ op: 'open', url: 'http://fixture.local/page' }, manager)
    assert.equal(open.ok, true, `open must succeed: ${JSON.stringify(open)}`)
    await body(manager, String(open.session_id))
  } finally {
    await manager.dispose()
  }
  assert.equal(manager.liveChildCount(), 0)
}

test('共享向量：生成物 readBridgeCall 逐条等于期望', () => {
  const vectors = (BRIDGE_SESSION_PROTOCOL_VECTORS as Array<Record<string, unknown>>)
    .filter((v) => v['face'] === 'bridge')
  assert.ok(vectors.length > 0, 'must contain bridge vectors')
  for (const vector of vectors) {
    const got = readBridgeCall(vector['input'], vector['context'] as { deploymentHeadful?: boolean } | undefined)
    assert.ok(sameJson(got, vector['expect']), `${String(vector['id'])}: ${JSON.stringify(got)}`)
  }
})

test('amberflow_session 54 参 schema：生成物与冻结快照/键集一致', () => {
  const snapshot = JSON.parse(
    fs.readFileSync(path.join(import.meta.dirname, 'session-tool-parameters.snapshot.json'), 'utf8'),
  ) as Record<string, unknown>
  assert.equal(Object.keys(snapshot).length, 54, 'snapshot must hold the frozen 54-param schema')
  assert.deepEqual(Object.keys(BRIDGE_SESSION_TOOL_PARAMETERS), Object.keys(snapshot))
  assert.deepEqual(BRIDGE_SESSION_TOOL_PARAMETERS, snapshot)
})

test('renderSessionResult：统一错误对象渲染 field/allowed/details.problems/details.needs_value 且有界', () => {
  const opText = renderSessionResult({
    ok: false, op: 'act', session_id: 's-1', code: 'config_error',
    reason: 'act.op must be one of click | check (got "x")', field: 'act.op', allowed: ['click', 'check'],
  })
  assert.ok(opText.includes('\nfield: act.op'), opText)
  assert.ok(opText.includes('\nallowed: click | check'), opText)
  const allowedLine = opText.split('\n').find((line) => line.startsWith('allowed: ')) ?? ''
  assert.ok(allowedLine.length - 'allowed: '.length <= 200)
  const truncatedText = renderSessionResult({
    ok: false, op: 'x', session_id: 's-1', code: 'config_error', reason: 'why', field: 'f',
    details: { allowed_truncated: true },
    allowed: Array.from({ length: 40 }, (_, i) => `option-${i}`),
  })
  const truncatedLine = truncatedText.split('\n').find((line) => line.startsWith('allowed: ')) ?? ''
  assert.ok(truncatedLine.length - 'allowed: '.length <= 200, 'allowed line still <=200 when truncated')
  assert.ok(truncatedText.includes('\nallowed_truncated: true'), 'truncated allowed must be visibly marked')
  const problemsText = renderSessionResult({
    ok: false, op: 'extract', session_id: 's-1', code: 'config_error',
    reason: 'fields closed set', field: 'extract.fields',
    details: { problems: ['signal: bad', { field: 'a', kind: 'unknown_attr', raw: '@bogus' }] },
  })
  assert.ok(problemsText.includes('\nproblems:\n  - signal: bad\n  - a: unknown_attr @bogus'), problemsText)
  const needsText = renderSessionResult({
    ok: false, op: 'act', session_id: 's-1', code: 'needs_value',
    reason: "act op 'fill' needs a value", field: 'act.value',
    details: { needs_value: { op: 'fill', target: '#a', executed: false } },
  })
  assert.ok(needsText.includes('\nneeds_value: op=fill target="#a" executed=false'), needsText)
  const longText = renderSessionResult({
    ok: false, op: 'x', code: 'config_error', reason: 'why',
    allowed: Array.from({ length: 50 }, (_, i) => `item-${i}`),
  })
  const longLine = longText.split('\n').find((line) => line.startsWith('allowed: ')) ?? ''
  assert.ok(longLine.length - 'allowed: '.length <= 200, 'rendered allowed must be bounded to 200 chars')
})

test('桥公开拒绝：统一错误对象 op/idle/timeout/session_id（不 spawn）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-protocol-test-'))
  const manager = new SessionManager({ bridge, evidenceRoot: path.join(dir, 'evidence') })
  try {
    const unknown = await handleSessionTool({ op: 'frobnicate' } as SessionToolArgs, manager)
    assert.deepEqual(unknown, {
      ok: false,
      op: 'frobnicate',
      code: 'config_error',
      reason: "op must be one of open | goto | observe | explore | act | read | extract | signal | wait_for | snapshot | tab | drive | drive_command | drive_status | drive_close | close | list (got \"frobnicate\")",
      field: 'op',
      allowed: ['open', 'goto', 'observe', 'explore', 'act', 'read', 'extract', 'signal', 'wait_for', 'snapshot', 'tab', 'drive', 'drive_command', 'drive_status', 'drive_close', 'close', 'list'],
    })
    const idle = await handleSessionTool({ op: 'list', idle_timeout_ms: 1 } as SessionToolArgs, manager)
    assert.deepEqual(idle, {
      ok: false,
      op: 'list',
      code: 'config_error',
      reason: 'idle_timeout_ms is open-only; op "list" does not accept it',
      field: 'idle_timeout_ms',
    })
    const timeout = await handleSessionTool({ op: 'observe', timeout_ms: 1 } as SessionToolArgs, manager)
    assert.deepEqual(timeout, {
      ok: false,
      op: 'observe',
      code: 'config_error',
      reason: 'timeout_ms is only accepted by wait_for (poll window); op "observe" waits for a result or a real engine failure',
      field: 'timeout_ms',
      details: { removed_param: 'timeout_ms' },
    })
    const sid = await handleSessionTool({ op: 'observe' } as SessionToolArgs, manager)
    assert.deepEqual(sid, {
      ok: false,
      op: 'observe',
      code: 'config_error',
      reason: "op 'observe' needs session_id (open returns one)",
      field: 'session_id',
      sessions: [],
    })
    // 旧顺序：会话查找先于 op 字段校验；信封/全局规则先于会话查找。
    const missingSessionBadField = await handleSessionTool(
      { op: 'goto', session_id: 'nope', url: '' } as SessionToolArgs, manager,
    )
    assert.deepEqual(missingSessionBadField, {
      ok: false,
      op: 'goto',
      code: 'session_not_found',
      reason: 'no live session "nope"',
      sessions: [],
    })
    const missingSidBadField = await handleSessionTool({ op: 'goto', url: '' } as SessionToolArgs, manager)
    assert.deepEqual(missingSidBadField, {
      ok: false,
      op: 'goto',
      code: 'config_error',
      reason: "op 'goto' needs session_id (open returns one)",
      field: 'session_id',
      sessions: [],
    })
    const idleBeforeField = await handleSessionTool(
      { op: 'goto', session_id: 'nope', url: '', idle_timeout_ms: 1 } as SessionToolArgs, manager,
    )
    assert.deepEqual(idleBeforeField, {
      ok: false,
      op: 'goto',
      code: 'config_error',
      reason: 'idle_timeout_ms is open-only; op "goto" does not accept it',
      field: 'idle_timeout_ms',
    })
    const timeoutBeforeField = await handleSessionTool(
      { op: 'goto', session_id: 'nope', url: '', timeout_ms: 1 } as SessionToolArgs, manager,
    )
    assert.deepEqual(timeoutBeforeField, {
      ok: false,
      op: 'goto',
      code: 'config_error',
      reason: 'timeout_ms is only accepted by wait_for (poll window); op "goto" waits for a result or a real engine failure',
      field: 'timeout_ms',
      details: { removed_param: 'timeout_ms' },
    })
    assert.equal(manager.spawnedCount(), 0, 'protocol rejects must happen before spawn')
  } finally {
    await manager.dispose()
  }
})

test('桥公开拒绝：open 启动选项（不 spawn）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-protocol-test-'))
  const manager = new SessionManager({ bridge, evidenceRoot: path.join(dir, 'evidence') })
  try {
    const cases: Array<[SessionToolArgs, Record<string, unknown>]> = [
      [{ op: 'open' }, { ok: false, op: 'open', code: 'config_error', reason: 'open needs a non-empty url string', field: 'open.url' }],
      [{ op: 'open', url: '/relative' }, {
        ok: false, op: 'open', code: 'config_error',
        reason: 'open needs an http(s) url (relative checkout paths are not allowed through the bridge)',
        field: 'open.url',
      }],
      [{ op: 'open', url: 'http://fixture.local/page', idle_timeout_ms: 86400001 }, {
        ok: false, op: 'open', code: 'config_error',
        reason: 'idle_timeout_ms must be an integer in [0, 86400000] (got 86400001)',
        field: 'open.idle_timeout_ms',
      }],
      [{ op: 'open', url: 'http://fixture.local/page', idle_timeout_ms: 1.5 }, {
        ok: false, op: 'open', code: 'config_error',
        reason: 'idle_timeout_ms must be an integer in [0, 86400000] (got 1.5)',
        field: 'open.idle_timeout_ms',
      }],
      [{ op: 'open', url: 'http://fixture.local/page', idle_timeout_ms: -1 }, {
        ok: false, op: 'open', code: 'config_error',
        reason: 'idle_timeout_ms must be an integer in [0, 86400000] (got -1)',
        field: 'open.idle_timeout_ms',
      }],
      [{ op: 'open', url: 'http://fixture.local/page', driver: 'bogus' }, {
        ok: false, op: 'open', code: 'config_error',
        reason: 'open with drive fields requires a non-empty goal',
        field: 'open.goal',
      }],
      [{ op: 'open', url: 'http://fixture.local/page', hosts: ['ok', ''] }, {
        ok: false, op: 'open', code: 'config_error',
        reason: 'hosts must be a list of non-empty host strings',
        field: 'open.hosts',
      }],
      [{ op: 'open', url: 'http://fixture.local/page', window: 'bogus' }, {
        ok: false, op: 'open', code: 'config_error',
        reason: 'window must be one of maximized | fullscreen (got "bogus")',
        field: 'open.window',
        allowed: ['maximized', 'fullscreen'],
      }],
      [{ op: 'open', url: 'http://fixture.local/page', window: 'maximized' }, {
        ok: false, op: 'open', code: 'config_error',
        reason: 'window only applies to a headed session: pass headful:true (or enable Config.headful on this deployment)',
        field: 'open.window',
        details: { hint: 'without a visible window window would be a silent no-op, so it is rejected instead.' },
      }],
      [{ op: 'open', url: 'http://fixture.local/page', target_resolution: 'bogus' }, {
        ok: false, op: 'open', code: 'config_error',
        reason: 'target_resolution must be one of off | declared (got "bogus")',
        field: 'open.target_resolution',
        allowed: ['off', 'declared'],
      }],
    ]
    for (const [args, expected] of cases) {
      const got = await handleSessionTool(args, manager)
      assert.deepEqual(got, expected)
    }
    assert.equal(manager.spawnedCount(), 0, 'bad start options must not spawn')
  } finally {
    await manager.dispose()
  }
})

test('桥公开拒绝：observe format 与 goto 缺 url（active session）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-protocol-test-'))
  const scenarioPath = path.join(dir, 'scenario.json')
  fs.writeFileSync(scenarioPath, JSON.stringify({
    autoOpen: { ok: true, url: 'http://fixture.local/page', hosts: ['fixture.local'] },
  }))
  const manager = new SessionManager({
    bridge,
    evidenceRoot: path.join(dir, 'evidence'),
    maxSessions: 1,
    env: { AF_FAKE_SCENARIO: scenarioPath, AF_FAKE_TRACE: path.join(dir, 'fake-trace.log') },
    spawnArgv: () => [process.execPath, FAKE],
  })
  try {
    const open = await handleSessionTool({ op: 'open', url: 'http://fixture.local/page' }, manager)
    assert.equal(open.ok, true, `open must succeed: ${JSON.stringify(open)}`)
    const sid = String(open.session_id)
    const format = await handleSessionTool({ op: 'observe', session_id: sid, format: 'x' } as SessionToolArgs, manager)
    assert.deepEqual(format, {
      ok: false,
      op: 'observe',
      code: 'config_error',
      reason: 'observe format must be one of rows | tree (got "x")',
      field: 'observe.format',
      allowed: ['rows', 'tree'],
    })
    const goto = await handleSessionTool({ op: 'goto', session_id: sid } as SessionToolArgs, manager)
    assert.deepEqual(goto, {
      ok: false,
      op: 'goto',
      code: 'config_error',
      reason: 'goto needs a non-empty url string',
      field: 'goto.url',
    })
    // 旧 open 顺序：session_limit 先于 window/target_resolution；idle TTL 仍在 limit 之前。
    const fullWindow = await handleSessionTool(
      { op: 'open', url: 'http://fixture.local/other', window: 'bogus' } as SessionToolArgs, manager,
    )
    assert.equal(fullWindow.code, 'session_limit')
    assert.equal(fullWindow.reason, 'max 1 concurrent session(s); close one first')
    assert.equal(fullWindow.max_sessions, 1)
    const fullTarget = await handleSessionTool(
      { op: 'open', url: 'http://fixture.local/other', target_resolution: 'bogus' } as SessionToolArgs, manager,
    )
    assert.equal(fullTarget.code, 'session_limit')
    const fullIdle = await handleSessionTool(
      { op: 'open', url: 'http://fixture.local/other', idle_timeout_ms: 86400001 } as SessionToolArgs, manager,
    )
    assert.deepEqual(fullIdle, {
      ok: false,
      op: 'open',
      code: 'config_error',
      reason: 'idle_timeout_ms must be an integer in [0, 86400000] (got 86400001)',
      field: 'open.idle_timeout_ms',
    })
  } finally {
    await manager.dispose()
  }
  assert.equal(manager.liveChildCount(), 0)
})

test('桥迁移面：会话查找先于字段错、全局规则先于查找（不 spawn）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-protocol-test-'))
  const manager = new SessionManager({ bridge, evidenceRoot: path.join(dir, 'evidence') })
  try {
    const noSession: Array<[SessionToolArgs, string]> = [
      [{ op: 'read', session_id: 'nope', what: 'x' }, 'read'],
      [{ op: 'extract', session_id: 'nope' }, 'extract'],
      [{ op: 'signal', session_id: 'nope' }, 'signal'],
      [{ op: 'wait_for', session_id: 'nope' }, 'wait_for'],
      [{ op: 'snapshot', session_id: 'nope' }, 'snapshot'],
      [{ op: 'explore', session_id: 'nope', goal: '' }, 'explore'],
      [{ op: 'tab', session_id: 'nope', tab_action: 'bogus' }, 'tab'],
      [{ op: 'act', session_id: 'nope' }, 'act'],
      [{ op: 'drive', session_id: 'nope', max_steps: 0 }, 'drive'],
      [{ op: 'drive_command', session_id: 'nope', cmd: 'bogus' }, 'drive_command'],
    ]
    for (const [args, op] of noSession) {
      assert.deepEqual(await handleSessionTool(args, manager), {
        ok: false,
        op,
        code: 'session_not_found',
        reason: 'no live session "nope"',
        sessions: [],
      })
    }
    const missingSid: Array<[SessionToolArgs, string]> = [
      [{ op: 'read', what: 'x' }, 'read'],
      [{ op: 'extract' }, 'extract'],
      [{ op: 'signal', signal: 'x' }, 'signal'],
      [{ op: 'wait_for', signal: 'x' }, 'wait_for'],
      [{ op: 'snapshot' }, 'snapshot'],
      [{ op: 'explore', goal: '' }, 'explore'],
      [{ op: 'tab', tab_action: 'bogus' }, 'tab'],
      [{ op: 'act' }, 'act'],
      [{ op: 'drive', max_steps: 0 }, 'drive'],
      [{ op: 'drive_command', cmd: 'bogus' }, 'drive_command'],
    ]
    for (const [args, op] of missingSid) {
      assert.deepEqual(await handleSessionTool(args, manager), {
        ok: false,
        op,
        code: 'config_error',
        reason: `op '${op}' needs session_id (open returns one)`,
        field: 'session_id',
        sessions: [],
      })
    }
    const idle = await handleSessionTool(
      { op: 'read', session_id: 'nope', what: 'x', idle_timeout_ms: 1 } as SessionToolArgs, manager,
    )
    assert.deepEqual(idle, {
      ok: false,
      op: 'read',
      code: 'config_error',
      reason: 'idle_timeout_ms is open-only; op "read" does not accept it',
      field: 'idle_timeout_ms',
    })
    const timeout = await handleSessionTool(
      { op: 'signal', session_id: 'nope', signal: 'x', timeout_ms: 1 } as SessionToolArgs, manager,
    )
    assert.deepEqual(timeout, {
      ok: false,
      op: 'signal',
      code: 'config_error',
      reason: 'timeout_ms is only accepted by wait_for (poll window); op "signal" waits for a result or a real engine failure',
      field: 'timeout_ms',
      details: { removed_param: 'timeout_ms' },
    })
    assert.equal(manager.spawnedCount(), 0, 'protocol rejects must happen before spawn')
  } finally {
    await manager.dispose()
  }
})

test('桥迁移面：wire 转发/缺省与 active session 字段错（fake engine）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-protocol-test-'))
  const scenarioPath = path.join(dir, 'scenario.json')
  fs.writeFileSync(scenarioPath, JSON.stringify({
    autoOpen: { ok: true, url: 'http://fixture.local/page', hosts: ['fixture.local'] },
    routes: [
      { type: 'read', lineIncludes: '"what":"attr"', respond: { ok: true, value: '/next', matched_count: 1 } },
      { type: 'extract', lineIncludes: '"maxItems":500', respond: { ok: true, rows: [{ name: 'A' }], count: 1, capped: false } },
      { type: 'signal', lineIncludes: '"css_exists":"#done"', respond: { ok: true, held: true } },
      { type: 'waitFor', lineIncludes: '"timeoutMs":540000', respond: { ok: true, held: false, elapsed_ms: 7 } },
      { type: 'observe', lineIncludes: '"max":60', respond: { ok: true, url: 'http://fixture.local/page', elements: [], counts: { elements: 0, admitted: 0, omitted: 0 } } },
      { type: 'snapshot', lineIncludes: '"screenshot":false', respond: { ok: true, url: 'http://fixture.local/page', title: 'Page', snapshot_file: 's.json', pool_file: 'p.json', counts: { pool: 2 } } },
      { type: 'snapshot', lineIncludes: '"screenshot":true', respond: { ok: true, url: 'http://fixture.local/page', title: 'Page', snapshot_file: 's2.json', pool_file: 'p2.json', screenshot_file: '/tmp/s2.png', counts: { pool: 2 } } },
      { type: 'tab', lineIncludes: '"type":"tab"}', respond: { ok: true, tabs: [], active: -1 } },
      { type: 'tab', lineIncludes: '"action":"list"', respond: { ok: true, tabs: [{ index: 0, url: 'http://fixture.local/page', title: 'Page', active: true }], active: 0 } },
      { type: 'tab', lineIncludes: '"action":"switch"', respond: { ok: true, tabs: [{ index: 0, url: 'http://fixture.local/page', title: 'Page', active: true }], active: 0, switched: { index: 0, url: 'http://fixture.local/page', title: 'Page' } } },
      { type: 'explore', lineIncludes: '"goal":"find"', respond: { ok: true, url: 'http://fixture.local/page', counts: { pool: 0 }, candidates: [] } },
    ],
  }))
  const manager = new SessionManager({
    bridge,
    evidenceRoot: path.join(dir, 'evidence'),
    env: { AF_FAKE_SCENARIO: scenarioPath, AF_FAKE_TRACE: path.join(dir, 'fake-trace.log') },
    spawnArgv: () => [process.execPath, FAKE],
  })
  try {
    const open = await handleSessionTool({ op: 'open', url: 'http://fixture.local/page' }, manager)
    assert.equal(open.ok, true, `open must succeed: ${JSON.stringify(open)}`)
    const sid = String(open.session_id)
    const read = await handleSessionTool({ op: 'read', session_id: sid, what: 'attr', selector: '#link', attr: 'href' } as SessionToolArgs, manager)
    assert.equal(read.value, '/next')
    assert.equal(read.matched_count, 1)
    const extract = await handleSessionTool({ op: 'extract', session_id: sid, rows: '.row', fields: { name: '.' } } as SessionToolArgs, manager)
    assert.deepEqual(extract.rows, [{ name: 'A' }], 'extract default max_items:500 must be forwarded')
    const signal = await handleSessionTool({ op: 'signal', session_id: sid, signal: { css_exists: '#done' } } as SessionToolArgs, manager)
    assert.equal(signal.held, true)
    const waited = await handleSessionTool({ op: 'wait_for', session_id: sid, signal: { css_exists: '#done' }, timeout_ms: 999_999 } as SessionToolArgs, manager)
    assert.equal(waited.held, false)
    assert.equal(waited.elapsed_ms, 7, 'bridge wait_for must clamp timeout_ms to 540000 on the wire')
    const observed = await handleSessionTool({ op: 'observe', session_id: sid } as SessionToolArgs, manager)
    assert.equal(observed.ok, true)
    assert.equal(observed.url, 'http://fixture.local/page', 'observe default max=60 must be forwarded')
    // 08：observe 暂缓（deferred）：未知顶层键保持 1b 忽略行为，不拒绝也不进 wire。
    const observedIgnored = await handleSessionTool(
      { op: 'observe', session_id: sid, future_field: 1 } as unknown as SessionToolArgs, manager,
    )
    assert.equal(observedIgnored.ok, true, 'deferred op unknown key must still be ignored')
    assert.equal(observedIgnored.url, 'http://fixture.local/page')
    const snap0 = await handleSessionTool({ op: 'snapshot', session_id: sid } as SessionToolArgs, manager)
    assert.equal(snap0.snapshot_file, 's2.json')
    assert.equal(snap0.screenshot_file, '/tmp/s2.png', 'bridge snapshot default must send screenshot:true')
    const snap1 = await handleSessionTool({ op: 'snapshot', session_id: sid, screenshot: true } as SessionToolArgs, manager)
    assert.equal(snap1.snapshot_file, 's2.json')
    assert.equal(snap1.screenshot_file, '/tmp/s2.png')
    const snapOff = await handleSessionTool({ op: 'snapshot', session_id: sid, screenshot: false } as SessionToolArgs, manager)
    assert.equal(snapOff.snapshot_file, 's.json')
    assert.equal('screenshot_file' in snapOff, false, 'screenshot:false must still disable the screenshot')
    const tab0 = await handleSessionTool({ op: 'tab', session_id: sid } as SessionToolArgs, manager)
    assert.equal(tab0.action, 'list')
    assert.deepEqual(tab0.tabs, [], 'default tab must omit action on the wire')
    const tabList = await handleSessionTool({ op: 'tab', session_id: sid, tab_action: 'list' } as SessionToolArgs, manager)
    assert.equal(tabList.action, 'list')
    assert.equal(Array.isArray(tabList.tabs), true)
    const tabSwitch = await handleSessionTool({ op: 'tab', session_id: sid, tab_action: 'switch', match: { index: 0 } } as SessionToolArgs, manager)
    assert.equal(tabSwitch.action, 'switch')
    assert.deepEqual(tabSwitch.switched, { index: 0, url: 'http://fixture.local/page', title: 'Page' })
    const explore = await handleSessionTool({ op: 'explore', session_id: sid, goal: 'find' } as SessionToolArgs, manager)
    assert.equal(explore.ok, true)
    assert.deepEqual(explore.candidates, [])

    const fieldErrors: Array<[SessionToolArgs, Record<string, unknown>]> = [
      [{ op: 'read', session_id: sid, what: 'text' }, {
        ok: false, op: 'read', code: 'config_error',
        reason: 'read needs a non-empty selector string', field: 'read.selector',
      }],
      [{ op: 'extract', session_id: sid, rows: '.r', fields: { a: '.' }, offset: -1 }, {
        ok: false, op: 'extract', code: 'config_error',
        reason: 'extract.offset must be an integer in [0, 10000] (got -1)',
        field: 'extract.offset',
        details: { hint: 'count is the rows returned on THIS page, not the total; advance offset by count to page through.' },
      }],
      [{ op: 'signal', session_id: sid }, {
        ok: false, op: 'signal', code: 'config_error',
        reason: 'signal: signal must be an object；合法写法：{ url_contains: "page2" } / { css_exists: "#main" } / { css_exists_text: ["#h1", "Saved"] } / { css_value_equals: ["#i", "0"] } / { manual: true }；组合算子：{ all_of: [ {…}, … ] } / { any_of: [ {…}, … ] } / { not: {…} }（not 收单个对象）',
        field: 'signal.signal', details: { problems: ['signal: signal must be an object'] },
      }],
      [{ op: 'wait_for', session_id: sid }, {
        ok: false, op: 'wait_for', code: 'config_error',
        reason: 'signal: signal must be an object；合法写法：{ url_contains: "page2" } / { css_exists: "#main" } / { css_exists_text: ["#h1", "Saved"] } / { css_value_equals: ["#i", "0"] } / { manual: true }；组合算子：{ all_of: [ {…}, … ] } / { any_of: [ {…}, … ] } / { not: {…} }（not 收单个对象）',
        field: 'waitFor.signal', details: { problems: ['signal: signal must be an object'] },
      }],
      [{ op: 'explore', session_id: sid, goal: 'g', max: 1 }, {
        ok: false, op: 'explore', code: 'config_error',
        reason: 'explore takes only an optional goal (got "max")',
        field: 'explore.max', allowed: ['op', 'session_id', 'goal'],
      }],
      [{ op: 'tab', session_id: sid, tab_action: 'bogus' }, {
        ok: false, op: 'tab', code: 'config_error',
        reason: 'tab.action must be one of list | switch (got "bogus")',
        field: 'tab.action', allowed: ['list', 'switch'],
      }],
      [{ op: 'tab', session_id: sid, tab_action: 'switch', match: 'x' }, {
        ok: false, op: 'tab', code: 'config_error',
        reason: 'ctx.switchTab: match must be an object like { index } | { urlContains } | { titleContains }',
        field: 'tab.match',
      }],
      [{ op: 'tab', session_id: sid, tab_action: 'switch' }, {
        ok: false, op: 'tab', code: 'config_error',
        reason: 'ctx.switchTab: match must be an object like { index } | { urlContains } | { titleContains }',
        field: 'tab.match',
      }],
      [{ op: 'tab', session_id: sid, tab_action: 'switch', match: {} }, {
        ok: false, op: 'tab', code: 'config_error',
        reason: 'ctx.switchTab: match needs at least one of index | urlContains | titleContains (refusing to pick a tab implicitly)',
        field: 'tab.match',
      }],
      [{ op: 'act', session_id: sid, act_op: 'bogus' }, {
        ok: false, op: 'act', code: 'config_error',
        reason: 'act.op must be one of click | check | fill | select | hover | scroll | set_range (got "bogus")',
        field: 'act.op',
        allowed: ['click', 'check', 'fill', 'select', 'hover', 'scroll', 'set_range'],
      }],
      [{ op: 'act', session_id: sid, act_op: 'click' }, {
        ok: false, op: 'act', code: 'config_error',
        reason: "act op 'click' needs a non-empty target (hint string)", field: 'act.target',
      }],
      [{ op: 'act', session_id: sid, act_op: 'click', target: '#a', selector: '#c' }, {
        ok: false, op: 'act', code: 'config_error',
        reason: "act op 'click' does not take selector: selector is the CSS query surface, not a target hint — use target (\"#id\" / \"tag[attr~substr]\" / role word / bare token) for click; selector is only meaningful with act_op:\"scroll\" (the container to scroll)",
        field: 'act.selector',
        details: { allowed_act_ops_with_selector: ['scroll'] },
      }],
      [{ op: 'act', session_id: sid, act_op: 'click', target: '#a', on_ambiguous: 'bogus' }, {
        ok: false, op: 'act', code: 'config_error',
        reason: 'act.onAmbiguous must be one of fail | act (got "bogus")',
        field: 'act.onAmbiguous', allowed: ['fail', 'act'],
      }],
      [{ op: 'act', session_id: sid, act_op: 'click', target: '#a', rehydrate_rescan: false }, {
        ok: false, op: 'act', code: 'config_error',
        reason: 'act.rehydrateRescan must be true when present (got false)', field: 'act.rehydrateRescan',
      }],
      [{ op: 'act', session_id: sid, act_op: 'click', target: '#a', post: 1 }, {
        ok: false, op: 'act', code: 'config_error',
        reason: 'act.post must be a boolean or an object {read?, extract?} (got 1)', field: 'act.post',
      }],
      [{ op: 'drive', session_id: sid, goal: '' }, {
        ok: false, op: 'drive', code: 'config_error',
        reason: 'drive.goal must be a non-empty string when present', field: 'drive.goal',
      }],
      [{ op: 'drive', session_id: sid, goal: 'x', max_steps: 0 }, {
        ok: false, op: 'drive', code: 'config_error',
        reason: 'drive.max_steps must be an integer in [1, 200] (got 0)', field: 'drive.max_steps',
      }],
      [{ op: 'drive', session_id: sid, goal: 'x', driver: 'bogus' }, {
        ok: false, op: 'drive', code: 'config_error',
        reason: 'drive.driver must be one of model | agent (got "bogus")',
        field: 'drive.driver', allowed: ['model', 'agent'],
      }],
      [{ op: 'drive', session_id: sid, goal: 'x', slots: { a: 1 } }, {
        ok: false, op: 'drive', code: 'config_error',
        reason: 'drive.slots.a must be a string value', field: 'drive.slots',
      }],
      [{ op: 'drive_command', session_id: sid, cmd: 'bogus' }, {
        ok: false, op: 'drive_command', code: 'config_error',
        reason: 'driveCommand.cmd must be one of resume | continue | redirect | finish | abort | answer (got "bogus")',
        field: 'driveCommand.cmd',
        allowed: ['resume', 'continue', 'redirect', 'finish', 'abort', 'answer'],
      }],
      [{ op: 'drive_command', session_id: sid, cmd: 'resume', signal: 'x' }, {
        ok: false, op: 'drive_command', code: 'config_error',
        reason: 'driveCommand.signal must be a JSON object when present', field: 'driveCommand.signal',
      }],
      [{ op: 'drive_command', session_id: sid, cmd: 'resume', answer: 'approve' }, {
        ok: false, op: 'drive_command', code: 'config_error',
        reason: 'driveCommand.answer is only accepted with cmd "answer"',
        field: 'driveCommand.answer',
      }],
      [{ op: 'drive_command', session_id: sid, cmd: 'resume', answer: 'x' }, {
        ok: false, op: 'drive_command', code: 'config_error',
        reason: 'driveCommand.answer is only accepted with cmd "answer"',
        field: 'driveCommand.answer',
      }],
      [{ op: 'drive_command', session_id: sid, cmd: 'answer', consult_id: 'c', answer: 'approve', reason: 'x'.repeat(301) }, {
        ok: false, op: 'drive_command', code: 'config_error',
        reason: 'driveCommand.answer.reason must be a non-empty string ≤300 chars when present',
        field: 'driveCommand.reason',
      }],
      [{ op: 'drive_command', session_id: sid, cmd: 'answer', consult_id: 'x'.repeat(201), answer: 'approve' }, {
        ok: false, op: 'drive_command', code: 'config_error',
        reason: 'driveCommand.answer.consult_id must be ≤200 chars',
        field: 'driveCommand.consult_id',
      }],
      [{ op: 'drive_command', session_id: sid, cmd: 'answer', answer: 'approve' }, {
        ok: false, op: 'drive_command', code: 'config_error',
        reason: 'driveCommand.answer needs a non-empty consult_id',
        field: 'driveCommand.consult_id',
      }],
      [{ op: 'drive_command', session_id: sid, cmd: 'finish', note: 'x'.repeat(301) }, {
        ok: false, op: 'drive_command', code: 'config_error',
        reason: 'driveCommand.note must be at most 300 characters (got 301)',
        field: 'driveCommand.note',
      }],
      [{ op: 'drive_command', session_id: sid, cmd: 'resume', value: 1 }, {
        ok: false, op: 'drive_command', code: 'config_error',
        reason: 'driveCommand.value must be a string or a JSON object of slot name → scalar',
        field: 'driveCommand.value',
      }],
      [{ op: 'drive_command', session_id: sid, cmd: 'resume', extend_steps: 0 }, {
        ok: false, op: 'drive_command', code: 'config_error',
        reason: 'driveCommand.extend_steps must be an integer 1..200 (got 0)', field: 'driveCommand.extend_steps',
      }],
      // 08：未知键 1c 灰度。首轮 reject = explore + drive 族；allowed 列桥面入参名（op/session_id + 工具字段）。
      [{ op: 'explore', session_id: sid, goal: 'g', foo: 1 } as unknown as SessionToolArgs, {
        ok: false, op: 'explore', code: 'config_error',
        reason: 'explore takes only an optional goal (got "foo")', field: 'explore.foo',
        allowed: ['op', 'session_id', 'goal'],
      }],
      [{ op: 'drive', session_id: sid, goal: 'x', foo: 1 } as unknown as SessionToolArgs, {
        ok: false, op: 'drive', code: 'config_error',
        reason: 'drive has unknown key "foo"', field: 'drive.foo',
        allowed: ['op', 'session_id', 'goal', 'max_steps', 'final_signal', 'intent', 'policy', 'row_facts', 'conf_floor', 'expect_url', 'expect_arrival', 'driver', 'slots'],
      }],
      [{ op: 'drive_command', session_id: sid, cmd: 'resume', foo: 1 } as unknown as SessionToolArgs, {
        ok: false, op: 'drive_command', code: 'config_error',
        reason: 'driveCommand has unknown key "foo"', field: 'driveCommand.foo',
        allowed: ['op', 'session_id', 'cmd', 'answer', 'signal', 'hint', 'value', 'target', 'goal', 'url', 'note', 'skip', 'extend_steps', 'consult_id', 'reason'],
      }],
      [{ op: 'drive_status', session_id: sid, foo: 1 } as unknown as SessionToolArgs, {
        ok: false, op: 'drive_status', code: 'config_error',
        reason: 'driveStatus has unknown key "foo"', field: 'driveStatus.foo',
        allowed: ['op', 'session_id'],
      }],
      [{ op: 'drive_close', session_id: sid, foo: 1 } as unknown as SessionToolArgs, {
        ok: false, op: 'drive_close', code: 'config_error',
        reason: 'driveClose has unknown key "foo"', field: 'driveClose.foo',
        allowed: ['op', 'session_id'],
      }],
    ]
    for (const [args, expected] of fieldErrors) {
      assert.deepEqual(await handleSessionTool(args, manager), expected)
    }
  } finally {
    await manager.dispose()
  }
  assert.equal(manager.liveChildCount(), 0)
})

test('桥转发委托错误：signal / extract.fields 坏形状 reason 与引擎向量同字节', async () => {
  type VectorError = { code: string; reason: string; field?: string; allowed?: string[]; details?: { problems?: unknown[] } }
  const vectors = BRIDGE_SESSION_PROTOCOL_VECTORS as Array<{ id?: string; expect?: { error?: VectorError } }>
  const engineError = (id: string): VectorError => {
    const error = vectors.find((v) => v.id === id)?.expect?.error
    assert.ok(error !== undefined, `missing engine vector ${id}`)
    return error
  }
  const signalError = engineError('engine.signal.invalid')
  const extractError = engineError('engine.extract.fields-unknown-attr')
  const postUnknownError = engineError('engine.act.post-unknown-key')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-protocol-test-'))
  const scenarioPath = path.join(dir, 'scenario.json')
  // fake 引擎回放引擎向量的委托错误：桥必须只转发类型、不本地改写深坏形状的 field/details.problems。
  fs.writeFileSync(scenarioPath, JSON.stringify({
    autoOpen: { ok: true, url: 'http://fixture.local/page', hosts: ['fixture.local'] },
    routes: [
      {
        type: 'signal', lineIncludes: '"nope":1',
        respond: { ok: false, ...signalError },
      },
      {
        type: 'extract', lineIncludes: '"@bogus"',
        respond: { ok: false, ...extractError },
      },
      {
        type: 'tab', lineIncludes: '"match":{"index":0}',
        respond: {
          ok: false, code: 'config_error', reason: 'engine-side tab refusal', field: 'tab.match',
          allowed: ['index', 'urlContains', 'titleContains'], details: { hint: 'engine detail' },
        },
      },
      {
        type: 'act', lineIncludes: '"post":{"foo":1}',
        respond: { ok: false, ...postUnknownError },
      },
    ],
  }))
  const manager = new SessionManager({
    bridge,
    evidenceRoot: path.join(dir, 'evidence'),
    env: { AF_FAKE_SCENARIO: scenarioPath, AF_FAKE_TRACE: path.join(dir, 'fake-trace.log') },
    spawnArgv: () => [process.execPath, FAKE],
  })
  try {
    const open = await handleSessionTool({ op: 'open', url: 'http://fixture.local/page' }, manager)
    assert.equal(open.ok, true)
    const sid = String(open.session_id)
    const signal = await handleSessionTool({ op: 'signal', session_id: sid, signal: { nope: 1 } } as SessionToolArgs, manager)
    assert.equal(signal.code, signalError.code)
    assert.equal(signal.reason, signalError.reason)
    assert.equal(signal.field, signalError.field)
    assert.deepEqual(signal.details, signalError.details)
    assert.equal('problems' in signal, false, 'old top-level problems must not reappear')
    const extract = await handleSessionTool(
      { op: 'extract', session_id: sid, rows: '.r', fields: { a: '@bogus' } } as SessionToolArgs, manager,
    )
    assert.equal(extract.code, extractError.code)
    assert.equal(extract.reason, extractError.reason)
    assert.equal(extract.field, extractError.field)
    assert.deepEqual(extract.details, extractError.details)
    assert.equal('problems' in extract, false, 'old top-level problems must not reappear')
    const tab = await handleSessionTool(
      { op: 'tab', session_id: sid, tab_action: 'switch', match: { index: 0 } } as SessionToolArgs, manager,
    )
    assert.equal(tab.code, 'config_error')
    assert.equal(tab.field, 'tab.match')
    assert.deepEqual(tab.allowed, ['index', 'urlContains', 'titleContains'])
    assert.deepEqual(tab.details, { hint: 'engine detail' })
    assert.equal(manager.spawnedCount(), 1, 'bridge must not reject the deep shape before the engine')
    // 08：act.post 未知键由引擎闭集拒绝；桥读层委托、运行时原样透传同一错误（allowed 面事实一致）。
    const post = await handleSessionTool(
      { op: 'act', session_id: sid, act_op: 'click', target: '#a', post: { foo: 1 } } as unknown as SessionToolArgs, manager,
    )
    assert.equal(post.ok, false)
    assert.equal(post.code, postUnknownError.code)
    assert.equal(post.reason, postUnknownError.reason)
    assert.equal(post.field, postUnknownError.field)
    assert.deepEqual(post.allowed, postUnknownError.allowed)
    assert.equal('problems' in post, false)
    assert.equal(manager.spawnedCount(), 1, 'bridge must defer act.post closed-set validation to the engine')
  } finally {
    await manager.dispose()
  }
  assert.equal(manager.liveChildCount(), 0)
})

test('桥迁移面：±Infinity 钳到边界、NaN 保持旧 Math.floor 语义（直接 readBridgeCall）', () => {
  const wait = (timeout: unknown) => readBridgeCall({
    op: 'wait_for', session_id: 's1', signal: { css_exists: '#done' }, timeout_ms: timeout,
  })
  const extract = (maxItems: unknown) => readBridgeCall({
    op: 'extract', session_id: 's1', rows: '.r', fields: { a: '.' }, max_items: maxItems,
  })

  const waitPos = wait(Infinity)
  assert.equal(waitPos.ok, true)
  if (!waitPos.ok) return
  assert.equal(waitPos.value.fields['timeoutMs'], 540_000, 'wait_for +Infinity clamps to bridge max')
  assert.deepEqual(waitPos.value.wire, { type: 'waitFor', signal: { css_exists: '#done' }, timeoutMs: 540_000 })

  const waitNeg = wait(-Infinity)
  assert.equal(waitNeg.ok, true)
  if (!waitNeg.ok) return
  assert.equal(waitNeg.value.fields['timeoutMs'], 0, 'wait_for -Infinity clamps to bridge min')
  assert.deepEqual(waitNeg.value.wire, { type: 'waitFor', signal: { css_exists: '#done' }, timeoutMs: 0 })

  const waitStr = wait('Infinity')
  assert.equal(waitStr.ok, true)
  if (!waitStr.ok) return
  assert.equal(waitStr.value.fields['timeoutMs'], 540_000, 'numeric string Infinity uses the same Math.floor clamp')

  const extractPos = extract(Infinity)
  assert.equal(extractPos.ok, true)
  if (!extractPos.ok) return
  assert.equal(extractPos.value.fields['maxItems'], 500, 'extract +Infinity clamps to bridge max')
  assert.deepEqual(extractPos.value.wire, { type: 'extract', rows: '.r', fields: { a: '.' }, maxItems: 500 })

  const extractNeg = extract(-Infinity)
  assert.equal(extractNeg.ok, true)
  if (!extractNeg.ok) return
  assert.equal(extractNeg.value.fields['maxItems'], 1, 'extract -Infinity clamps to bridge min')
  assert.deepEqual(extractNeg.value.wire, { type: 'extract', rows: '.r', fields: { a: '.' }, maxItems: 1 })

  // NaN 继续按 Math.floor(NaN)=NaN 保留在 fields/wire；JSON 请求线把它序列化为 null。
  const waitNaN = wait(NaN)
  assert.equal(waitNaN.ok, true)
  if (!waitNaN.ok) return
  assert.equal(Number.isNaN(waitNaN.value.fields['timeoutMs']), true)
  assert.equal(Number.isNaN(waitNaN.value.wire['timeoutMs']), true)
  assert.equal(JSON.stringify(waitNaN.value.wire), '{"type":"waitFor","signal":{"css_exists":"#done"},"timeoutMs":null}')

  const extractNaN = extract(NaN)
  assert.equal(extractNaN.ok, true)
  if (!extractNaN.ok) return
  assert.equal(Number.isNaN(extractNaN.value.fields['maxItems']), true)
  assert.equal(Number.isNaN(extractNaN.value.wire['maxItems']), true)
  assert.equal(JSON.stringify(extractNaN.value.wire), '{"type":"extract","rows":".r","fields":{"a":"."},"maxItems":null}')
})

test('桥 open{goal}：坏 drive 字段落 drive 子块；无 goal 带 drive 字段拒绝（不 spawn）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-protocol-test-'))
  const scenarioPath = path.join(dir, 'scenario.json')
  fs.writeFileSync(scenarioPath, JSON.stringify({
    autoOpen: { ok: true, url: 'http://fixture.local/page', hosts: ['fixture.local'] },
  }))
  const manager = new SessionManager({
    bridge,
    evidenceRoot: path.join(dir, 'evidence'),
    maxSessions: 3,
    env: { AF_FAKE_SCENARIO: scenarioPath, AF_FAKE_TRACE: path.join(dir, 'fake-trace.log') },
    spawnArgv: () => [process.execPath, FAKE],
  })
  try {
    const badSteps = await handleSessionTool(
      { op: 'open', url: 'http://fixture.local/page', goal: 'x', max_steps: 0 } as SessionToolArgs, manager,
    )
    assert.equal(badSteps.ok, true, 'open itself stays usable; the delegated drive reports the invalid field')
    assert.deepEqual(badSteps.drive, {
      ok: false,
      op: 'drive',
      session_id: badSteps.session_id,
      code: 'config_error',
      reason: 'drive.max_steps must be an integer in [1, 200] (got 0)',
      field: 'drive.max_steps',
    })
    const badIntent = await handleSessionTool(
      { op: 'open', url: 'http://fixture.local/page', goal: 'y', intent: 'x' } as SessionToolArgs, manager,
    )
    assert.equal(badIntent.ok, true)
    assert.deepEqual(badIntent.drive, {
      ok: false,
      op: 'drive',
      session_id: badIntent.session_id,
      code: 'config_error',
      reason: 'drive.intent: intent must be an object',
      field: 'drive.intent',
    })
    const before = manager.spawnedCount()
    const rejected = await handleSessionTool(
      { op: 'open', url: 'http://fixture.local/page', driver: 'bogus' } as SessionToolArgs, manager,
    )
    assert.deepEqual(rejected, {
      ok: false, op: 'open', code: 'config_error',
      reason: 'open with drive fields requires a non-empty goal', field: 'open.goal',
    })
    assert.equal(manager.spawnedCount(), before, 'drive fields without goal must be rejected before spawn')
  } finally {
    await manager.dispose()
  }
  assert.equal(manager.liveChildCount(), 0)
})

test('observe.max：非法值两面 config_error（桥不再静默钳制/回退），缺省仍为桥面 60', async () => {
  await withFakeScenario({
    routes: [{
      type: 'observe', lineIncludes: '"max":60',
      respond: { ok: true, url: 'http://fixture.local/page', elements: [], counts: { elements: 0, admitted: 0, omitted: 0 } },
    }],
  }, {}, async (manager, sid) => {
    const ok = await handleSessionTool({ op: 'observe', session_id: sid } as SessionToolArgs, manager)
    assert.equal(ok.ok, true)
    assert.equal(ok.url, 'http://fixture.local/page', 'the default max=60 request is forwarded')
    for (const [max, got] of [[0, '0'], [999, '999'], [1.5, '1.5'], ['60', '"60"']] as const) {
      const r = await handleSessionTool({ op: 'observe', session_id: sid, max } as unknown as SessionToolArgs, manager)
      assert.deepEqual(r, {
        ok: false, op: 'observe', code: 'config_error',
        reason: `ctx.observe: opts.max must be an integer 1..200 (got ${got})`,
        field: 'observe.max',
      })
    }
  })
})

test('act 缺值语义：桥本地早拒（fill/select needs_value、set_range config_error），不发引擎请求；合法带值仍转发', async () => {
  const allowedShapes = ['{ value: <finite number> }', '{ percent: <number 0..100> }']
  const okAct = (op: string) => ({
    ok: true, op, target: '#a', executed: true, ref: 'e1', how: op === 'set_range' ? 'set' : `${op}ed`,
    changed: true, url: 'http://fixture.local/page',
  })
  await withFakeScenario({
    routes: [
      { type: 'act', lineIncludes: '"op":"fill","target":"#a"', respond: okAct('fill') },
      { type: 'act', lineIncludes: '"op":"select","target":"#a"', respond: okAct('select') },
      { type: 'act', lineIncludes: '"op":"set_range","target":"#a"', respond: okAct('set_range') },
    ],
  }, {}, async (manager, sid) => {
    const state = (manager as unknown as { sessions: Map<string, { requests: number }> }).sessions.get(sid)
    assert.ok(state !== undefined, 'open must register a session state')
    const beforeRequests = state.requests
    const beforeSpawn = manager.spawnedCount()
    const missing: Array<[Record<string, unknown>, Record<string, unknown>]> = [
      [{ op: 'act', session_id: sid, act_op: 'fill', target: '#a' }, {
        ok: false, op: 'act', code: 'needs_value', reason: "act op 'fill' needs a value",
        field: 'act.value', details: { needs_value: { op: 'fill', target: '#a', executed: false } },
      }],
      [{ op: 'act', session_id: sid, act_op: 'select', target: '#a' }, {
        ok: false, op: 'act', code: 'needs_value', reason: "act op 'select' needs a value",
        field: 'act.value', details: { needs_value: { op: 'select', target: '#a', executed: false } },
      }],
      [{ op: 'act', session_id: sid, act_op: 'set_range', target: '#a' }, {
        ok: false, op: 'act', code: 'config_error',
        reason: "act op 'set_range' needs a value: { value: <number> } or { percent: <0..100> }",
        field: 'act.value', details: { allowed_value_shapes: allowedShapes },
      }],
    ]
    for (const [args, expected] of missing) {
      const r = await handleSessionTool(args as SessionToolArgs, manager)
      assert.deepEqual(r, expected, `missing value must be rejected locally as bridge-shape error: ${JSON.stringify(args)}`)
      assert.ok(!('session_alive' in r) && !('session_id' in r) && !('act_op' in r) && !('target' in r),
        'local protocol reject keeps the same minimal shell as act.target/act.selector rejects')
    }
    // 珍贵引擎请求未发出：缺值请求不算 request 计数，也不额外 spawn。
    assert.equal(state.requests, beforeRequests, 'missing-value local reject must not send any engine request')
    assert.equal(manager.spawnedCount(), beforeSpawn, 'missing-value local reject must not spawn an engine')

    // 旧优先级：target → value → selector/on_ambiguous；前面的字段错先报。
    const noTarget = await handleSessionTool({ op: 'act', session_id: sid, act_op: 'fill' } as SessionToolArgs, manager)
    assert.equal(noTarget.code, 'config_error')
    assert.equal(noTarget['field'], 'act.target')
    const valueBeforeSelector = await handleSessionTool(
      { op: 'act', session_id: sid, act_op: 'fill', target: '#a', selector: '#c' } as SessionToolArgs, manager,
    )
    assert.equal(valueBeforeSelector.code, 'needs_value')
    assert.equal(valueBeforeSelector['field'], 'act.value')
    const valueBeforeAmbiguous = await handleSessionTool(
      { op: 'act', session_id: sid, act_op: 'fill', target: '#a', on_ambiguous: 'bogus' } as SessionToolArgs, manager,
    )
    assert.equal(valueBeforeAmbiguous.code, 'needs_value')
    assert.equal(valueBeforeAmbiguous['field'], 'act.value')
    assert.equal(state.requests, beforeRequests, 'precedence rejects must not send any engine request')

    // 会话查找仍先于 op 字段错；缺失/错误会话不 spawn、不发请求。
    const missingSession = await handleSessionTool(
      { op: 'act', session_id: 'nope', act_op: 'fill', target: '#a' } as SessionToolArgs, manager,
    )
    assert.equal(missingSession.code, 'session_not_found')
    assert.ok(Array.isArray(missingSession['sessions']), 'session_not_found keeps the live session list')
    const missingSid = await handleSessionTool({ op: 'act', act_op: 'fill', target: '#a' } as SessionToolArgs, manager)
    assert.equal(missingSid.code, 'config_error')
    assert.equal(missingSid['field'], 'session_id')
    assert.equal(state.requests, beforeRequests)
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-protocol-test-'))
    const bare = new SessionManager({ bridge, evidenceRoot: path.join(dir, 'evidence') })
    try {
      const r = await handleSessionTool({ op: 'act', session_id: 'nope', act_op: 'fill', target: '#a' } as SessionToolArgs, bare)
      assert.equal(r.code, 'session_not_found')
      assert.equal(bare.spawnedCount(), 0, 'missing-value local reject with no live session must not spawn')
    } finally {
      await bare.dispose()
      fs.rmSync(dir, { recursive: true, force: true })
    }

    // 正向：合法 fill/select/set_range 带 value 仍原样转发（请求计数 +1，引擎收到 value）。
    const positives: Array<[Record<string, unknown>, string]> = [
      [{ op: 'act', session_id: sid, act_op: 'fill', target: '#a', value: 'hello' }, 'fill'],
      [{ op: 'act', session_id: sid, act_op: 'select', target: '#a', value: 'opt-1' }, 'select'],
      [{ op: 'act', session_id: sid, act_op: 'set_range', target: '#a', value: { value: 5 } }, 'set_range'],
    ]
    for (let i = 0; i < positives.length; i += 1) {
      const [args, op] = positives[i]!
      const r = await handleSessionTool(args as SessionToolArgs, manager)
      assert.equal(r.ok, true, `valid ${op} with value must be forwarded and succeed: ${JSON.stringify(r)}`)
      assert.equal(state.requests, beforeRequests + i + 1, `valid ${op} forwards exactly one engine request`)
    }
    assert.equal(manager.spawnedCount(), beforeSpawn, 'valid forwards reuse the existing engine child')
  })
})

test('open idle_timeout_ms：1..999 现接受，>24h/负数/非整数 config_error（旧 0 或 ≥1000 退役）', async () => {
  await withFakeScenario({}, {}, async (manager) => {
    const open = await handleSessionTool({
      op: 'open', url: 'http://fixture.local/page', idle_timeout_ms: 500,
    } as SessionToolArgs, manager)
    assert.equal(open.ok, true, `open with idle_timeout_ms=500 must succeed: ${JSON.stringify(open)}`)
    assert.equal(open.idle_ttl_ms, 500, 'the per-session TTL reflects the explicit 500ms')
    for (const [idle, got] of [[86400001, '86400001'], [-1, '-1'], [1.5, '1.5']] as const) {
      const r = await handleSessionTool({
        op: 'open', url: 'http://fixture.local/page', idle_timeout_ms: idle,
      } as SessionToolArgs, manager)
      assert.deepEqual(r, {
        ok: false, op: 'open', code: 'config_error',
        reason: `idle_timeout_ms must be an integer in [0, 86400000] (got ${got})`,
        field: 'open.idle_timeout_ms',
      })
    }
  })
})

test('wait_for 540s 上限与看门狗：阈值内静默不误杀，真静默仍判 engine_unresponsive', async () => {
  // 正向：请求上界 540s（低于 600s 默认看门狗），fake 引擎静默 1600ms（< 2200ms 看门狗）仍正常回执。
  await withFakeScenario({
    routes: [{
      type: 'waitFor', lineIncludes: '"timeoutMs":540000', delayMs: 1600,
      respond: { ok: true, held: true, elapsed_ms: 1600 },
    }],
  }, { watchdogMs: 2200 }, async (manager, sid) => {
    const r = await handleSessionTool({
      op: 'wait_for', session_id: sid, signal: { css_exists: '#done' }, timeout_ms: 540_000,
    } as SessionToolArgs, manager)
    assert.equal(r.ok, true, `a long wait below the watchdog must survive: ${JSON.stringify(r)}`)
    assert.equal(r.held, true)
    assert.equal(r.elapsed_ms, 1600)
  })
  // 反向：引擎真的静默超看门狗（不回复）→ kill + engine_unresponsive。
  await withFakeScenario({
    routes: [{ type: 'waitFor', silent: true, respond: {} }],
  }, { watchdogMs: 2200 }, async (manager, sid) => {
    const r = await handleSessionTool({
      op: 'wait_for', session_id: sid, signal: { css_exists: '#done' }, timeout_ms: 540_000,
    } as SessionToolArgs, manager)
    assert.equal(r.ok, false)
    assert.equal(r.code, 'engine_unresponsive')
    assert.equal(r.session_alive, false)
  })
})

test('extract 500：结构化 rows 全量回传，模型可见文本仍 20 行且按已显示行数分页', async () => {
  const rows45 = Array.from({ length: 45 }, (_, i) => ({ i }))
  await withFakeScenario({
    routes: [{
      type: 'extract', lineIncludes: '"maxItems":500',
      respond: { ok: true, rows: rows45, count: 45, capped: false, max_items: 500, blank_rows: 0, settled: true },
    }],
  }, {}, async (manager, sid) => {
    const r = await handleSessionTool({
      op: 'extract', session_id: sid, rows: '.r', fields: { i: '.' },
    } as SessionToolArgs, manager)
    assert.equal(r.ok, true)
    assert.equal(r.count, 45)
    assert.equal((r.rows as unknown[]).length, 45, 'structured rows must not be cut to 20')
    const text = renderSessionResult(r)
    assert.equal(text.split('\n').filter((line) => line.startsWith('  {"i":')).length, 20, 'model-visible rows stay 20')
    assert.ok(text.includes('… +25 more'), text)
    assert.ok(text.includes('total=45 · offset=20 for the next page'), text)
    assert.ok(!text.includes('offset=45 for the next page'), 'next page must advance by shown rows, not rows.length')
  })
  const rows500 = Array.from({ length: 500 }, (_, i) => ({ i }))
  await withFakeScenario({
    routes: [{
      type: 'extract', lineIncludes: '"maxItems":500',
      respond: {
        ok: true, rows: rows500, count: 500, capped: true, max_items: 500, offset: 0,
        total: 500, has_more: false, blank_rows: 0, settled: true,
      },
    }],
  }, {}, async (manager, sid) => {
    const r = await handleSessionTool({
      op: 'extract', session_id: sid, rows: '.r', fields: { i: '.' },
    } as SessionToolArgs, manager)
    assert.equal(r.ok, true)
    assert.equal((r.rows as unknown[]).length, 500, 'full page rows are returned')
    assert.equal(r.count, 500, 'count must match rows.length')
    assert.equal(r.total, 500, 'total is preserved')
    assert.equal(r.has_more, false, 'has_more is preserved')
    const text = renderSessionResult(r)
    assert.equal(text.split('\n').filter((line) => line.startsWith('  {"i":')).length, 20)
    assert.ok(text.includes('… +480 more'), text)
    assert.ok(text.includes('total=500 · offset=20 for the next page'), text)
  })
})

test('wire 稀疏语义与旧键序冻结（act / drive 族）', () => {
  const wire = (input: Record<string, unknown>): string => {
    const got = readBridgeCall(input)
    assert.equal(got.ok, true, JSON.stringify(got))
    if (!got.ok) return ''
    assert.equal(got.value.kind, 'forward')
    return JSON.stringify(got.value.kind === 'forward' ? got.value.wire : {})
  }
  assert.equal(wire({ op: 'act', session_id: 's1', act_op: 'click', target: '#a' }), '{"type":"act","op":"click","target":"#a"}')
  assert.equal(
    wire({ op: 'act', session_id: 's1', act_op: 'scroll', target: 't', on_ambiguous: 'act', value: 'v', to: 'bottom', by: 2, selector: '#c', screenshot: true, rehydrate_rescan: true, post: true }),
    '{"type":"act","op":"scroll","target":"t","onAmbiguous":"act","value":"v","to":"bottom","by":2,"selector":"#c","screenshot":true,"rehydrateRescan":true,"post":true}',
  )
  assert.equal(wire({ op: 'drive', session_id: 's1' }), '{"type":"drive"}')
  assert.equal(
    wire({ op: 'drive', session_id: 's1', goal: '  x  ', max_steps: 3, final_signal: { css_exists: '#done' }, intent: { a: 1 }, policy: {}, row_facts: { a: 1 }, conf_floor: 0.5, expect_url: '/d', expect_arrival: '/d', driver: 'agent', slots: { k: 'v' } }),
    '{"type":"drive","goal":"x","max_steps":3,"final_signal":{"css_exists":"#done"},"intent":{"a":1},"policy":{},"row_facts":{"a":1},"conf_floor":0.5,"expect_url":"/d","expect_arrival":"/d","driver":"agent","slots":{"k":"v"}}',
  )
  assert.equal(wire({ op: 'drive_command', session_id: 's1', cmd: 'resume' }), '{"type":"driveCommand","cmd":"resume"}')
  assert.equal(
    wire({ op: 'drive_command', session_id: 's1', cmd: 'resume', signal: { css_exists: '#a' }, hint: 'h', value: 'v', target: 't', goal: 'g', url: 'u', note: 'n', skip: true, extend_steps: 2 }),
    '{"type":"driveCommand","cmd":"resume","signal":{"css_exists":"#a"},"hint":"h","value":"v","target":"t","goal":"g","url":"u","note":"n","skip":true,"extend_steps":2}',
  )
  assert.equal(
    wire({ op: 'drive_command', session_id: 's1', cmd: 'answer', consult_id: 'c', answer: 'approve', reason: 'r' }),
    '{"type":"driveCommand","cmd":"answer","consult_id":"c","answer":"approve","reason":"r"}',
  )
  assert.equal(wire({ op: 'drive_status', session_id: 's1' }), '{"type":"driveStatus"}')
  assert.equal(wire({ op: 'drive_close', session_id: 's1' }), '{"type":"driveClose"}')
})
