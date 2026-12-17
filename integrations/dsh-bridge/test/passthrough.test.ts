/**
 * 桥层透传回归 harness（BACKLOG §15）：`node --test` + fake-engine JSONL 缝
 * （SessionManager 的 `spawnArgv` 测试缝——真跑桥面投影代码，不经网络、不启浏览器）。
 *
 * 断言组（白名单投影丢字段类回归在此被拦——wide_scan 桥面不可达事故的回归面）：
 *   1. act 失败 `wide_scan` 有界透传：hint 行优先、≤40 行、tag/label/hint clip、pool_size 如实、
 *      引擎不带键 = 桥结果缺键（形状不变）；
 *   2. `ambiguity` 两面：失败面 `ambiguityEvidence`（≤5 行 + suggested_hint ≤200）与成功面
 *      `matched_others`（≤3 行）+ 弱档标记；
 *   3. snapshot `window` 审计块（windowAudit/dedup_dropped）有界透传 + 缺键形状不变；
 *   4. open/goto 基础往返（成功形状 + engineFailure 投影）。
 *
 * 运行：`npm run bridge:test`（主仓 check 链一步；离线、进程内、确定性）。设计纪律：
 * fake-engine 经 stdio 管道子进程驱动——本仓探针已验证该形态可行；若某环境管道受限
 * （EPERM），该环境应改跑 stdio inherit + 文件中转的等价形态，不改断言语义。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { SessionManager, handleSessionTool } from '../src/session.ts'
import {
  attachSessionScreenshot, renderSessionContent, renderSessionResult, sessionImageBlock,
} from '../src/index.ts'
import {
  BRIDGE_EVIDENCE_EXPLORE_FIELDS,
  BRIDGE_EVIDENCE_EXPLORE_OPTIONAL,
} from '../src/session-contract.generated.ts'
import type { BridgeOptions } from '../src/bridge.ts'
import type { SessionToolArgs } from '../src/session.ts'

const REPO = path.resolve(import.meta.dirname, '..', '..', '..')
const FAKE = path.join(import.meta.dirname, 'fake-engine.cjs')

interface Route { type?: string; targetIncludes?: string; urlIncludes?: string; lineIncludes?: string; respond: Record<string, unknown>; silent?: boolean; delayMs?: number }
interface Scenario {
  autoOpen?: Record<string, unknown>
  routes?: Route[]
  /** 覆盖 open 参数（`open{goal}` 入场委托用例）。 */
  openArgs?: Partial<SessionToolArgs>
  /** open 预期失败（委托驾驶把引擎带死）：harness 不再断言 open.ok。 */
  openFails?: boolean
  /** 整条 fake 进程不回应（看门狗用例）。 */
  silent?: boolean
  /** 定期吐无 id 的 unsolicited 行（看门狗续期用例）。 */
  progress?: { everyMs?: number; lines?: Array<Record<string, unknown>> }
  /** 管理器选项覆盖（watchdogMs/reaperMs/idleMs/pendingMaxMs 才能测）。 */
  manager?: { watchdogMs?: number; reaperMs?: number; idleMs?: number; pendingMaxMs?: number }
  /** 部署层有头（`Config.headful=true`）：验证 headless 提示不落到有头会话。 */
  bridgeHeadful?: boolean
}

interface Harness {
  sid: string
  /** open 的原始返回（软默认提示等只在 open 结果上出现，测试需要原样断言）。 */
  open: Record<string, unknown>
  call(args: Partial<SessionToolArgs>): Promise<Record<string, unknown>>
  dispose(): Promise<void>
}

/** 起一个挂 fake-engine 的管理器（scenario 落盘到临时目录，env 注入；用完 dispose）。 */
async function withHarness(scenario: Scenario, body: (h: Harness) => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-bridge-test-'))
  // 真 CLI 由 --url argv 自行 open：fake 必须在 spawn 后主动发出无 id 的 auto-open 响应
  //（readyWaiter 等它）；scenario 未给 = 缺省成功 open（个别测试可覆盖）。
  const full: Scenario = {
    autoOpen: { ok: true, url: 'http://fixture.local/page', hosts: ['fixture.local'] },
    ...scenario,
  }
  const scenarioPath = path.join(dir, 'scenario.json')
  fs.writeFileSync(scenarioPath, JSON.stringify(full))
  const bridge = {
    repoPath: dir, nodeBin: process.execPath, timeoutMs: 60_000, allowDangerous: false,
    toolPrefix: 'amberflow', envMode: 'inherit', forwardEnv: [],
    decisionModel: { endpoint: '', apiKey: '', model: '' },
    headful: scenario.bridgeHeadful === true, appsEnv: {},
  } as unknown as BridgeOptions
  const manager = new SessionManager({
    bridge,
    evidenceRoot: path.join(dir, 'evidence'),
    idleMs: scenario.manager?.idleMs ?? 60_000,
    ...(scenario.manager?.watchdogMs === undefined ? {} : { watchdogMs: scenario.manager.watchdogMs }),
    ...(scenario.manager?.reaperMs === undefined ? {} : { reaperMs: scenario.manager.reaperMs }),
    ...(scenario.manager?.pendingMaxMs === undefined ? {} : { pendingMaxMs: scenario.manager.pendingMaxMs }),
    env: { AF_FAKE_SCENARIO: scenarioPath, AF_FAKE_TRACE: path.join(dir, 'fake-trace.log') },
    spawnArgv: () => [process.execPath, FAKE],
  })
  try {
    const open = await handleSessionTool({
      op: 'open', url: 'http://fixture.local/page', ...(scenario.openArgs ?? {}),
    } as SessionToolArgs, manager)
    if (scenario.openFails !== true) assert.equal(open.ok, true, `open must succeed: ${JSON.stringify(open)}`)
    const sid = String(open.session_id)
    await body({
      sid,
      open,
      call: (args) => handleSessionTool({ ...args, session_id: sid } as SessionToolArgs, manager),
      dispose: () => manager.dispose(),
    })
  } finally {
    await manager.dispose()
    // teardown 自证：dispose 之后不得再有活着的引擎子进程（残留 = bridge:test 不退出）。
    assert.equal(manager.liveChildCount(), 0, 'dispose must reap every engine child (no teardown leak)')
  }
}

const wideScanResponse = (rows: Array<Record<string, unknown>>): Record<string, unknown> => ({
  ok: false, code: 'target_not_found', reason: 'no match', executed: false,
  url: 'http://fixture.local/page',
  wide_scan: { window: 128, pool_size: 45, candidates: rows },
})

/** 最小合法 PNG（1x1）：只为过截图签名/字节检查，不经过真实附件服务解码。 */
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
)

test('wide_scan：hint 行优先 + ≤40 行裁剪 + clip + pool_size 如实', async () => {
  const rows: Array<Record<string, unknown>> = [{ ref: 'e0', tag: 'button', label: 'x'.repeat(60) }]
  for (let i = 1; i < 50; i++) rows.push({ ref: `e${i}`, tag: 'button', label: `row-${i}` })
  rows.push({ ref: 'eZ', tag: 'button', label: '结账', hint: 'h'.repeat(300) })   // hint 行在末尾：桥应提到首位
  await withHarness({
    routes: [{ type: 'act', targetIncludes: 'missing', respond: wideScanResponse(rows) }],
  }, async (h) => {
    const r = await h.call({ op: 'act', act_op: 'click', target: 'missing-target' })
    assert.equal(r.ok, false)
    assert.equal(r.code, 'target_not_found')
    const w = r['wide_scan'] as Record<string, unknown>
    assert.ok(w !== undefined, 'wide_scan must reach the bridge result')
    assert.equal(w['window'], 128)
    assert.equal(w['pool_size'], 45, 'pool_size must keep the unfiltered total')
    const out = w['candidates'] as Array<Record<string, unknown>>
    assert.equal(out.length, 40, 'candidates must be capped at 40 rows')
    assert.equal((out[0] as Record<string, unknown>)['ref'], 'eZ', 'hint-bearing row must be surfaced first')
    assert.equal(String((out[0] as Record<string, unknown>)['hint']).length, 200, 'hint must be clipped to 200')
    assert.ok(String((out[0] as Record<string, unknown>)['label']).length <= 40, 'label must be clipped to 40')
  })
})

test('wide_scan：引擎不带键 = 桥结果缺键（形状不变）', async () => {
  await withHarness({
    routes: [{ type: 'act', targetIncludes: 'nomal', respond: { ok: false, code: 'action_failed', reason: 'probe failed', executed: false, url: 'http://fixture.local/page' } }],
  }, async (h) => {
    const r = await h.call({ op: 'act', act_op: 'click', target: 'nomal-target' })
    assert.equal(r.code, 'action_failed')
    assert.ok(!('wide_scan' in r), 'no engine key = no bridge key')
  })
})

test('ambiguity：失败面证据有界透传（≤5 行 + suggested_hint ≤200）', async () => {
  await withHarness({
    routes: [{
      type: 'act', targetIncludes: 'amb',
      respond: {
        ok: false, code: 'target_ambiguous', executed: false, url: 'http://fixture.local/page',
        ambiguity: {
          target: 'amb-target', source: 'pool', tier: 0, would_act_ref: 'e3',
          candidates_total: 8, truncated: false,
          candidates: Array.from({ length: 7 }, (_, i) => ({
            ref: `e${i}`, tag: 'button', label: `订票-${i}`, same_label: true,
            suggested_hint: `订票 row-index:${i + 1}`,
          })),
        },
      },
    }],
  }, async (h) => {
    const r = await h.call({ op: 'act', act_op: 'click', target: 'amb-target' })
    assert.equal(r.code, 'target_ambiguous')
    const amb = r['ambiguity'] as Record<string, unknown>
    assert.ok(amb !== undefined, 'ambiguity must reach the bridge result')
    const rows = amb['candidates'] as Array<Record<string, unknown>>
    assert.ok(rows.length <= 5, `candidates must be capped at 5, got ${rows.length}`)
    for (const row of rows) {
      assert.ok(String(row['suggested_hint']).length <= 200, 'suggested_hint must be clipped to 200')
    }
  })
})

test('ambiguity：成功面 matched_others ≤3 + 弱档标记', async () => {
  await withHarness({
    routes: [{
      type: 'act', targetIncludes: 'weakok',
      respond: {
        ok: true, executed: true, ref: 'e1', how: 'clicked', changed: true,
        url: 'http://fixture.local/page',
        matched_others: [
          { ref: 'e2', tag: 'button', class: 'btn-a', label: '关闭' },
          { ref: 'e3', tag: 'button', class: 'btn-b', label: '关闭' },
          { ref: 'e4', tag: 'div', class: 'btn-c', label: '关闭' },
          { ref: 'e5', tag: 'span', class: 'btn-d', label: '关闭' },
        ],
        hint_kind: 'bare', hint_tier: 3, hint_suspicious: true,
      },
    }],
  }, async (h) => {
    const r = await h.call({ op: 'act', act_op: 'click', target: 'weakok-target' })
    assert.equal(r.ok, true)
    assert.equal(r.ref, 'e1')
    const others = r['matched_others'] as Array<Record<string, unknown>>
    assert.ok(Array.isArray(others) && others.length === 3, `matched_others must be capped at 3, got ${others.length}`)
    assert.equal(r['hint_kind'], 'bare')
    assert.equal(r['hint_tier'], 3)
    assert.equal(r['hint_suspicious'], true)
  })
})

test('snapshot window：windowAudit/dedup_dropped 有界透传', async () => {
  await withHarness({
    routes: [{
      type: 'snapshot',
      respond: {
        ok: true, url: 'http://fixture.local/page', title: 'Fixture',
        snapshot_file: 'snapshot-1.json', pool_file: 'pool-1.json',
        counts: { pool: 64, text_chars: 1200, frames: 1 },
        window: {
          visible_interactive: 96, shown: 64, out_of_window_total: 12,
          out_of_window: [{ tag: 'a', label: '页脚链接', prio: 2, bucket: 'contentNear' }],
          dedup_dropped: [
            { tag: 'button', label: '登录', why: 'label-dup' },
            { tag: 'i', label: '', why: 'empty-child' },
          ],
          surface_counts: { 'native-control': 80, 'aria-role': 5 },
        },
      },
    }],
  }, async (h) => {
    const withWindow = await h.call({ op: 'snapshot' })
    const w = withWindow['window'] as Record<string, unknown>
    assert.ok(w !== undefined, 'window audit must reach the bridge snapshot result')
    assert.equal(w['visible_interactive'], 96)
    assert.equal(w['out_of_window_total'], 12)
    const drops = w['dedup_dropped'] as Array<Record<string, unknown>>
    assert.equal(drops.length, 2)
    assert.equal(drops[0]['why'], 'label-dup')
    assert.equal((w['surface_counts'] as Record<string, number>)['native-control'], 80)
  })
})

test('snapshot window：引擎不带键 = 桥结果缺键（形状不变）', async () => {
  await withHarness({
    routes: [{
      type: 'snapshot',
      respond: { ok: true, url: 'http://fixture.local/plain', title: 'Plain', snapshot_file: 's.json', pool_file: 'p.json', counts: { pool: 3 } },
    }],
  }, async (h) => {
    const without = await h.call({ op: 'snapshot' })
    assert.ok(!('window' in without), 'no engine key = no bridge key')
    assert.equal((without['counts'] as Record<string, unknown>)['pool'], 3)
  })
})

/* ---- 4.2 `snapshot{screenshot:true}` 内联截图：文本提示 + image block ---- */

test('snapshot 内联截图：screenshot_image → 文本内联提示 + 第二个 image block', () => {
  const shot = {
    attachmentId: 'sha256:abc123', mediaType: 'image/png', bytes: 1234, width: 800, height: 600,
  }
  const value: Record<string, unknown> = {
    ok: true, op: 'snapshot', session_id: 's-1', url: 'http://fixture.local/page',
    snapshot_file: 'snapshot-2.json', pool_file: 'pool-2.json',
    screenshot_file: '/tmp/evidence/snapshot-2.png', screenshot_image: shot,
  }
  const content = renderSessionContent(value)
  assert.equal(content.length, 2, 'text block + image block')
  const text = (content[0] as { type: 'text'; text: string }).text
  assert.ok(text.includes('screenshot: /tmp/evidence/snapshot-2.png (attached inline — no read_image needed)'))
  assert.equal(text.includes('screenshot_image'), false, 'the machine key is not rendered as text')
  assert.deepEqual(content[1], { type: 'image', attachment: shot })
  assert.deepEqual(sessionImageBlock(value), content[1])
  // name/originalDimensions 与 DSH imageRefFromValue 同形保留（附件库归一化降采样时会带后者）。
  const rich = { ...shot, name: 'snapshot-2.png', originalDimensions: { width: 1600, height: 1200 } }
  assert.deepEqual(sessionImageBlock({ ...value, screenshot_image: rich }), { type: 'image', attachment: rich })
})

test('snapshot 内联截图：无/坏 screenshot_image = 旧文本（无内联提示、无 image block）', () => {
  const value: Record<string, unknown> = {
    ok: true, op: 'snapshot', session_id: 's-1', url: 'http://fixture.local/page',
    snapshot_file: 'snapshot-2.json', pool_file: 'pool-2.json',
    screenshot_file: '/tmp/evidence/snapshot-2.png',
  }
  const content = renderSessionContent(value)
  assert.equal(content.length, 1, 'no ref = text only')
  const text = (content[0] as { type: 'text'; text: string }).text
  assert.equal(
    text,
    'ok snapshot [s-1]: http://fixture.local/page\nsnapshot: snapshot-2.json\npool: pool-2.json'
      + '\nscreenshot: /tmp/evidence/snapshot-2.png',
    'the legacy screenshot line stays byte-for-byte when no image rides along',
  )
  assert.equal(text.includes('attached inline'), false)
  assert.equal(sessionImageBlock(value), undefined)
  // 畸形引用/非法媒体类型/缺字段/零尺寸都不能伪装成可内联图片。
  for (const bad of [
    null,
    {},
    { attachmentId: 'x', mediaType: 'image/svg+xml', bytes: 1, width: 1, height: 1 },
    { attachmentId: 'x', mediaType: 'image/png', bytes: 0, width: 1, height: 1 },
    { attachmentId: 'x', mediaType: 'image/png', bytes: 1, width: 1 },
  ]) {
    const malformed = { ...value, screenshot_image: bad }
    assert.equal(sessionImageBlock(malformed), undefined, `malformed ref must not inline: ${JSON.stringify(bad)}`)
    assert.equal(renderSessionContent(malformed).length, 1)
  }
  // 普通 snapshot（无 screenshot 参数）不出现 screenshot 行。
  const plain = renderSessionContent({ ...value, screenshot_file: undefined })
  assert.equal(plain.length, 1)
  assert.equal((plain[0] as { type: 'text'; text: string }).text.includes('screenshot:'), false)
})

test('act 失败截图：路径进文本；有 ref 时同一行加内联提示并带 image block', () => {
  const failure: Record<string, unknown> = {
    ok: false, op: 'act', session_id: 's-1', code: 'target_not_found', reason: 'no match',
    screenshot_file: '/tmp/evidence/act-1-failure.png',
  }
  const plain = renderSessionContent(failure)
  assert.equal(plain.length, 1)
  const plainText = (plain[0] as { type: 'text'; text: string }).text
  assert.ok(plainText.includes('\nscreenshot: /tmp/evidence/act-1-failure.png'), 'failure path fact is visible')
  assert.equal(plainText.includes('attached inline'), false)
  const inlined = renderSessionContent({
    ...failure,
    screenshot_image: { attachmentId: 'sha256:act', mediaType: 'image/png', bytes: 10, width: 2, height: 2 },
  })
  assert.equal(inlined.length, 2)
  assert.ok((inlined[0] as { type: 'text'; text: string }).text.includes(
    'screenshot: /tmp/evidence/act-1-failure.png (attached inline — no read_image needed)',
  ))
})

test('attachSessionScreenshot：读 PNG 存附件并返回 ref（不改写旧值）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-inline-'))
  try {
    const file = path.join(dir, 'snapshot-7.png')
    fs.writeFileSync(file, PNG_1X1)
    const saved: Array<Record<string, unknown>> = []
    const store = {
      async saveImage(input: { data: Uint8Array; mediaType: string; name?: string }) {
        saved.push({ bytes: input.data.byteLength, mediaType: input.mediaType, name: input.name })
        return {
          attachmentId: 'sha256:inline-7', mediaType: 'image/png',
          bytes: input.data.byteLength, width: 1, height: 1, name: input.name,
        }
      },
    }
    const ctx = { get: (name: string) => (name === 'attachments' ? store : undefined) }
    const value: Record<string, unknown> = {
      ok: true, op: 'snapshot', session_id: 's-1', url: 'http://fixture.local/page',
      snapshot_file: 'snapshot-7.json', pool_file: 'pool-7.json', screenshot_file: file,
    }
    const out = await attachSessionScreenshot(value, ctx)
    assert.deepEqual(saved, [{ bytes: PNG_1X1.byteLength, mediaType: 'image/png', name: 'snapshot-7.png' }])
    assert.deepEqual(out['screenshot_image'], {
      attachmentId: 'sha256:inline-7', mediaType: 'image/png',
      bytes: PNG_1X1.byteLength, width: 1, height: 1, name: 'snapshot-7.png',
    })
    assert.equal(out['screenshot_file'], file, 'the path fact stays')
    assert.equal('screenshot_image' in value, false, 'the old value object is not mutated')
    const content = renderSessionContent(out)
    assert.equal(content.length, 2, 'text hint and image block come from the same ref')
    assert.ok((content[0] as { type: 'text'; text: string }).text.includes('(attached inline — no read_image needed)'))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('attachSessionScreenshot：无服务/文件缺失/非 PNG/超限/存档拒绝都退回旧值（不抛）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-inline-fallback-'))
  try {
    const png = path.join(dir, 'ok.png')
    fs.writeFileSync(png, PNG_1X1)
    const notPng = path.join(dir, 'not.png')
    fs.writeFileSync(notPng, Buffer.from('not a png'))
    const huge = path.join(dir, 'huge.png')
    const fd = fs.openSync(huge, 'w')
    fs.ftruncateSync(fd, 5 * 1024 * 1024 + 1)
    fs.closeSync(fd)
    const value: Record<string, unknown> = {
      ok: true, op: 'snapshot', session_id: 's-1', url: 'http://fixture.local/page',
      snapshot_file: 'snapshot-1.json', pool_file: 'pool-1.json', screenshot_file: png,
    }
    let saves = 0
    const okStore = {
      async saveImage() {
        saves += 1
        return { attachmentId: 'sha256:x', mediaType: 'image/png', bytes: PNG_1X1.byteLength, width: 1, height: 1 }
      },
    }
    const noService = await attachSessionScreenshot(value, { get: () => undefined })
    assert.equal(noService, value, 'no service = the exact old value')
    assert.equal('screenshot_image' in noService, false, 'no key is invented')
    const wrongService = await attachSessionScreenshot(value, {
      get: (name: string) => (name === 'attachments' ? {} : undefined),
    })
    assert.equal(wrongService, value, 'a service without saveImage is not used')
    const missing = await attachSessionScreenshot({ ...value, screenshot_file: path.join(dir, 'nope.png') }, { get: () => okStore })
    assert.equal('screenshot_image' in missing, false)
    const nonPng = await attachSessionScreenshot({ ...value, screenshot_file: notPng }, { get: () => okStore })
    assert.equal('screenshot_image' in nonPng, false)
    const oversized = await attachSessionScreenshot({ ...value, screenshot_file: huge }, { get: () => okStore })
    assert.equal('screenshot_image' in oversized, false)
    assert.equal(saves, 0, 'none of the rejected files reached saveImage')
    const failingStore = { saveImage: async () => { throw new Error('IMAGE_TOO_LARGE') } }
    const failed = await attachSessionScreenshot(value, { get: () => failingStore })
    assert.equal(failed, value, 'a save rejection leaves the old value intact')
    assert.equal('screenshot_image' in failed, false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('snapshot screenshot：无 attachments 时 handleSessionTool 保留 screenshot_file 旧形状', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-snapshot-shot-'))
  try {
    const png = path.join(dir, 'snapshot-1.png')
    fs.writeFileSync(png, PNG_1X1)
    await withHarness({
      routes: [{
        type: 'snapshot',
        respond: {
          ok: true, url: 'http://fixture.local/page', title: 'Fixture',
          snapshot_file: 'snapshot-1.json', pool_file: 'pool-1.json',
          screenshot_file: png, counts: { pool: 4 },
        },
      }],
    }, async (h) => {
      const r = await h.call({ op: 'snapshot', screenshot: true })
      assert.equal(r['screenshot_file'], png, 'the path fact survives')
      assert.equal('screenshot_image' in r, false, 'handleSessionTool stays attachment-free; execute enriches')
      const content = renderSessionContent(r)
      assert.equal(content.length, 1, 'no inline image without the ref')
      const text = (content[0] as { type: 'text'; text: string }).text
      assert.ok(text.endsWith(`\nscreenshot: ${png}`), 'the legacy text line is unchanged')
      assert.equal(text.includes('attached inline'), false)
    })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('snapshot 缺省截图：缺省发 screenshot:true 并带 screenshot_file，attachments 自动附图；screenshot:false 关闭', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-snapshot-default-shot-'))
  try {
    const png = path.join(dir, 'snapshot-1.png')
    fs.writeFileSync(png, PNG_1X1)
    await withHarness({
      routes: [
        {
          type: 'snapshot', lineIncludes: '"screenshot":true',
          respond: {
            ok: true, url: 'http://fixture.local/page', title: 'Fixture',
            snapshot_file: 'snapshot-1.json', pool_file: 'pool-1.json',
            screenshot_file: png, counts: { pool: 4 },
          },
        },
        {
          type: 'snapshot', lineIncludes: '"screenshot":false',
          respond: {
            ok: true, url: 'http://fixture.local/page', title: 'Fixture',
            snapshot_file: 'snapshot-2.json', pool_file: 'pool-2.json', counts: { pool: 4 },
          },
        },
      ],
    }, async (h) => {
      const r = await h.call({ op: 'snapshot' })
      assert.equal(r['screenshot_file'], png, 'default snapshot must request + return screenshot_file')
      const saved: Array<Record<string, unknown>> = []
      const store = {
        async saveImage(input: { data: Uint8Array; mediaType: string; name?: string }) {
          saved.push({ bytes: input.data.byteLength, mediaType: input.mediaType, name: input.name })
          return {
            attachmentId: 'sha256:default-shot', mediaType: 'image/png',
            bytes: input.data.byteLength, width: 1, height: 1, name: input.name,
          }
        },
      }
      const out = await attachSessionScreenshot(r, { get: (name: string) => (name === 'attachments' ? store : undefined) })
      assert.equal((out['screenshot_image'] as Record<string, unknown> | undefined)?.['attachmentId'], 'sha256:default-shot')
      assert.equal(saved.length, 1, 'default screenshot is auto-attached when attachments is mounted')
      const content = renderSessionContent(out)
      assert.equal(content.length, 2, 'text hint + image block')
      assert.ok((content[0] as { type: 'text'; text: string }).text.includes('(attached inline — no read_image needed)'))
      const off = await h.call({ op: 'snapshot', screenshot: false })
      assert.equal('screenshot_file' in off, false, 'explicit screenshot:false still disables the screenshot')
      assert.equal((renderSessionContent(off)[0] as { type: 'text'; text: string }).text.includes('screenshot:'), false)
    })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('open/goto：基础往返 + engineFailure 投影', async () => {
  await withHarness({
    routes: [
      { type: 'goto', urlIncludes: 'page2', respond: { ok: true, url: 'http://fixture.local/page2', title: 'Page 2' } },
      { type: 'goto', urlIncludes: 'dead', respond: { ok: false, code: 'unreachable', reason: 'page.goto: net::ERR' } },
    ],
  }, async (h) => {
    const ok = await h.call({ op: 'goto', url: 'http://fixture.local/page2' })
    assert.equal(ok.ok, true)
    assert.equal(ok.url, 'http://fixture.local/page2')
    assert.equal(ok.title, 'Page 2')
    const fail = await h.call({ op: 'goto', url: 'http://fixture.local/dead' })
    assert.equal(fail.ok, false)
    assert.equal(fail.code, 'unreachable')
    assert.equal(fail['session_alive'], true)
    assert.ok(typeof fail.reason === 'string' && fail.reason.length > 0)
  })
})

/* ---- 4.5 `amberflow_session` 的 drive 扩展：与 session 共用同一 page 的 pilot 驾驶 ---- */

test('session drive：参数闭集（goal/max_steps/driver/cmd/conf_floor）', async () => {
  await withHarness({}, async (h) => {
    // 不带 goal 不再本地拒绝：透传引擎（缺省 fake 回 ok:true）。
    const noGoal = await h.call({ op: 'drive' })
    assert.equal(noGoal.ok, true, 'goal-less drive is forwarded to the engine, not rejected by the bridge')
    const badSteps = await h.call({ op: 'drive', goal: 'open detail', max_steps: 0 })
    assert.equal(badSteps.code, 'config_error')
    const badDriver = await h.call({ op: 'drive', goal: 'open detail', driver: 'wizard' as never })
    assert.equal(badDriver.code, 'config_error')
    const badFloor = await h.call({ op: 'drive', goal: 'open detail', conf_floor: 2 })
    assert.equal(badFloor.code, 'config_error')
    const badCmd = await h.call({ op: 'drive_command', cmd: 'fly' as never })
    assert.equal(badCmd.code, 'config_error')
  })
})

test('session drive：expect_arrival 声明式到站上桥（host+path 命中即停，不付模型票）', async () => {
  // 线路按**原始请求行**匹配：桥没把 expect_arrival 放进 body 时这条路由不命中，
  // 缺省 fake 回 {ok:true}——`status` 断言就会红（证明真的透传，而不是桥自造键）。
  await withHarness({
    routes: [{
      type: 'drive',
      lineIncludes: '"expect_arrival":"/maps"',
      respond: {
        ok: true, status: 'handoff', stop_code: 'low_confidence', url: 'https://www.google.com/maps',
        steps: 2, model_asks: 0, pilot: true, attached: true, terminal: false,
        handoff: { step_id: 2, stop_code: 'low_confidence', url: 'https://www.google.com/maps' },
      },
    }],
  }, async (h) => {
    const r = await h.call({ op: 'drive', goal: 'switch to Maps', expect_arrival: '/maps' })
    assert.equal(r.ok, true)
    assert.equal(r.status, 'handoff', 'the declared arrival reaches the engine and stops there')
    assert.equal(r.stop_code, 'low_confidence', 'arrival keeps the existing stop code (arrival ≠ completion)')
    assert.equal(r.model_asks, 0, 'an arrival stop pays no model call')
    // 「给了但空」是桥本地 config_error（缺省才透传）。
    const empty = await h.call({ op: 'drive', goal: 'switch to Maps', expect_arrival: '   ' })
    assert.equal(empty.ok, false)
    assert.equal(empty.code, 'config_error')
  })
})

test('session drive：不带 goal 透传引擎（未决交接 → handoff_open，桥不本地拒绝）', async () => {
  await withHarness({
    routes: [{
      type: 'drive',
      respond: {
        ok: false, code: 'handoff_open', reason: 'a handoff is open; use drive_command to continue',
        status: 'handoff', stop_code: 'off_task_page', reused: true, terminal: false,
        handoff_open: { step_id: 4, stop_code: 'off_task_page', goal_digest: 'previous goal' },
        next: [
          'drive_command resume|redirect|finish|abort continues the open handoff on this session',
          'send drive with a new goal to drop this handoff and start the next segment',
        ],
      },
    }],
  }, async (h) => {
    const r = await h.call({ op: 'drive' })
    assert.equal(r.ok, false, 'the engine refusal is passed through (not a bridge-local config_error)')
    assert.equal(r.code, 'handoff_open', 'goal-less drive reaches the engine: handoff_open passthrough')
    assert.equal(r.reused, true)
    assert.equal((r.handoff_open as Record<string, unknown>)['stop_code'], 'off_task_page',
      'the open handoff echo is projected under its own key')
    assert.ok(Array.isArray(r.next) && (r.next as string[]).some((x) => x.includes('new goal')),
      'next explains the new-goal path')
    // 「给了但空」仍是桥本地 config_error（缺省才透传）。
    const empty = await h.call({ op: 'drive', goal: '   ' })
    assert.equal(empty.ok, false)
    assert.equal(empty.code, 'config_error')
  })
})

test('session drive：有界投影（白名单 + handoff/events 裁剪 + 不泄露池/槽值）', async () => {
  const handoff = {
    stop_code: 'low_confidence', step_id: 3, low_confidence_kind: 'observation-empty', url: 'http://fixture.local/page',
    why_stuck: { summary: 'low_confidence @ step 3 — 池里一个候选都没有', evidence: { inert_run: 0 } },
    what_would_unblock: ['resume 带 hint 点名', 'redirect 换目标', 'third', 'fourth'],
    evidence_refs: { screenshot: '/tmp/h3.png', dom: '/tmp/h3.dom.html', pool_snapshot: '/tmp/h3.pool.json', observe: '/tmp/h3.observe.json' },
    pool: ['LEAK'], candidates: ['LEAK'],
    // 路线事实（驾驶准入批次）：桥面必须转发并裁剪，下游才可按 route_kind 分派。
    stop_reason: 'account_wall_after', route_kind: 'account-wall', blocked_before_action: true,
    wall: { host: 'accounts.google.com', path: `/${'p'.repeat(400)}` },
    from_url: `http://fixture.local/${'u'.repeat(600)}`,
  }
  const events = Array.from({ length: 30 }, (_, i) => ({
    type: 'drive', step: i, op: 'click', target: `t-${i}`, ok: true, changed: i % 2 === 0,
    url: 'http://fixture.local/page', conf: 0.8, pool: ['LEAK'], candidates: ['LEAK'],
  }))
  await withHarness({
    routes: [{
      type: 'drive',
      respond: {
        ok: true, status: 'handoff', stop_code: 'low_confidence', url: 'http://fixture.local/detail',
        steps: 3, model_asks: 4, out_dir: '/tmp/pilot-run-1', session_id: 'engine-echo',
        pilot: true, attached: true, terminal: false,
        handoff, events, pool: ['LEAK'], candidates: ['LEAK'], slots: { secret: 'LEAK' },
      },
    }],
  }, async (h) => {
    const r = await h.call({ op: 'drive', goal: 'open the first detail', max_steps: 5, driver: 'model', expect_url: '/page' })
    assert.equal(r.ok, true)
    assert.equal(r.status, 'handoff')
    assert.equal(r.stop_code, 'low_confidence')
    assert.equal(r.url, 'http://fixture.local/detail')
    assert.equal(r.steps, 3)
    assert.equal(r.model_asks, 4)
    assert.equal(r.out_dir, '/tmp/pilot-run-1')
    assert.equal(r.session_id, h.sid, 'session_id is the join key, not the engine echo')
    assert.equal(r.op, 'drive')
    assert.equal(r.pilot, true)
    assert.equal(r.attached, true)
    assert.equal(r.terminal, false)
    const ho = r.handoff as Record<string, unknown>
    assert.equal(ho.step_id, 3)
    assert.equal(ho.low_confidence_kind, 'observation-empty',
      'the top-level classification reaches the caller (why_stuck.evidence is dropped wholesale)')
    assert.ok(String(ho.summary).length <= 300)
    // 路线事实：派生停因/页面级路线/动作前否决/墙面/回程 URL 都到得了 Agent；字符按 cap 裁剪。
    assert.equal(ho.stop_reason, 'account_wall_after')
    assert.equal(ho.route_kind, 'account-wall')
    assert.equal(ho.blocked_before_action, true)
    const wall = ho.wall as Record<string, unknown>
    assert.equal(wall.host, 'accounts.google.com')
    assert.ok(String(wall.path).length <= 201, 'wall path clipped to the contract cap')
    assert.ok(String(ho.from_url).length <= 401, 'from_url clipped to the contract cap')
    assert.equal((ho.what_would_unblock as string[]).length, 3, 'what_would_unblock capped at 3')
    assert.ok(!('pool' in ho) && !('candidates' in ho))
    const ev = r.events as Array<Record<string, unknown>>
    assert.equal(ev.length, 20, 'events capped at 20')
    assert.ok(!('pool' in ev[0]!) && !('candidates' in ev[0]!))
    assert.ok(!('pool' in r) && !('candidates' in r) && !('slots' in r), 'engine extras must not leak')
  })
})

test('session drive：结束态可见性（weak_picks/final_signal/conf_floor）有界投影', async () => {
  const handoff = {
    stop_code: 'needs_value', step_id: 2, goal_digest: 'find a restaurant',
    why_stuck: { summary: 'needs_value @ step 2', evidence: { needs_value: { key: 'q' } } },
    what_would_unblock: ['resume 带 value'],
    evidence_refs: { screenshot: '/tmp/h2.png' },
    final_signal: 'css_exists: #done', signal_source: 'predeclared',
    policy_refused: { key: 'delete', requested: 'click 删除全部数据', effective: 'denied' },
    precondition_named: { name: 'modal-blocking', evidence: 'unhittable:covered' },
    abstain_reason: 'needs-human-value',
    unblock_actions: [{ cmd: 'resume', args: { value: '<Search term>' } }],
    weak_picks: Array.from({ length: 8 }, (_, i) => ({
      step: i + 1, target: `t-${String(i)}`, conf: 0.1, picked_by: 'model', pool: ['LEAK'],
    })),
    pool: ['LEAK'],
  }
  await withHarness({
    routes: [
      { type: 'drive', respond: { ok: true, status: 'handoff', stop_code: 'needs_value', steps: 2, url: 'http://fixture.local/page', handoff } },
      { type: 'driveClose', respond: {
        ok: true, status: 'closed', closed: true,
        summary: { type: 'pilot_end', pilot: true, verified: false, proof: 'none', supervision: 'rescue', degraded: { reason: 'provider_degraded', since: 2, scope: 'run' }, effective_policy: { risk: { destructive: 'deny', waivers: [] }, completion: { attest: true } }, intent: { status: 'violated', constraints: [{ key: 'rating', status: 'violated', requested: 'gt 4.6', observed: '4.0 4.5' }] }, retries: 1, abstains: 2, precondition_named: 3, stop_code: 'needs_value', steps: 2, conf_floor: 0.2, max_steps: 5 },
      } },
    ],
  }, async (h) => {
    const r = await h.call({ op: 'drive', goal: 'find a restaurant' })
    const ho = r.handoff as Record<string, unknown>
    const picks = ho.weak_picks as Array<Record<string, unknown>>
    assert.ok(Array.isArray(picks), 'weak_picks reach the caller')
    assert.equal(picks.length, 6, 'weak_picks are capped at 6')
    assert.deepEqual(picks[0], { step: 1, target: 't-0', conf: 0.1, picked_by: 'model' },
      'weak pick rows are whitelisted (no pool/candidates leak)')
    assert.ok(!('pool' in picks[0]!))
    assert.equal(ho.final_signal, 'css_exists: #done', 'the declared end-state fact is visible')
    assert.equal(ho.signal_source, 'predeclared', 'the declared evidence source reaches the caller')
    assert.deepEqual(ho.policy_refused, { key: 'delete', requested: 'click 删除全部数据', effective: 'denied' },
      'the bounded policy refusal reaches the caller')
    assert.deepEqual(ho.precondition_named, { name: 'modal-blocking', evidence: 'unhittable:covered' },
      'the named precondition reaches the caller')
    assert.equal(ho.abstain_reason, 'needs-human-value', 'the abstain reason reaches the caller')
    assert.deepEqual(ho.unblock_actions, [{ cmd: 'resume', args: { value: '<Search term>' } }],
      'the structured unblock action reaches the caller')
    assert.equal(ho.goal_digest, 'find a restaurant', 'the active goal digest is echoed')
    const cl = await h.call({ op: 'drive_close' })
    const sm = cl.summary as Record<string, unknown>
    assert.equal(sm.conf_floor, 0.2, 'the effective floor scale reaches the caller')
    assert.equal(sm.verified, false, 'the acceptance flag reaches drive_close')
    assert.equal(sm.proof, 'none', 'the evidence source reaches drive_close')
    assert.deepEqual(sm.degraded, { reason: 'provider_degraded', since: 2, scope: 'run' },
      'the bounded degraded fact reaches drive_close')
    assert.equal(sm.supervision, 'rescue', 'the supervision level reaches drive_close')
    assert.equal(sm.retries, 1, 'the retry count reaches drive_close')
    assert.deepEqual(sm.intent, { status: 'violated', constraints: [{ key: 'rating', status: 'violated', requested: 'gt 4.6', observed: '4.0 4.5' }] },
      'the intent facts reach drive_close')
    assert.equal(sm.abstains, 2, 'the abstain count reaches drive_close')
    assert.equal(sm.precondition_named, 3, 'the precondition count reaches drive_close')
    assert.deepEqual(sm.effective_policy, {
      risk: { destructive: 'deny', waiver_count: 0 },
      completion: { attest: true },
      drift: { audit_every_n: null },
      budget: { max_steps: null },
      escalation: { on_provider_down: 'stop' },
    }, 'the compact effective policy reaches drive_close')
  })
})

test('session drive：consult 有界透传 + answer 闭集参数', async () => {
  await withHarness({
    routes: [
      { type: 'drive', lineIncludes: '"policy":{"completion":{"attest":true}}', respond: { ok: true, status: 'consult', steps: 2, url: 'http://fixture.local/detail',
        consult: { id: 'run-attest-2', kind: 'attest', question_digest: 'finish the walk',
          answer_set: ['approve', 'reject'], deadline_ms: 1700000000000, evidence: 'final signal held at step 2' } } },
      { type: 'driveCommand', lineIncludes: '"answer":"approve"', respond: {
        ok: true, status: 'done', stop_code: 'final_signal_held', verified: true, proof: 'predeclared',
        steps: 2, url: 'http://fixture.local/detail', command: { type: 'command_result', ok: true, answer: 'approved' } } },
    ],
  }, async (h) => {
    const step = await h.call({ op: 'drive', goal: 'finish the walk', policy: { completion: { attest: true } } })
    const consult = step.consult as Record<string, unknown>
    assert.equal(consult.kind, 'attest')
    assert.equal(consult.id, 'run-attest-2')
    assert.deepEqual(consult.answer_set, ['approve', 'reject'])
    const answered = await h.call({ op: 'drive_command', cmd: 'answer', consult_id: 'run-attest-2', answer: 'approve' })
    assert.equal(answered.ok, true)
    assert.equal(answered.status, 'done')
    assert.equal((answered.command as Record<string, unknown>).answer, 'approved')
    const bad = await h.call({ op: 'drive_command', cmd: 'answer', consult_id: 'run-attest-2', answer: 'yes' as never })
    assert.equal(bad.ok, false)
    assert.equal(bad.code, 'config_error')
  })
})

test('session drive：login_wall consult kind 透传（桥不吞新 kind）', async () => {
  await withHarness({
    routes: [
      { type: 'drive', respond: { ok: true, status: 'consult', steps: 0, url: 'http://fixture.local/dash',
        consult: { id: 'run-login-wall-0-1', kind: 'login_wall', question_digest: 'account wall before acting: Sign in',
          answer_set: ['approve', 'reject'], deadline_ms: 1700000000000, evidence: 'wall face /login.html' } } },
      { type: 'driveCommand', lineIncludes: '"answer":"reject"', respond: {
        ok: true, status: 'handoff', stop_code: 'off_task_page', steps: 0, url: 'http://fixture.local/dash',
        command: { type: 'command_result', ok: true, answer: 'rejected' } } },
    ],
  }, async (h) => {
    const step = await h.call({ op: 'drive' })
    assert.equal(step.ok, true)
    assert.equal(step.status, 'consult')
    assert.equal('stop_code' in step, false, 'a consult is not a stop')
    const consult = step.consult as Record<string, unknown>
    assert.equal(consult.kind, 'login_wall', 'the bridge keeps the new consult kind')
    assert.equal(consult.id, 'run-login-wall-0-1')
    assert.deepEqual(consult.answer_set, ['approve', 'reject'])
    const rejected = await h.call({ op: 'drive_command', cmd: 'answer', consult_id: 'run-login-wall-0-1', answer: 'reject' })
    assert.equal(rejected.ok, true)
    assert.equal(rejected.stop_code, 'off_task_page')
    assert.equal((rejected.command as Record<string, unknown>).answer, 'rejected')
  })
})

test('主驾默认：drive 之前 open/observe/act 各带入场提醒，首次 drive（done）后换成段级提醒', async () => {
  await withHarness({
    routes: [
      { type: 'observe', respond: { ok: true, url: 'http://fixture.local/page', elements: [], counts: { elements: 0 } } },
      { type: 'act', respond: { ok: true, changed: true } },
      { type: 'drive', respond: { ok: true, status: 'done', steps: 1, url: 'http://fixture.local/page' } },
    ],
  }, async (h) => {
    assert.equal(typeof h.open.advisory, 'string', 'the open result carries the next: prompt')
    const text = String(h.open.advisory)
    assert.ok(text.startsWith('next:'), 'the prompt is a copyable next step')
    assert.ok(text.includes('drive'), 'the prompt names drive as the product default')
    assert.ok(text.includes('read') && text.includes('extract'),
      'the prompt says data access stays available (drive is not either/or)')
    const observed = await h.call({ op: 'observe' })
    assert.ok(String(observed.advisory).includes('drive'), 'observe carries the prompt before the first drive')
    const act = await h.call({ op: 'act', act_op: 'click', target: '#x' })
    assert.ok(String(act.advisory).includes('drive'), 'act carries the prompt before the first drive')
    const drove = await h.call({ op: 'drive', goal: 'reach the dashboard' })
    assert.equal(drove.ok, true)
    assert.equal('advisory' in drove, false, 'the drive receipt itself never carries the hand-made-op advisory')
    const after = await h.call({ op: 'act', act_op: 'click', target: '#x' })
    // 入场提醒说的是「还没用过 drive」，段级提醒说的是「上一段结束了、下一段用新 goal」——两个
    // 不同事实。一次 done 之后必须换成后者，而不是两者都不给（这正是段终态之后的引导死胡同）。
    assert.ok(String(after.advisory).includes('segment is complete'),
      'after a done segment the receipt carries the segment-level reminder instead')
    assert.ok(String(after.advisory).includes('drive{goal:'),
      'the reminder names the copyable next-segment call')
    assert.equal(String(after.advisory).includes('product default'), false,
      'the entry prompt is gone; the segment reminder is a different fact (no two phrasings of one fact)')
  })
})

test('段终态：done 之后 observe/explore/act/read/extract 都带段级提醒，开新段即消失', async () => {
  await withHarness({
    routes: [
      { type: 'observe', respond: { ok: true, url: 'http://fixture.local/page', elements: [], counts: { elements: 0 } } },
      {
        type: 'explore', respond: {
          ok: true, url: 'http://fixture.local/page', page_route: 'on-route',
          pool: { size: 0, visible_interactive: 0, out_of_window_total: 0, dedup_dropped: 0 },
          candidates: [], candidates_total: 0, truncated: false, suggested: null,
          repeat: false, digest: 'aaaabbbbccccdddd', final_signal_held: false,
        },
      },
      { type: 'act', respond: { ok: true, changed: true, url: 'http://fixture.local/page' } },
      { type: 'read', respond: { ok: true, what: 'text', selector: '#x', value: 'v' } },
      { type: 'extract', respond: { ok: true, rows: [{ a: 1 }], count: 1, capped: false } },
      {
        type: 'drive', lineIncludes: '"goal":"first segment"', respond: {
          ok: true, status: 'done', steps: 2, segment: 2, url: 'http://fixture.local/maps', out_dir: '/tmp/pilot-1',
        },
      },
      {
        type: 'drive', lineIncludes: '"goal":"second segment"', respond: {
          ok: true, status: 'handoff', stop_code: 'low_confidence', steps: 1, url: 'http://fixture.local/maps',
          handoff: { step_id: 1, stop_code: 'low_confidence', why_stuck: { summary: 'x' } },
        },
      },
      {
        type: 'driveCommand', lineIncludes: '"cmd":"finish"', respond: {
          ok: true, status: 'done', steps: 3, url: 'http://fixture.local/maps',
        },
      },
    ],
  }, async (h) => {
    // 红线：未驾驶时的 read/extract 不带任何新键（无交接、无段终态的回执逐字节不变）。
    assert.equal('advisory' in (await h.call({ op: 'read', what: 'text', selector: '#x' })), false,
      'read before any drive is unchanged')
    assert.equal('advisory' in (await h.call({ op: 'extract', rows: '.row', fields: { a: '.' } })), false,
      'extract before any drive is unchanged')

    const drove = await h.call({ op: 'drive', goal: 'first segment' })
    assert.equal(drove.ok, true)
    assert.equal(drove.status, 'done')
    assert.equal(drove.segment, 2, 'the segment number still rides the structured receipt')
    assert.equal('advisory' in drove, false, 'the drive receipt is not re-adorned by the session-side hook')

    const calls: Array<[string, Record<string, unknown>]> = [
      ['observe', await h.call({ op: 'observe' })],
      ['explore', await h.call({ op: 'explore' })],
      ['act', await h.call({ op: 'act', act_op: 'click', target: '#next' })],
      ['read', await h.call({ op: 'read', what: 'text', selector: '#x' })],
      ['extract', await h.call({ op: 'extract', rows: '.row', fields: { a: '.' } })],
    ]
    for (const [label, result] of calls) {
      const advisory = String(result.advisory)
      assert.ok(advisory.startsWith('next:'), `${label} carries the segment-level reminder`)
      assert.ok(advisory.includes('the last drive segment is complete'), `${label}: the reminder names the ended segment`)
      assert.ok(advisory.includes('drive{goal:"<'), `${label}: it names the copyable next-segment call`)
      assert.ok(advisory.includes('act is one step, not a continuation'), `${label}: act stays one step`)
      assert.equal(advisory.includes('product default'), false,
        `${label}: the entry prompt is not reused (one fact, one phrasing)`)
      assert.ok(advisory.length <= 200, `${label}: the reminder stays bounded (${String(advisory.length)} chars)`)
      // 文本面是模型唯一能看见的部分：渲染必须带出同一行。
      assert.ok(renderSessionResult(result).includes(advisory), `${label}: the text face renders the reminder`)
    }

    // 带新 goal 的 drive = 下一段开始（这里停在未决交接，段尚未结束）：段级提醒随即消失。
    const nextSegment = await h.call({ op: 'drive', goal: 'second segment' })
    assert.equal(nextSegment.ok, true)
    assert.equal(nextSegment.status, 'handoff')
    assert.equal('advisory' in (await h.call({ op: 'observe' })), false,
      'an open handoff is a resumable segment, not an ended one — no new-segment reminder')

    // 段终态也可以由 drive_command finish 产生：同样进入段级提醒。
    const finished = await h.call({ op: 'drive_command', cmd: 'finish', signal: { css_exists: '#done' } })
    assert.equal(finished.ok, true)
    assert.equal(finished.status, 'done')
    assert.ok(String((await h.call({ op: 'read', what: 'text', selector: '#x' })).advisory).includes('the last drive segment is complete'),
      'a finish command ends the segment too; later ops point at the next segment')
  })
})

test('段终态：drive_terminal 之后的手工 op 也带段级提醒（段数用满/浏览器已死不置位）', async () => {
  await withHarness({
    routes: [
      {
        // 无 goal 的段终态探测：段已结束，新 goal 就是下一段入口。
        type: 'drive', respond: {
          ok: false, code: 'drive_terminal',
          reason: 'the pilot driver segment is terminal (done/aborted); send drive with a new goal to start the next segment, or start a new session',
          stop_code: 'final_signal_held',
        },
      },
      { type: 'observe', respond: { ok: true, url: 'http://fixture.local/page', elements: [], counts: { elements: 0 } } },
    ],
  }, async (h) => {
    const r = await h.call({ op: 'drive' })
    assert.equal(r.ok, false)
    assert.equal(r.code, 'drive_terminal')
    const observed = await h.call({ op: 'observe' })
    assert.ok(String(observed.advisory).includes('the last drive segment is complete'),
      'a terminal probe is a segment end; the hand-made op still points at the next segment')
  })
  await withHarness({
    routes: [
      {
        // 带 goal 仍被拒 = 段数用满（MAX_SEGMENTS）或浏览器已死：下一段不可达。
        type: 'drive', respond: {
          ok: false, code: 'drive_terminal',
          reason: 'the pilot driver has run its maximum of 4 segments (MAX_SEGMENTS); start a new session to drive again',
          stop_code: 'final_signal_held',
        },
      },
      { type: 'observe', respond: { ok: true, url: 'http://fixture.local/page', elements: [], counts: { elements: 0 } } },
    ],
  }, async (h) => {
    const r = await h.call({ op: 'drive', goal: 'one more segment' })
    assert.equal(r.ok, false)
    assert.equal(r.code, 'drive_terminal')
    const afterMax = await h.call({ op: 'observe' })
    assert.equal(String(afterMax.advisory).includes('the last drive segment is complete'), false,
      'when a new segment is unreachable the op must not advertise one (the terminal receipt owns the close→open path)')
  })
  await withHarness({
    routes: [
      {
        // 运行终态（browser_dead）：会话不可用，同样不广告下一段。
        type: 'drive', respond: {
          ok: false, code: 'drive_terminal', reason: 'the pilot driver is terminal (browser_dead); start a new session to drive again',
          stop_code: 'browser_dead',
        },
      },
      { type: 'observe', respond: { ok: true, url: 'http://fixture.local/page', elements: [], counts: { elements: 0 } } },
    ],
  }, async (h) => {
    const r = await h.call({ op: 'drive' })
    assert.equal(r.code, 'drive_terminal')
    const afterDead = await h.call({ op: 'observe' })
    assert.equal(String(afterDead.advisory).includes('the last drive segment is complete'), false,
      'a dead run has no next segment to advertise')
  })
})

test('explore：只读测量回执有界、自报截断，且不置 driveStarted', async () => {
  const long = 'y'.repeat(400)
  await withHarness({
    routes: [
      {
        // 只给必选键：任何 optional 键都不出现（键集断言必须先读表，见 BRIDGE_EVIDENCE_EXPLORE_OPTIONAL）。
        type: 'explore', lineIncludes: 'minimal',
        respond: {
          ok: true, url: 'http://fixture.local/m', page_route: 'on-route',
          pool: { size: 1, visible_interactive: 1, out_of_window_total: 0, dedup_dropped: 0 },
          candidates: [{ ref: 'e0', tag: 'button', label: 'Only', route_class: 'on-route', hints: ['Only'] }],
          candidates_total: 1, truncated: false, suggested: null, repeat: false, digest: 'aaaabbbbccccdddd', next: ['x'],
        },
      },
      {
        type: 'explore',
        respond: {
          ok: true, url: 'http://fixture.local/page', page_route: 'on-route',
          pool: { size: 30, visible_interactive: 34, out_of_window_total: 4, dedup_dropped: 2 },
          candidates: Array.from({ length: 16 }, (_, i) => ({
            ref: `e${String(i)}`.padEnd(40, 'x'), tag: 'button', label: long, role: long, href: long,
            route_class: i === 0 ? 'account-wall' : i === 1 ? 'off-site' : i === 2 ? 'bogus' : 'on-route',
            hints: [long, long, long],
          })),
          candidates_total: 30, truncated: true,
          suggested: { ref: 'e3', hints: [long], via: 'rule' },
          frames_excluded: Array.from({ length: 9 }, (_, i) => ({ origin: long, index: i + 1 })),
          final_signal_held: true, repeat: true, digest: '0123456789abcdef',
          next: [long, long, long, long],
          attention: { kind: 'transport_failed', frame_failures: Array.from({ length: 9 }, (_, i) => ({ frame: i, pass: 'extract' })) },
        },
      },
      { type: 'observe', respond: { ok: true, url: 'http://fixture.local/page', elements: [], counts: { elements: 0 } } },
      {
        type: 'drive',
        respond: {
          ok: true, status: 'done', steps: 1, url: 'http://fixture.local/page',
          events: [{ type: 'step_request', pilot: true, step: 1, pool_size: 30, candidates: [{}, {}, {}] }],
        },
      },
    ],
  }, async (h) => {
    const r = await h.call({ op: 'explore', goal: 'open the first detail' })
    assert.equal(r.ok, true)
    assert.equal(r.op, 'explore')
    assert.equal(r.page_route, 'on-route')
    const pool = r.pool as Record<string, unknown>
    assert.equal(pool.size, 30)
    assert.equal(pool.visible_interactive, 34)
    assert.equal(pool.out_of_window_total, 4)
    assert.equal(pool.dedup_dropped, 2)
    const rows = r.candidates as Array<Record<string, unknown>>
    assert.equal(rows.length, 12, 'candidate rows are capped at the contract bound')
    assert.equal(String(rows[0]!.ref).length, 24, 'ref is clipped to its cap')
    assert.equal(String(rows[0]!.label).length, 40, 'label is clipped to the shared candidate-row cap')
    assert.equal(String(rows[0]!.role).length, 20)
    assert.equal(String(rows[0]!.href).length, 160)
    assert.equal((rows[0]!.hints as string[]).length, 2, 'hints are capped at 2 per row')
    assert.equal((rows[0]!.hints as string[])[0]!.length, 200, 'hint is clipped to the shared hint cap')
    assert.equal(rows[0]!.route_class, 'account-wall')
    assert.equal(rows[1]!.route_class, 'off-site')
    assert.equal('route_class' in rows[2]!, false, 'a value outside the closed set is dropped, not invented')
    assert.equal(r.candidates_total, 30)
    assert.equal(r.truncated, true, 'truncation is self-reported')
    const suggested = r.suggested as Record<string, unknown>
    assert.equal(suggested.via, 'rule')
    assert.equal((suggested.hints as string[])[0]!.length, 200)
    const frames = r.frames_excluded as Array<Record<string, unknown>>
    assert.equal(frames.length, 6, 'excluded frames are capped at the contract bound')
    assert.equal(String(frames[0]!.origin).length, 120)
    assert.equal(r.final_signal_held, true)
    assert.equal(r.repeat, true)
    assert.equal(r.digest, '0123456789abcdef')
    assert.equal((r.next as unknown[]).length, 3, 'next is capped at 3 lines')
    assert.ok((r.next as string[]).every((line) => line.length <= 300))
    const attention = r.attention as Record<string, unknown>
    assert.equal(attention.kind, 'transport_failed')
    assert.equal((attention.frame_failures as unknown[]).length, 6, 'frame failures reuse the attention bound')
    // 契约面：探索回执不是驾驶回执——没有停因、没有交接、不占步/动作、不判完成、没有事件流。
    for (const key of ['stop_code', 'handoff', 'handoff_open', 'steps', 'actions', 'verified', 'drive', 'events']) {
      assert.equal(key in r, false, `explore must not carry ${key}`)
    }
    // 未驾驶前仍带 next: 提醒（driveStarted 未置位）。
    assert.ok(String(r.advisory).startsWith('next:'), 'explore still carries the pre-drive prompt')
    assert.ok(String(r.advisory).includes('explore'), 'the prompt names explore as the unknown-structure path')
    const observed = await h.call({ op: 'observe' })
    assert.ok(String(observed.advisory).includes('drive'), 'explore did not set driveStarted (observe still prompts)')
    // 键集口径：必选键恒在、optional 键按情形缺省——断言先读契约表，不猜。
    const minimal = await h.call({ op: 'explore', goal: 'minimal' })
    const optionalKeys = new Set<string>(BRIDGE_EVIDENCE_EXPLORE_OPTIONAL as readonly string[])
    const requiredKeys = (BRIDGE_EVIDENCE_EXPLORE_FIELDS as readonly string[])
      .filter((key) => !optionalKeys.has(key)).sort()
    const emitted = Object.keys(minimal)
      .filter((key) => !['ok', 'op', 'session_id', 'advisory'].includes(key)).sort()
    assert.deepEqual(emitted, requiredKeys, 'a minimal measurement emits exactly the non-optional keys')
    for (const key of optionalKeys) assert.equal(key in minimal, false, `optional key ${key} must be absent by default`)
    // 文本面是模型唯一能看见的部分：hints 必须出现，候选行数有界。
    const text = renderSessionResult(r)
    assert.ok(text.includes('hint:'), 'the text face shows the copyable hints')
    assert.ok(text.includes('account-wall'), 'the text face shows the route class')
    assert.ok((text.match(/\n {2}e\d+x/g) ?? []).length <= 12, 'the text face renders the bounded rows only')
    // 驾驶面事件仍不携带候选/池（explore 不打开那条口子）。
    const drove = await h.call({ op: 'drive', goal: 'reach the dashboard' })
    const events = drove.events as Array<Record<string, unknown>>
    assert.equal(events.length, 1)
    assert.ok(!('candidates' in events[0]!) && !('pool' in events[0]!), 'events never carry candidate rows or the pool')
  })
})

test('explore：账号墙只报路线事实，失败复用既有码', async () => {
  const long = 'z'.repeat(400)
  await withHarness({
    routes: [{
      type: 'explore',
      respond: {
        ok: true, url: 'http://accounts.fixture.local/ServiceLogin?continue=%2Fpage',
        page_route: 'account-wall', wall: { host: long, path: long },
        pool: { size: 0, visible_interactive: 0, out_of_window_total: 0, dedup_dropped: 0 },
        candidates: [], candidates_total: 0, truncated: false, suggested: null,
        final_signal_held: false, repeat: false, digest: 'abcdef0123456789', next: [long],
      },
    }],
  }, async (h) => {
    const r = await h.call({ op: 'explore' })
    assert.equal(r.ok, true)
    assert.equal(r.page_route, 'account-wall')
    const wall = r.wall as Record<string, unknown>
    assert.equal(String(wall.host).length, 120)
    assert.equal(String(wall.path).length, 200)
    assert.equal(r.suggested, null, 'no deterministic entry = an explicit null, never an invented pick')
    assert.equal('stop_code' in r, false, 'a wall is a route fact, not a stop code')
    assert.equal('consult' in r, false, 'explore never opens a consult')
    // 多余参数：引擎层是 config_error，桥层同样在发请求前拒绝（不静默忽略）。
    const rejected = await h.call({ op: 'explore', goal: 'x', max: 5 })
    assert.equal(rejected.ok, false, 'explore rejects extra parameters')
    assert.equal(rejected.code, 'config_error')
    assert.ok(String(rejected.reason).includes('max'), 'the refusal names the rejected parameter')
    assert.equal((await h.call({ op: 'explore' })).ok, true, 'the refusal consumes no engine request')
    // `goal:null` 两面同一口径：桥按"非字符串"拒绝，引擎侧同样 config_error（不静默当缺省）。
    const rejectedNull = await h.call({ op: 'explore', goal: null as never })
    assert.equal(rejectedNull.ok, false, 'a null goal is refused, not treated as absent')
    assert.equal(rejectedNull.code, 'config_error')
    const text = renderSessionResult(r)
    assert.ok(text.includes('account wall'), 'the text face explains the wall route')
  })
})

test('explore：引擎失败按既有码透传（不新增停因）', async () => {
  await withHarness({
    routes: [{ type: 'explore', respond: { ok: false, code: 'host_not_allowed', reason: 'outside the hosts envelope' } }],
  }, async (h) => {
    const r = await h.call({ op: 'explore', goal: 'look around' })
    assert.equal(r.ok, false)
    assert.equal(r.op, 'explore')
    assert.equal(r.code, 'host_not_allowed')
    assert.equal(r.session_alive, true)
    assert.equal('stop_code' in r, false, 'explore reuses the existing engine codes, not the pilot stop-code family')
  })
})

test('open{goal}：打开即起驾驶，回执带 drive 子块且自身不再提醒', async () => {
  await withHarness({
    openArgs: { goal: 'reach the dashboard' },
    routes: [{
      type: 'drive',
      respond: {
        ok: true, status: 'done', steps: 2, url: 'http://fixture.local/dash', out_dir: '/tmp/af-ev',
        started: { attached: true, url: 'http://fixture.local/page', out_dir: '/tmp/af-ev' },
      },
    }],
  }, async (h) => {
    assert.equal(h.open.ok, true, 'the session still opens')
    const drive = h.open.drive as Record<string, unknown>
    assert.ok(drive !== undefined && typeof drive === 'object', 'the drive block rides the open result')
    assert.equal(drive['ok'], true)
    assert.equal(drive['status'], 'done')
    assert.equal('advisory' in h.open, false, 'the open receipt itself carries no advisory (the drive block does the talking)')
    const after = await h.call({ op: 'observe' })
    // 委托驾驶把第一段跑完了：后续手工 op 带的是段级提醒（下一段入口），不是入场提醒。
    assert.ok(String(after.advisory).includes('segment is complete'),
      'a completed delegated drive leaves the segment-level reminder on later ops')
    assert.equal(String(after.advisory).includes('product default'), false,
      'the entry prompt never comes back after a drive')
  })
})

test('open{goal}：委托驾驶把引擎带死时 open 不报成功（会话不可用）', async () => {
  await withHarness({
    openFails: true,
    openArgs: { goal: 'reach the dashboard' },
    manager: { watchdogMs: 200 },
    routes: [{ type: 'drive', silent: true, respond: {} }],
  }, async (h) => {
    assert.equal(h.open.ok, false, 'a session that died during the delegated drive is not an opened session')
    assert.equal(h.open.session_alive, false)
    assert.equal(h.open.code, 'engine_unresponsive')
    const drive = h.open.drive as Record<string, unknown>
    assert.ok(drive !== undefined && typeof drive === 'object', 'the structured drive failure still rides the result')
    assert.equal(drive['ok'], false)
    assert.equal(drive['code'], 'engine_unresponsive')
    const list = await h.call({ op: 'list' })
    const rows = Array.isArray(list.sessions) ? list.sessions as Array<Record<string, unknown>> : []
    assert.equal(rows.some((s) => s['session_id'] === h.sid), false, 'a dead session must not stay registered')
  })
})

test('headless open 的 advisory 追加受限页出口；有头（参数/部署）不追加；open{goal} 仍无 advisory', async () => {
  const driveDone = {
    ok: true, status: 'done', steps: 2, url: 'http://fixture.local/dash', out_dir: '/tmp/af-ev',
    started: { attached: true, url: 'http://fixture.local/page', out_dir: '/tmp/af-ev' },
  }
  // 无头（默认）：DRIVE_NEXT 原样在前，后追加一句受限页出口。
  await withHarness({}, async (h) => {
    const text = String(h.open.advisory)
    assert.ok(text.startsWith('next:'), 'the open advisory still starts with next:')
    assert.ok(text.includes('product default'), 'DRIVE_NEXT is preserved')
    assert.ok(text.includes('`op:"explore"` first'), 'DRIVE_NEXT explore line is preserved')
    assert.ok(text.includes('read') && text.includes('extract'), 'DRIVE_NEXT data lines are preserved')
    assert.ok(text.includes('open{headful:true}'), 'the hint names the copyable headful reopen call')
    assert.ok(text.includes('limited view') && text.includes('login wall'), 'the hint names the limited-page symptoms')
    assert.ok(text.includes('headful is fixed at spawn') && text.includes('cannot be switched on a live session'),
      'the hint says headful is spawn-time fixed and cannot be switched mid-session')
    assert.ok(renderSessionResult(h.open).includes(text), 'the text face renders the hint')
  })
  // 参数有头：提示不追加，DRIVE_NEXT 仍在。
  await withHarness({ openArgs: { headful: true } }, async (h) => {
    const text = String(h.open.advisory)
    assert.ok(text.includes('product default'), 'DRIVE_NEXT still rides a headed open')
    assert.equal(text.includes('open{headful:true}'), false, 'open{headful:true} carries no headless hint')
  })
  // 部署层有头（Config.headful=true）：同样不追加。
  await withHarness({ bridgeHeadful: true }, async (h) => {
    const text = String(h.open.advisory)
    assert.ok(text.includes('product default'), 'DRIVE_NEXT still rides a deployment-headed open')
    assert.equal(text.includes('open{headful:true}'), false, 'Config.headful=true carries no headless hint')
  })
  // open{goal}：原形状不变——无 advisory（提示只在无 goal 的 open 上）。
  await withHarness({
    openArgs: { goal: 'reach the dashboard' },
    routes: [{ type: 'drive', respond: driveDone }],
  }, async (h) => {
    assert.equal(h.open.ok, true, 'the session still opens')
    assert.equal('advisory' in h.open, false, 'open{goal} carries no advisory')
  })
})

test('渲染：drive 之前的 next 提醒在 open/goto/observe/tree/act 各面都可见', () => {
  const next = 'next: `op:"drive"` with a one-line goal is the product default walkthrough'
  const cases: Array<Record<string, unknown>> = [
    { ok: true, op: 'open', session_id: 's-1', url: 'http://fixture.local/page', advisory: next },
    { ok: true, op: 'goto', session_id: 's-1', url: 'http://fixture.local/next', advisory: next },
    { ok: true, op: 'observe', session_id: 's-1', url: 'http://fixture.local/page', elements: [], advisory: next },
    { ok: true, op: 'observe', session_id: 's-1', format: 'tree', tree: 'observe: http://fixture.local/page', advisory: next },
    { ok: true, op: 'act', session_id: 's-1', act_op: 'click', target: '#x', advisory: next },
    { ok: true, op: 'act', session_id: 's-1', act_op: 'set_range', target: '#r', advisory: next },
  ]
  for (const value of cases) {
    const label = `${String(value.op)}${value.act_op === undefined ? '' : `/${String(value.act_op)}`}`
    assert.ok(renderSessionResult(value).includes(next),
      `${label} must render the next: reminder (the text face is all the model sees)`)
  }
  assert.equal(renderSessionResult({ ok: true, op: 'observe', session_id: 's-1', elements: [] }).includes('next:'), false,
    'no advisory = no reminder line')
})

test('渲染：handoff 回执点名续驾通道（drive_command resume），并说清 act 只是一步', () => {
  // 回执是模型唯一可见面：停驶后只看到 handoff/unblock/resume 三行时，模型会把 `act` 当续驾
  // （照抄 hint 却用 act，之后就一路手动做下去）。这条断言钉住"想继续驾驶用哪个 op"这句话，
  // 以及它与 resume 数据行同时出现——删掉那行 next: 本测试必须变红。
  const text = renderSessionResult({
    ok: true, op: 'drive', session_id: 's-1', status: 'handoff', stop_code: 'low_confidence',
    steps: 2, model_asks: 3, out_dir: '/tmp/pilot-1',
    handoff: {
      step_id: 2, stop_code: 'low_confidence', why_stuck: { summary: 'low_confidence @ step 2' },
      what_would_unblock: ['resume with a hint naming a more precise target'],
      resume_actions: [{ cmd: 'resume', args: { hint: '#ucc-1' } }, { cmd: 'resume', args: { skip: true } }],
    },
  })
  assert.ok(text.includes('resume: resume hint=#ucc-1 | resume skip=true'),
    'the copyable resume data line is kept verbatim (the hint in it is what the model pastes)')
  const line = text.split('\n').find((l) => l.startsWith('next: '))
  assert.ok(line !== undefined, 'a handoff receipt carries the continuation line')
  assert.ok(line.includes('drive_command{cmd:"resume"'), 'the continuation line names drive_command resume, not act')
  assert.ok(line.includes('resume'), 'the word resume is in the line the model reads')
  assert.ok(line.includes('act is one step, not a continuation'), 'act is called what it is: one step, not a continuation')
  assert.ok(line.length <= 200, `the continuation line stays bounded (got ${String(line.length)} chars)`)
  // 无交接 = 旧形状逐字节不变；有交接无 resume 数据 = 引导不缺 hint 占位符（不指向不存在的行）。
  assert.equal(renderSessionResult({ ok: true, op: 'drive', session_id: 's-1', status: 'driving' }).includes('drive_command'),
    false, 'no handoff = no continuation line (old receipt unchanged)')
  const bare = renderSessionResult({
    ok: true, op: 'drive', session_id: 's-1', status: 'handoff', stop_code: 'unreachable',
    handoff: { step_id: 1, stop_code: 'unreachable', why_stuck: { summary: 'no connection' } },
  })
  assert.ok(bare.includes('next: continue driving with drive_command{cmd:"resume"}; act is one step, not a continuation'),
    'without resume actions the line drops the hint placeholder instead of pointing at a missing line')
})

test('渲染：疑似达成交接另起一行给可照抄的 finish 出口（信号位是占位）+ unblock_actions 行 + 动作行', () => {
  // 弃权交接（no-valid-target / arrival-suspected）且引擎给了 finish 动作 = 目标可能已经达成：
  // 回执多给两行——结构化动作与「先核对页面 → 达成即声明信号 finish」的指引；`next:` 不分档，
  // 护栏句（「act 只是一步，不是续驾」）每一档都在。
  const handoff = {
    step_id: 2, stop_code: 'low_confidence',
    summary: 'low_confidence @ step 2 — 本段未声明 final_signal / expect_arrival：无法裁决完成（完成只认信号）',
    abstain_reason: 'no-valid-target',
    unblock_actions: [{ cmd: 'finish', args: {} }],
    what_would_unblock: ['若目标其实已达成：声明 final_signal 后 finish（完成只认信号）；否则先 observe 核对池里是否缺了入口，再 resume 带 hint 点名'],
    resume_actions: [{ cmd: 'resume', args: { hint: '#ucc-1' } }],
  }
  const value = {
    ok: true, op: 'drive', session_id: 's-1', status: 'handoff', stop_code: 'low_confidence',
    url: 'http://fixture.local/maps', steps: 2, model_asks: 3, out_dir: '/tmp/pilot-1',
    handoff,
    events: [
      { type: 'started', ok: true, url: 'http://fixture.local/page' },
      { type: 'drive', op: 'click', target: 'Google apps', ok: true, step: 1 },
      { type: 'drive', op: 'click', target: 'Maps, row 1 of 6', ok: false, step: 2 },
      { type: 'handoff', handoff },
    ],
  }
  const text = renderSessionResult(value)
  const lines = text.split('\n')
  const finish = lines.find((l) => l.startsWith('finish: '))
  const next = lines.find((l) => l.startsWith('next: '))
  assert.ok(finish !== undefined, 'a reached handoff carries its own finish guidance line')
  assert.ok(finish.includes('drive_command{cmd:"finish",signal:{<signal>}}'),
    'the copyable finish call is spelled out (a bare {cmd:"finish"} is rejected: it needs a signal)')
  assert.ok(finish.includes('completion is judged by the signal only'),
    'the receipt states the red line: only the signal judges completion')
  assert.ok(finish.includes('check the page first'), 'the guidance says to check the page before deciding')
  assert.ok(next !== undefined, 'the continuation line is still there')
  assert.ok(lines.indexOf(finish) < lines.indexOf(next), 'the finish guidance comes before next:')
  assert.equal(next,
    'next: continue driving with drive_command{cmd:"resume",hint:"<one of the resume hints above>"}; act is one step, not a continuation',
    'the reached handoff keeps the same next: line as every other handoff (act-is-one-step guard included)')
  assert.ok(next.length <= 200, `the continuation line stays bounded (got ${String(next.length)} chars)`)
  const unblockActions = lines.find((l) => l.startsWith('unblock_actions: '))
  assert.ok(unblockActions !== undefined, 'the structured unblock actions reach the text face')
  assert.ok(unblockActions.includes('finish (needs a signal) → drive_command{cmd:"finish",signal:{<signal>}}'),
    'the finish action carries its needs-a-signal call shape')
  // 占位纪律：桥不知道页面长什么样，信号位只能是占位——不得出现任何具体信号操作符/值。
  for (const line of [finish, unblockActions, next]) {
    for (const invented of ['url_contains', 'css_exists', 'css_text_contains', 'css_value_equals', 'css_count']) {
      assert.equal(line.includes(invented), false, `the bridge never invents a signal operator (${invented})`)
    }
  }
  assert.equal(lines.find((l) => l.startsWith('actions: ')),
    'actions: click "Google apps" ok=true | click "Maps, row 1 of 6" ok=false',
    'the engine actions of this response are summarized as op/target/ok (no extra observe needed)')
  // 声明式到站是同一档：交接事实变，续法不变。
  const arrival = renderSessionResult({
    ...value,
    handoff: { ...handoff, abstain_reason: 'arrival-suspected' },
  })
  assert.equal(arrival.split('\n').find((l) => l.startsWith('finish: ')), finish,
    'arrival-suspected takes the same finish guidance')
  assert.equal(arrival.split('\n').find((l) => l.startsWith('next: ')), next,
    'arrival-suspected keeps the same next: line')
  // 动作行有界：超出显示条数用计数收尾，不把整段轨迹塞进回执。
  const many = renderSessionResult({
    ...value,
    events: Array.from({ length: 8 }, (_, i) => ({ type: 'drive', op: 'click', target: `row-${String(i)}`, ok: i % 2 === 0, step: i + 1 })),
  })
  assert.ok(many.includes('actions: click "row-0" ok=true | click "row-1" ok=false | click "row-2" ok=true'
    + ' | click "row-3" ok=false | click "row-4" ok=true | click "row-5" ok=false (+2 more)'),
    'the action summary shows at most 6 rows and counts the rest')
})

test('渲染：未达成态回执除新增 actions: 行外逐字节不变（不带 events 的形状整张相等）', () => {
  const resumeLine = 'next: continue driving with drive_command{cmd:"resume"}; act is one step, not a continuation'
  const resumeHintLine = 'next: continue driving with drive_command{cmd:"resume",hint:"<one of the resume hints above>"}; act is one step, not a continuation'
  const cases: Array<{ label: string; value: Record<string, unknown>; expected: string }> = [
    {
      label: 'bare handoff',
      value: {
        ok: true, op: 'drive', session_id: 's-1', status: 'handoff', stop_code: 'unreachable',
        handoff: { step_id: 1, stop_code: 'unreachable', summary: 'no connection' },
      },
      expected: ['ok drive [s-1]: handoff', 'handoff: no connection', resumeLine].join('\n'),
    },
    {
      label: 'needs_value（结构化动作是 resume value 占位，不是 finish）',
      value: {
        ok: true, op: 'drive', session_id: 's-1', status: 'handoff', stop_code: 'needs_value', steps: 1,
        handoff: {
          step_id: 1, stop_code: 'needs_value', summary: 'needs_value @ step 1',
          needs_value: { target: 'Search', key: 'q', ref: 'e3' },
          what_would_unblock: ['resume 带 value：{"q":"<值>"}'],
          unblock_actions: [{ cmd: 'resume', args: { value: '<q>' } }],
        },
        events: [{ type: 'drive', op: 'click', target: 'Search', ok: true, step: 1 }],
      },
      expected: [
        'ok drive [s-1]: handoff', 'steps: 1', 'actions: click "Search" ok=true', 'handoff: needs_value @ step 1',
        'unblock: resume 带 value：{"q":"<值>"}', resumeLine,
      ].join('\n'),
    },
    {
      label: '遮挡（precondition_named = modal-blocking：目标没达成，不给 finish）',
      value: {
        ok: true, op: 'drive', session_id: 's-1', status: 'handoff', stop_code: 'low_confidence',
        handoff: {
          step_id: 2, stop_code: 'low_confidence', summary: 'low_confidence @ step 2',
          precondition_named: { name: 'modal-blocking', evidence: 'unhittable:covered' },
          what_would_unblock: ['先关掉遮挡层再 resume'],
          resume_actions: [{ cmd: 'resume', args: { hint: '#modal-close' } }],
        },
      },
      expected: [
        'ok drive [s-1]: handoff', 'handoff: low_confidence @ step 2', 'unblock: 先关掉遮挡层再 resume',
        'resume: resume hint=#modal-close', resumeHintLine,
      ].join('\n'),
    },
    {
      label: '弃权归因在，但引擎没给 finish 动作',
      value: {
        ok: true, op: 'drive', session_id: 's-1', status: 'handoff', stop_code: 'low_confidence',
        handoff: { step_id: 2, stop_code: 'low_confidence', summary: 'low_confidence @ step 2', abstain_reason: 'no-valid-target' },
      },
      expected: ['ok drive [s-1]: handoff', 'handoff: low_confidence @ step 2', resumeLine].join('\n'),
    },
    {
      label: '有 finish 动作但没有 abstain_reason（两个条件缺一不可）',
      value: {
        ok: true, op: 'drive', session_id: 's-1', status: 'handoff', stop_code: 'low_confidence',
        handoff: {
          step_id: 2, stop_code: 'low_confidence', summary: 'low_confidence @ step 2',
          unblock_actions: [{ cmd: 'finish', args: {} }],
        },
      },
      expected: ['ok drive [s-1]: handoff', 'handoff: low_confidence @ step 2', resumeLine].join('\n'),
    },
  ]
  for (const c of cases) {
    const text = renderSessionResult(c.value)
    assert.equal(text, c.expected, `${c.label}: the non-reached receipt changes only by the actions: line`)
    assert.equal(text.includes('unblock_actions:'), false, `${c.label}: no structured-action line`)
    assert.equal(text.includes('\nfinish:'), false, `${c.label}: no finish guidance line`)
    assert.equal(text.includes('cmd:"finish"'), false, `${c.label}: no finish guidance`)
  }
})

test('渲染：交接回执带本轮观察（题面回显 / 候选摘要 / 池构成 / 判据现状），既有行逐字节不变', () => {
  // 交接自足：题面问的是什么、模型看到了什么、池里有什么、完成判据是什么——四组事实全部来自
  // **已投影**的交接键（不新增键、不动 caps），只做文本化。行序：先"问了什么、看到了什么"，再
  // `handoff:` 说为什么停；判据现状接在 resume 之后、finish 指引之前。
  const resumeLine = 'next: continue driving with drive_command{cmd:"resume",hint:"<one of the resume hints above>"}; act is one step, not a continuation'
  const handoff = {
    step_id: 2, stop_code: 'low_confidence', low_confidence_kind: 'model-unsure',
    goal_digest: 'find a restaurant with rating > 4.6 in the current map area',
    summary: 'low_confidence @ step 2 — 模型弃权',
    top_k: [
      { ref: 'e12', label: 'Restaurants', score: 0.42 },
      { ref: 'e7', label: 'Hotels', score: 0.31 },
      { ref: 'e3', label: 'Things to do', score: 0.18 },
    ],
    observation: { pool_size: 36, forbidden: 0, empty_labels: 2 },
    model_abstain: { pool_size: 36, asks: 2 },
    final_signal: 'css_exists: #results .rating',
    signal_source: 'predeclared',
    what_would_unblock: ['细化题面（resume{goal}）或 resume 带 hint 点名'],
    resume_actions: [{ cmd: 'resume', args: { hint: '#ucc-1' } }],
  }
  const value = {
    ok: true, op: 'drive', session_id: 's-1', status: 'handoff', stop_code: 'low_confidence',
    url: 'http://fixture.local/maps', steps: 2, model_asks: 3, out_dir: '/tmp/pilot-1',
    handoff,
    events: [{ type: 'drive', op: 'click', target: 'Google apps', ok: true, step: 1 }],
  }
  const text = renderSessionResult(value)
  assert.equal(text, [
    'ok drive [s-1]: handoff',
    'url: http://fixture.local/maps',
    'steps: 2 model_asks: 3',
    'actions: click "Google apps" ok=true',
    'goal: find a restaurant with rating > 4.6 in the current map area',
    'top-k: e12 "Restaurants" score=0.42 | e7 "Hotels" score=0.31 | e3 "Things to do" score=0.18',
    'pool: 36 candidate(s), 0 forbidden, 2 empty-label — model abstained after 2 ask(s) on a pool of 36',
    'handoff: low_confidence @ step 2 — 模型弃权',
    'unblock: 细化题面（resume{goal}）或 resume 带 hint 点名',
    'resume: resume hint=#ucc-1',
    'criteria: final signal declared: css_exists: #results .rating (predeclared)',
    resumeLine,
    'evidence: /tmp/pilot-1',
  ].join('\n'), 'the four fact lines are added; every existing line keeps its bytes and its place')
  // 候选摘要有界（≤5 条）：渲染面同样不把整池塞进回执。
  const many = renderSessionResult({
    ...value,
    handoff: {
      ...handoff,
      top_k: Array.from({ length: 7 }, (_, i) => ({ ref: `e${String(i)}`, label: `row-${String(i)}`, score: 0.1 })),
    },
  })
  assert.equal(many.split('\n').find((l) => l.startsWith('top-k: '))?.split(' | ').length, 5,
    'the candidate summary shows at most 5 rows')
  // 池构成两半独立出现：只有弃权事实时也有一行（模型不肯选是"看到了什么"的一部分）。
  const abstainOnly = renderSessionResult({ ...value, handoff: { ...handoff, observation: undefined } })
  assert.equal(abstainOnly.split('\n').find((l) => l.startsWith('pool: ')),
    'pool: model abstained after 2 ask(s) on a pool of 36',
    'the abstain half of the pool line stands on its own when the observation counts are absent')
  // `final_signal: null` 是引擎的显式事实（本 run 没声明完成信号 → 结束态未被验证），不是缺键。
  const undeclared = renderSessionResult({
    ...value,
    handoff: { ...handoff, final_signal: null, signal_source: undefined },
  })
  assert.equal(undeclared.split('\n').find((l) => l.startsWith('criteria: ')),
    'criteria: no final signal declared — the end state is unverified',
    'a declared-null end state renders as a fact line, not as a missing key')
  // 已开交接的回显（handoff_open）与新开的交接带同一组事实。
  const echo = renderSessionResult({ ...value, handoff: undefined, handoff_open: handoff })
  assert.equal(echo.split('\n').find((l) => l.startsWith('goal: ')),
    'goal: find a restaurant with rating > 4.6 in the current map area',
    'an open-handoff echo carries the same facts as a newly opened handoff')
  // 事实缺省 = 行不出现（没有这些事实的交接回执逐字节不变）。
  const bare = renderSessionResult({
    ok: true, op: 'drive', session_id: 's-1', status: 'handoff', stop_code: 'unreachable',
    handoff: { step_id: 1, stop_code: 'unreachable', summary: 'no connection' },
  })
  for (const label of ['goal:', 'top-k:', 'pool:', 'criteria:']) {
    assert.equal(bare.includes(`\n${label}`), false, `no ${label} fact = no line (bare handoff receipt unchanged)`)
  }
})

test('渲染：交接回执渲染现场事实三行（池窗口 / 已试账本 / 禁选），既有行逐字节不变', () => {
  // 三项事实来自**已投影**的交接键：池窗口怎样、哪些目标试过几次、禁选了什么——副驾驶拿到
  // 回执就能判断，不必再 observe。引擎已按表界有界化，桥面不裁剪，只排版。
  const handoff = {
    step_id: 2, stop_code: 'stuck_inert',
    goal_digest: 'finish the walk',
    summary: 'stuck_inert @ step 2 — dead target',
    ledger: [
      { desc: 'Open the detail page', tries: 2, last_outcome: 'no_change' },
      { desc: 'Dead end', tries: 1, last_outcome: 'changed' },
    ],
    forbidden: ['e3', 'e7'],
    pool_window: { cap: 64, pool_size: 31, at_cap: false },
    final_signal: null,
  }
  const value = {
    ok: true, op: 'drive', session_id: 's-1', status: 'handoff', stop_code: 'stuck_inert',
    url: 'http://fixture.local/home', steps: 2, model_asks: 1, out_dir: '/tmp/pilot-2',
    handoff,
  }
  const text = renderSessionResult(value)
  assert.equal(text, [
    'ok drive [s-1]: handoff',
    'url: http://fixture.local/home',
    'steps: 2 model_asks: 1',
    'goal: finish the walk',
    'pool_window: pool_size=31 cap=64 at_cap=false',
    'ledger: "Open the detail page" tries=2 last=no_change | "Dead end" tries=1 last=changed',
    'forbidden: e3, e7',
    'handoff: stuck_inert @ step 2 — dead target',
    'criteria: no final signal declared — the end state is unverified',
    'next: continue driving with drive_command{cmd:"resume"}; act is one step, not a continuation',
    'evidence: /tmp/pilot-2',
  ].join('\n'), 'the site-fact lines are added; every existing line keeps its bytes and its place')
  // 池窗口行在 `handoff:` 之前、池构成行之后：先"看到了什么"，再"为什么停"。
  const withPool = renderSessionResult({
    ...value,
    handoff: { ...handoff, observation: { pool_size: 31, forbidden: 2, empty_labels: 0 }, model_abstain: { pool_size: 31, asks: 1 } },
  })
  const lines = withPool.split('\n')
  assert.ok(lines.indexOf('pool: 31 candidate(s), 2 forbidden, 0 empty-label — model abstained after 1 ask(s) on a pool of 31')
    < lines.indexOf('pool_window: pool_size=31 cap=64 at_cap=false'))
  assert.ok(lines.indexOf('pool_window: pool_size=31 cap=64 at_cap=false') < lines.indexOf('handoff: stuck_inert @ step 2 — dead target'),
    'the pool window line sits before handoff:')
  // 空禁选集是事实（不是缺键）：渲染为 none；不是数组 = 无行。
  const noneLine = renderSessionResult({ ...value, handoff: { ...handoff, forbidden: [] } })
  assert.equal(noneLine.split('\n').find((l) => l.startsWith('forbidden: ')), 'forbidden: none',
    'an empty forbidden set renders as an explicit none')
  // 畸形行/半截对象不渲染（与桥投影同口径，不发明事实）。
  const dirty = renderSessionResult({
    ...value,
    handoff: {
      ...handoff,
      ledger: [{ desc: 'incomplete' }, { desc: 'kept', tries: 1, last_outcome: 'changed' }],
      forbidden: ['e1', 7],
      pool_window: { cap: 64, pool_size: 2 },
    },
  })
  assert.equal(dirty.split('\n').find((l) => l.startsWith('ledger: ')), 'ledger: "kept" tries=1 last=changed')
  assert.equal(dirty.split('\n').find((l) => l.startsWith('forbidden: ')), 'forbidden: e1')
  assert.equal(dirty.includes('\npool_window: '), false, 'a partial pool window renders no line')
  // 键缺省 = 行不出现（没有这些事实的交接回执逐字节不变）。
  const bare = renderSessionResult({
    ok: true, op: 'drive', session_id: 's-1', status: 'handoff', stop_code: 'unreachable',
    handoff: { step_id: 1, stop_code: 'unreachable', summary: 'no connection' },
  })
  for (const label of ['pool_window:', 'ledger:', 'forbidden:']) {
    assert.equal(bare.includes(`\n${label}`), false, `no ${label} fact = no line (bare handoff receipt unchanged)`)
  }
})

test('渲染：所有交接形状的 next: 行与 HEAD 逐字节相同（无分档，护栏句恒在）', () => {
  const resumeLine = 'next: continue driving with drive_command{cmd:"resume"}; act is one step, not a continuation'
  const resumeHintLine = 'next: continue driving with drive_command{cmd:"resume",hint:"<one of the resume hints above>"}; act is one step, not a continuation'
  const resumeActions = [{ cmd: 'resume', args: { hint: '#ucc-1' } }]
  const shapes: Array<{ label: string; handoff: Record<string, unknown>; expected: string }> = [
    { label: 'bare handoff', handoff: { step_id: 1, stop_code: 'unreachable', summary: 'no connection' }, expected: resumeLine },
    { label: 'needs_value', handoff: { step_id: 1, stop_code: 'needs_value', summary: 'x', unblock_actions: [{ cmd: 'resume', args: { value: '<q>' } }] }, expected: resumeLine },
    { label: 'modal-blocking', handoff: { step_id: 2, stop_code: 'low_confidence', summary: 'x', precondition_named: { name: 'modal-blocking', evidence: 'unhittable:covered' } }, expected: resumeLine },
    { label: 'abstain without finish', handoff: { step_id: 2, stop_code: 'low_confidence', summary: 'x', abstain_reason: 'no-valid-target' }, expected: resumeLine },
    { label: 'finish without abstain', handoff: { step_id: 2, stop_code: 'low_confidence', summary: 'x', unblock_actions: [{ cmd: 'finish', args: {} }] }, expected: resumeLine },
    {
      label: 'reached (no-valid-target + finish)',
      handoff: { step_id: 2, stop_code: 'low_confidence', summary: 'x', abstain_reason: 'no-valid-target', unblock_actions: [{ cmd: 'finish', args: {} }], resume_actions: resumeActions },
      expected: resumeHintLine,
    },
    {
      label: 'reached (arrival-suspected + finish)',
      handoff: { step_id: 2, stop_code: 'low_confidence', summary: 'x', abstain_reason: 'arrival-suspected', unblock_actions: [{ cmd: 'finish', args: {} }], resume_actions: resumeActions },
      expected: resumeHintLine,
    },
    { label: 'budget_exceeded', handoff: { step_id: 32, stop_code: 'budget_exceeded', summary: 'x' }, expected: resumeLine },
  ]
  for (const s of shapes) {
    for (const key of ['handoff', 'handoff_open'] as const) {
      const text = renderSessionResult({
        ok: true, op: 'drive', session_id: 's-1', status: 'handoff', stop_code: 'low_confidence',
        steps: 2, model_asks: 1, [key]: s.handoff,
        events: [{ type: 'drive', op: 'click', target: 'Google apps', ok: true, step: 1 }],
      })
      const next = text.split('\n').find((l) => l.startsWith('next: '))
      assert.equal(next, s.expected, `${s.label} (${key}): the next: line is the one unconditional template`)
      assert.ok((next ?? '').length <= 200, `${s.label} (${key}): the continuation line stays bounded`)
    }
  }
})

test('渲染：无交接的 drive 回执不出现任何新行', () => {
  const text = renderSessionResult({
    ok: true, op: 'drive', session_id: 's-1', status: 'driving',
    url: 'http://fixture.local/page', steps: 1, model_asks: 1, out_dir: '/tmp/pilot-1',
    events: [{ type: 'drive', op: 'click', target: 'Google apps', ok: true, step: 1 }],
  })
  assert.equal(text, [
    'ok drive [s-1]: driving', 'url: http://fixture.local/page', 'steps: 1 model_asks: 1', 'evidence: /tmp/pilot-1',
  ].join('\n'), 'a receipt without a handoff stays exactly what it was (events alone add no line)')
  const status = renderSessionResult({
    ok: true, op: 'drive_status', session_id: 's-1', status: 'done', verified: true, proof: 'predeclared',
    url: 'http://fixture.local/maps', steps: 2, model_asks: 1, out_dir: '/tmp/pilot-1',
  })
  assert.equal(status.includes('next:'), false, 'no handoff = no continuation line')
  assert.equal(status.includes('actions:'), false, 'no handoff = no action summary line')
})

test('渲染：drive_terminal 把「起新会话」写成可照抄的 close → open 两步', () => {
  const text = renderSessionResult({
    ok: false, op: 'drive', session_id: 's-1', code: 'drive_terminal',
    reason: 'the pilot driver has run its maximum of 4 segments (MAX_SEGMENTS); start a new session to drive again',
    session_alive: true,
  })
  const next = text.split('\n').find((l) => l.startsWith('next: '))
  assert.ok(next !== undefined, 'the terminal receipt carries a continuation line')
  assert.ok(next.includes('op:"close", session_id:"s-1"'),
    'step one is closing this session — it frees the concurrency slot a new open needs')
  assert.ok(next.includes('session_limit'), 'the receipt says why a bare open fails while the session stays registered')
  assert.ok(next.includes('op:"open", url:"<the same url>"'),
    'step two is opening the same URL; the bridge invents no URL when the engine gave none')
  const withUrl = renderSessionResult({
    ok: false, op: 'drive_command', session_id: 's-2', code: 'drive_terminal',
    reason: 'the pilot driver is terminal; start a new session to drive again',
    url: 'http://fixture.local/maps',
  })
  assert.ok(withUrl.includes('op:"close", session_id:"s-2"') && withUrl.includes('op:"open", url:"http://fixture.local/maps"'),
    'the session id and URL are the facts the receipt already carries')
  const other = renderSessionResult({
    ok: false, op: 'drive', session_id: 's-1', code: 'config_error', reason: 'drive needs a non-empty goal string',
    session_alive: true,
  })
  assert.equal(other.includes('next:'), false, 'other failure codes keep their receipt as it was')
})

test('渲染：drive done 回执补段账 + 下一段出口（不发明段上限）', () => {
  const text = renderSessionResult({
    ok: true, op: 'drive', session_id: 's-1', status: 'done',
    url: 'http://fixture.local/maps', steps: 2, model_asks: 5, segment: 2, out_dir: '/tmp/pilot-1',
  })
  const lines = text.split('\n')
  const idx = lines.findIndex((l) => l.startsWith('next: '))
  assert.notEqual(idx, -1, 'a done receipt carries the next-segment exit line')
  const next = lines[idx]!
  assert.ok(next.includes('this segment is complete'), 'it says the segment is complete')
  assert.ok(next.includes('drive{goal:"<'), 'it gives the copyable next-segment call shape')
  assert.ok(next.includes('act is one step, not a continuation'),
    'it keeps the act-is-one-step guard (a manual step is not a segment)')
  assert.equal(lines.filter((l) => l.startsWith('segment: ')).length, 1,
    'the segment account stays the existing line; the new line never repeats the number')
  assert.equal(/\b\d+\s*\/\s*\d+\b/.test(next), false,
    'no segment ceiling is invented — the engine response carries no maximum')
  assert.ok(lines.indexOf('evidence: /tmp/pilot-1') > idx, 'the guidance sits before the evidence line')
  // drive_command 的段终态同样交代出口；drive_status 是只读回显，不重复（形状不变）。
  const cmd = renderSessionResult({ ok: true, op: 'drive_command', session_id: 's-1', status: 'done', steps: 3 })
  assert.ok(cmd.includes('next: this segment is complete'), 'drive_command done carries the same exit')
  const status = renderSessionResult({ ok: true, op: 'drive_status', session_id: 's-1', status: 'done', steps: 3 })
  assert.equal(status.includes('next:'), false, 'drive_status is a read-only echo, not a segment receipt')
})

test('渲染：open{goal} 失败时 drive 子块照样透出', () => {
  const text = renderSessionResult({
    ok: false, op: 'open', session_id: 's-1', code: 'engine_unresponsive', reason: 'the session is not usable',
    drive: { ok: false, op: 'drive', session_id: 's-1', code: 'engine_unresponsive', reason: 'the engine emitted no protocol line' },
  })
  assert.ok(text.includes('FAIL open'), 'the open itself is a failure')
  assert.ok(text.includes('FAIL drive') && text.includes('the engine emitted no protocol line'), 'the drive sub-block is rendered')
})

test('session drive：无 weak_picks/final_signal = 旧形状（键不出现）', async () => {
  const handoff = { stop_code: 'low_confidence', step_id: 1, why_stuck: { summary: 'x' } }
  await withHarness({
    routes: [{ type: 'drive', respond: { ok: true, status: 'handoff', stop_code: 'low_confidence', handoff } }],
  }, async (h) => {
    const r = await h.call({ op: 'drive', goal: 'x' })
    const ho = r.handoff as Record<string, unknown>
    assert.equal('weak_picks' in ho, false, 'no weak votes = no key (old handoff shape)')
    assert.equal('signal_source' in ho, false, 'no pre-declared signal = no signal_source key')
    assert.equal('final_signal' in ho, false, 'no final-signal fact in the response = no key (bridge invents nothing)')
    assert.equal('low_confidence_kind' in ho, false, 'no classification from the engine = no key (bridge invents nothing)')
  })
})

test('session drive：低置信分类有界透传（闭集值原样 + 桥侧只做有界化）', async () => {
  await withHarness({
    routes: [
      {
        type: 'drive', lineIncludes: 'first goal',
        respond: {
          ok: true, status: 'handoff', stop_code: 'low_confidence', steps: 2,
          handoff: {
            stop_code: 'low_confidence', step_id: 2, low_confidence_kind: 'observation-all-forbidden',
            why_stuck: { summary: 'low_confidence @ step 2 — 抽到 3 个候选但全部被排除，先查为什么都被排除' },
          },
        },
      },
      {
        type: 'drive', lineIncludes: 'second goal',
        respond: {
          ok: true, status: 'handoff', stop_code: 'low_confidence', steps: 3,
          handoff: {
            stop_code: 'low_confidence', step_id: 3, low_confidence_kind: 'k'.repeat(100),
            why_stuck: { summary: 'x' },
          },
        },
      },
    ],
  }, async (h) => {
    const first = await h.call({ op: 'drive', goal: 'first goal' })
    const firstHandoff = first.handoff as Record<string, unknown>
    assert.equal(firstHandoff.low_confidence_kind, 'observation-all-forbidden', 'a closed-set value passes through intact')
    assert.ok(String(firstHandoff.summary).includes('先查为什么都被排除'), 'the human direction travels with it')
    const second = await h.call({ op: 'drive', goal: 'second goal' })
    const secondHandoff = second.handoff as Record<string, unknown>
    assert.equal(String(secondHandoff.low_confidence_kind).length, 32, 'the bridge bounds the classification length')
  })
})

test('session drive：停因专属事实顶层透传（observation/model_abstain/nav_error/off_envelope）', async () => {
  const handoff = {
    stop_code: 'low_confidence', step_id: 3, low_confidence_kind: 'model-unsure',
    observation: { pool_size: 7, forbidden: 2, empty_labels: 1 },
    model_abstain: { pool_size: 7, asks: 2 },
    nav_error: 'navigation failed: net::ERR_NAME_NOT_RESOLVED (chrome-error://chromewebdata/)',
    off_envelope: 'http://away.invalid/login',
    why_stuck: { summary: 'low_confidence @ step 3 — 池里至少 5 个可用候选' },
  }
  await withHarness({
    routes: [{ type: 'drive', respond: { ok: true, status: 'handoff', stop_code: 'low_confidence', handoff } }],
  }, async (h) => {
    const ho = (await h.call({ op: 'drive', goal: 'open the detail page' })).handoff as Record<string, unknown>
    assert.deepEqual(ho.observation, { pool_size: 7, forbidden: 2, empty_labels: 1 },
      'the observation counts reach the caller (why_stuck.evidence is dropped wholesale)')
    assert.deepEqual(ho.model_abstain, { pool_size: 7, asks: 2 },
      'the abstain fact reaches the caller — the only thing separating "model said no" from "no choice"')
    assert.equal(String(ho.nav_error).includes('net::ERR_NAME_NOT_RESOLVED'), true,
      'the original nav error survives the projection')
    assert.equal(ho.off_envelope, 'http://away.invalid/login', 'the landing URL survives the projection')
    assert.equal('evidence' in ho, false, 'the bridge still drops why_stuck.evidence')
  })
})

test('session drive：停因专属事实缺键 = 旧形状 / 不完整整数对象不进投影 / 文本按桥界裁剪', async () => {
  const longText = 'x'.repeat(900)
  await withHarness({
    routes: [
      {
        type: 'drive', lineIncludes: 'old shape goal',
        respond: {
          ok: true, status: 'handoff', stop_code: 'needs_value', steps: 1,
          handoff: { stop_code: 'needs_value', step_id: 1, why_stuck: { summary: 'x' } },
        },
      },
      {
        type: 'drive', lineIncludes: 'partial goal',
        respond: {
          ok: true, status: 'handoff', stop_code: 'low_confidence', steps: 2,
          handoff: {
            stop_code: 'low_confidence', step_id: 2,
            model_abstain: { pool_size: 3 },
            observation: { pool_size: 3, forbidden: 0 },
            why_stuck: { summary: 'y' },
          },
        },
      },
      {
        type: 'drive', lineIncludes: 'bounded goal',
        respond: {
          ok: true, status: 'handoff', stop_code: 'unreachable', steps: 3,
          handoff: {
            stop_code: 'unreachable', step_id: 3,
            nav_error: longText, off_envelope: longText,
            why_stuck: { summary: 'z' },
          },
        },
      },
    ],
  }, async (h) => {
    const plain = (await h.call({ op: 'drive', goal: 'old shape goal' })).handoff as Record<string, unknown>
    for (const key of ['observation', 'model_abstain', 'nav_error', 'off_envelope']) {
      assert.equal(key in plain, false, `no ${key} from the engine = no key (bridge invents nothing)`)
    }
    const partial = (await h.call({ op: 'drive', goal: 'partial goal' })).handoff as Record<string, unknown>
    assert.equal('model_abstain' in partial, false, 'a partial abstain object is not padded into a shape')
    assert.equal('observation' in partial, false, 'a partial observation object is not padded either')
    const bounded = (await h.call({ op: 'drive', goal: 'bounded goal' })).handoff as Record<string, unknown>
    assert.equal(String(bounded.nav_error).length, 300, 'nav_error is bounded at the bridge cap')
    assert.equal(String(bounded.off_envelope).length, 300, 'off_envelope is bounded at the bridge cap')
  })
})

test('session drive：低置信 top-k 顶层透传（≤5 条 / label 有界 / 缺键不补 / 无 ref 的行剔除）', async () => {
  const many = [
    ...Array.from({ length: 9 }, (_, i) => ({ ref: `e${i}`, label: 'L'.repeat(80), score: 0.5 - i / 100 })),
    { label: 'no ref here', score: 0.01 },
  ]
  await withHarness({
    routes: [
      {
        type: 'drive', lineIncludes: 'topk goal',
        respond: {
          ok: true, status: 'handoff', stop_code: 'low_confidence',
          handoff: { stop_code: 'low_confidence', step_id: 2, top_k: many, why_stuck: { summary: 's' } },
        },
      },
      {
        type: 'drive', lineIncludes: 'quiet goal',
        respond: {
          ok: true, status: 'handoff', stop_code: 'needs_value',
          handoff: { stop_code: 'needs_value', step_id: 3, why_stuck: { summary: 't' } },
        },
      },
    ],
  }, async (h) => {
    const ho = (await h.call({ op: 'drive', goal: 'topk goal' })).handoff as Record<string, unknown>
    const picks = ho.top_k as Array<Record<string, unknown>>
    assert.equal(picks.length, 5, 'the bridge bounds top-k to 5 entries')
    assert.equal(picks.every((p) => typeof p.ref === 'string' && p.ref !== ''), true,
      'rows without a ref are dropped (the bridge carries no placeholder ref)')
    assert.equal(String(picks[0]!.label).length, 40, 'labels are bounded at the bridge cap')
    assert.equal(picks[0]!.score, 0.5, 'scores pass through unchanged')
    const plain = (await h.call({ op: 'drive', goal: 'quiet goal' })).handoff as Record<string, unknown>
    assert.equal('top_k' in plain, false, 'no top_k from the engine = no key (the bridge invents nothing)')
  })
})

test('session drive：现场定位键顶层透传（expect_url/needs_value/resume_hint）', async () => {
  const handoff = {
    stop_code: 'needs_value', step_id: 4,
    expect_url: '/maps',
    needs_value: { target: 'Search term', key: 'Search term', ref: 'e4' },
    resume_hint: { hint: '#nope', missed: true },
    why_stuck: { summary: 'needs_value @ step 4', evidence: { needs_value: { key: 'Search term' } } },
  }
  await withHarness({
    routes: [{ type: 'drive', respond: { ok: true, status: 'handoff', stop_code: 'needs_value', handoff } }],
  }, async (h) => {
    const ho = (await h.call({ op: 'drive', goal: 'search something' })).handoff as Record<string, unknown>
    assert.equal(ho.expect_url, '/maps', 'the declared expect_url reaches the caller')
    assert.deepEqual(ho.needs_value, { target: 'Search term', key: 'Search term', ref: 'e4' },
      'the value need reaches the caller with target/key/ref (why_stuck.evidence is dropped wholesale)')
    assert.deepEqual(ho.resume_hint, { hint: '#nope', missed: true },
      'the missed hint reaches the caller — it is why the Agent is being asked again')
    assert.equal('evidence' in ho, false, 'the bridge still drops why_stuck.evidence')
  })
})

test('session drive：现场定位键缺键不补 / 半截对象不补 / 文本按桥界裁剪', async () => {
  const longText = 'x'.repeat(900)
  await withHarness({
    routes: [
      {
        type: 'drive', lineIncludes: 'no locator goal',
        respond: {
          ok: true, status: 'handoff', stop_code: 'budget_exceeded', steps: 1,
          handoff: { stop_code: 'budget_exceeded', step_id: 1, why_stuck: { summary: 'x' } },
        },
      },
      {
        type: 'drive', lineIncludes: 'partial locator goal',
        respond: {
          ok: true, status: 'handoff', stop_code: 'needs_value', steps: 2,
          handoff: {
            stop_code: 'needs_value', step_id: 2,
            needs_value: { target: 't', key: 'k' },
            resume_hint: { hint: '#x', missed: false },
            why_stuck: { summary: 'y' },
          },
        },
      },
      {
        type: 'drive', lineIncludes: 'bounded locator goal',
        respond: {
          ok: true, status: 'handoff', stop_code: 'needs_value', steps: 3,
          handoff: {
            stop_code: 'needs_value', step_id: 3,
            expect_url: longText,
            needs_value: { target: longText, key: longText, ref: longText },
            resume_hint: { hint: longText, missed: true },
            why_stuck: { summary: 'z' },
          },
        },
      },
    ],
  }, async (h) => {
    const plain = (await h.call({ op: 'drive', goal: 'no locator goal' })).handoff as Record<string, unknown>
    for (const key of ['expect_url', 'needs_value', 'resume_hint']) {
      assert.equal(key in plain, false, `no ${key} from the engine = no key (bridge invents nothing)`)
    }
    const partial = (await h.call({ op: 'drive', goal: 'partial locator goal' })).handoff as Record<string, unknown>
    assert.equal('needs_value' in partial, false, 'a partial value need is not padded into a shape')
    assert.equal('resume_hint' in partial, false, 'missed:false is not a missed hint')
    const bounded = (await h.call({ op: 'drive', goal: 'bounded locator goal' })).handoff as Record<string, unknown>
    assert.equal(String(bounded.expect_url).length, 300, 'expect_url is bounded at the bridge cap')
    for (const text of Object.values(bounded.needs_value as Record<string, string>)) {
      assert.equal(text.length, 300, 'each value-need text is bounded at the bridge cap')
    }
    const missed = bounded.resume_hint as Record<string, unknown>
    assert.equal(String(missed.hint).length, 300, 'the missed hint is bounded at the bridge cap')
    assert.equal(missed.missed, true, 'the flag stays a boolean fact, not text')
  })
})

test('session drive：现场事实三项顶层透传（ledger/forbidden/pool_window）原样不裁剪、畸形不入投影', async () => {
  const ledgerRows = Array.from({ length: 10 }, (_, i) => ({
    desc: `target-${String(i)}`, tries: i + 1, last_outcome: i % 2 === 0 ? 'changed' : 'no_change',
    pool: ['LEAK'],
  }))
  const forbiddenRefs = Array.from({ length: 50 }, (_, i) => `e${String(i)}`)
  const handoff = {
    stop_code: 'stuck_inert', step_id: 3,
    ledger: ledgerRows,
    forbidden: forbiddenRefs,
    pool_window: { cap: 64, pool_size: 64, at_cap: true, evicted: 3 },
    why_stuck: {
      summary: 'stuck_inert @ step 3',
      evidence: { ledger: ledgerRows, forbidden: forbiddenRefs, pool_window: { cap: 64, pool_size: 64, at_cap: true } },
    },
  }
  await withHarness({
    routes: [
      { type: 'drive', lineIncludes: 'full lifted goal', respond: { ok: true, status: 'handoff', stop_code: 'stuck_inert', handoff } },
      {
        type: 'drive', lineIncludes: 'old shape goal',
        respond: {
          ok: true, status: 'handoff', stop_code: 'budget_exceeded',
          handoff: { stop_code: 'budget_exceeded', step_id: 1, why_stuck: { summary: 'x' } },
        },
      },
      {
        type: 'drive', lineIncludes: 'partial lifted goal',
        respond: {
          ok: true, status: 'handoff', stop_code: 'needs_value',
          handoff: {
            stop_code: 'needs_value', step_id: 2,
            ledger: [{ desc: 'incomplete' }, { desc: 'complete', tries: 2, last_outcome: 'no_change' }],
            forbidden: [7, 'e1', null, 'e2'],
            pool_window: { cap: 64, pool_size: 2 },
            why_stuck: { summary: 'y' },
          },
        },
      },
      {
        type: 'drive', lineIncludes: 'empty forbidden goal',
        respond: {
          ok: true, status: 'handoff', stop_code: 'final_signal_held',
          handoff: { stop_code: 'final_signal_held', step_id: 1, forbidden: [], why_stuck: { summary: 'z' } },
        },
      },
    ],
  }, async (h) => {
    const ho = (await h.call({ op: 'drive', goal: 'full lifted goal' })).handoff as Record<string, unknown>
    assert.equal((ho.ledger as unknown[]).length, 10,
      'the bridge carries the engine-bounded ledger as-is (no bridge-side cap)')
    assert.deepEqual((ho.ledger as unknown[])[0], { desc: 'target-0', tries: 1, last_outcome: 'changed' },
      'ledger rows are rebuilt from the three registered keys (extra keys do not leak)')
    assert.deepEqual(ho.forbidden, forbiddenRefs, 'forbidden refs pass through untouched (no bridge-side cap)')
    assert.deepEqual(ho.pool_window, { cap: 64, pool_size: 64, at_cap: true },
      'the pool window is rebuilt from its three keys')
    assert.equal('evidence' in ho, false, 'the bridge still drops why_stuck.evidence')
    const plain = (await h.call({ op: 'drive', goal: 'old shape goal' })).handoff as Record<string, unknown>
    for (const key of ['ledger', 'forbidden', 'pool_window']) {
      assert.equal(key in plain, false, `no ${key} from the engine = no key (bridge invents nothing)`)
    }
    const partial = (await h.call({ op: 'drive', goal: 'partial lifted goal' })).handoff as Record<string, unknown>
    assert.deepEqual(partial.ledger, [{ desc: 'complete', tries: 2, last_outcome: 'no_change' }],
      'incomplete ledger rows are dropped, complete rows survive')
    assert.deepEqual(partial.forbidden, ['e1', 'e2'], 'only string refs survive the shape check')
    assert.equal('pool_window' in partial, false, 'a partial pool window is not padded into a shape')
    const empty = (await h.call({ op: 'drive', goal: 'empty forbidden goal' })).handoff as Record<string, unknown>
    assert.deepEqual(empty.forbidden, [], 'an empty forbidden set is a fact and stays an empty array')
  })
})

test('session drive：未决交接时 reused 回执带 handoff_open/goal_ignored/next', async () => {
  await withHarness({
    routes: [{ type: 'drive', respond: {
      ok: false, code: 'handoff_open', reused: true, goal_ignored: true,
      reason: 'a handoff is open; use driveCommand resume|redirect|finish|abort to continue this run',
      status: 'handoff', stop_code: 'off_task_page', steps: 2, model_asks: 0,
      handoff_open: { stop_code: 'off_task_page', step_id: 2, goal_digest: 'old goal', why_stuck: { summary: 'x' } },
      next: ['driveCommand resume|redirect|finish|abort continues the open handoff', 'start a new session', 'third'],
    } }],
  }, async (h) => {
    const r = await h.call({ op: 'drive', goal: 'a brand new goal' })
    assert.equal(r.ok, false)
    assert.equal(r.code, 'handoff_open')
    assert.equal(r.reused, true, 'the compat reuse fact is projected')
    assert.equal(r.goal_ignored, true, 'the ignored goal is explicit')
    assert.equal(r.status, 'handoff')
    assert.equal(r.stop_code, 'off_task_page')
    assert.equal('handoff' in r, false, 'an already-open handoff echo is NOT renamed to `handoff` (that key means a new handoff)')
    const ho = r.handoff_open as Record<string, unknown>
    assert.equal(ho.stop_code, 'off_task_page', 'the open handoff is echoed')
    assert.equal(ho.goal_digest, 'old goal', 'the active goal digest proves the new goal was not adopted')
    const next = r.next as string[]
    assert.ok(Array.isArray(next) && next.length === 3, 'next is bounded to 3 entries')
    assert.ok(next.some((s) => s.includes('driveCommand')) && next.some((s) => s.includes('new session')))
  })
})

test('session drive：被排除 frame 在两处投影（交接块顶层 + started 事件）+ 有界', async () => {
  const longOrigin = `http://frame.test/${'y'.repeat(400)}`
  const excluded = Array.from({ length: 12 }, (_, i) => ({ origin: longOrigin, index: i + 1 }))
  await withHarness({
    routes: [{
      type: 'drive',
      respond: {
        ok: true, status: 'handoff', stop_code: 'low_confidence', steps: 3,
        handoff: {
          stop_code: 'low_confidence', step_id: 3, frames_excluded: excluded,
          why_stuck: { summary: 'low_confidence @ step 3 — 目标可能在未声明的 iframe 内' },
          what_would_unblock: ['目标可能在未声明的 iframe 内：把 http://frame.test 加入 hosts 后重试'],
        },
        events: [
          { type: 'started', ok: true, url: 'http://fixture.local/page', frames_excluded: excluded },
          { type: 'log', line: 'attached' },
        ],
      },
    }],
  }, async (h) => {
    const r = await h.call({ op: 'drive', goal: 'frames goal' })
    assert.equal(r.ok, true)
    assert.equal('handoff_open' in r, false, 'a newly opened handoff is not echoed under the open-handoff key')
    const ho = r.handoff as Record<string, unknown>
    const frames = ho.frames_excluded as Array<Record<string, unknown>>
    assert.ok(Array.isArray(frames), 'the excluded-frame fact reaches the caller on the handoff block')
    assert.equal(frames.length, 8, 'the handoff projection caps excluded frames at 8')
    for (const row of frames) {
      assert.equal(typeof row.index, 'number', 'each row keeps its real frame index')
      assert.equal(String(row.origin).length, 120, 'each origin is clipped to the generated cap')
    }
    const events = r.events as Array<Record<string, unknown>>
    const started = events.find((e) => e.type === 'started') as Record<string, unknown>
    const startedFrames = started.frames_excluded as Array<Record<string, unknown>>
    assert.ok(Array.isArray(startedFrames), 'the started evidence carries the same fact (events projection)')
    assert.equal(startedFrames.length, 8, 'the event projection shares the same 8-row cap')
    assert.equal(String(startedFrames[0].origin).length, 120, 'the event projection shares the same origin cap')
    const log = events.find((e) => e.type === 'log') as Record<string, unknown>
    assert.equal('frames_excluded' in log, false, 'no engine key on an event = no bridge key')
  })
})

test('session drive：无排除帧 = 两处都不出现该键（旧形状不变）', async () => {
  await withHarness({
    routes: [{
      type: 'drive',
      respond: {
        ok: true, status: 'handoff', stop_code: 'needs_value', steps: 1,
        handoff: { stop_code: 'needs_value', step_id: 1, why_stuck: { summary: 'needs_value @ step 1' } },
        events: [{ type: 'started', ok: true, url: 'http://fixture.local/page' }],
      },
    }],
  }, async (h) => {
    const r = await h.call({ op: 'drive', goal: 'no frames goal' })
    const ho = r.handoff as Record<string, unknown>
    assert.equal('frames_excluded' in ho, false, 'no exclusions from the engine = no key on the handoff block')
    const started = (r.events as Array<Record<string, unknown>>)[0] as Record<string, unknown>
    assert.equal('frames_excluded' in started, false, 'no exclusions = no key on the started evidence either')
  })
})

test('session drive_command finish：signal 透传 + 完成回执', async () => {
  await withHarness({
    routes: [{
      type: 'driveCommand',
      lineIncludes: '"signal":{"css_exists":"#done"}',
      respond: {
        ok: true, status: 'done', stop_code: 'final_signal_held', finished: true, signal_held: true, outcome: 'close',
        command: { ok: true, finished: true, signal_held: true },
      },
    }],
  }, async (h) => {
    const r = await h.call({ op: 'drive_command', cmd: 'finish', signal: { css_exists: '#done' } })
    assert.equal(r.ok, true, 'finish with an agent-declared signal is accepted')
    assert.equal(r.status, 'done')
    assert.equal(r.stop_code, 'final_signal_held')
    const c = r.command as Record<string, unknown>
    assert.equal(c.finished, true, 'the completion receipt reaches the caller')
    assert.equal(c.signal_held, true, 'the signal-held receipt reaches the caller')
  })
})

test('session drive_command / drive_status / drive_close：闭集与往返', async () => {
  await withHarness({
    routes: [
      { type: 'driveCommand', respond: { ok: true, status: 'final_signal_held', stop_code: 'final_signal_held', url: 'http://fixture.local/detail', steps: 4, model_asks: 5, out_dir: '/tmp/pilot-run-2' } },
      { type: 'driveStatus', respond: { ok: true, status: 'done', verified: true, proof: 'predeclared', supervision: 'rescue', degraded: { reason: 'provider_degraded', since: 2, scope: 'run' }, url: 'http://fixture.local/detail', steps: 4, model_asks: 5, out_dir: '/tmp/pilot-run-2', pilot: true, attached: true, active: false, terminal: true, handoff_open: { stop_code: 'low_confidence', step_id: 3, why_stuck: { summary: 'x' } } } },
      { type: 'driveClose', respond: { ok: true, status: 'closed', url: 'http://fixture.local/detail', steps: 4, model_asks: 5, out_dir: '/tmp/pilot-run-2', pilot: true, attached: true, closed: true, summary: { ok: true, pilot: true, stop_code: 'final_signal_held', steps: 4, model_asks: 5, url: 'http://fixture.local/detail', out_dir: '/tmp/pilot-run-2' } } },
    ],
  }, async (h) => {
    const cmd = await h.call({ op: 'drive_command', cmd: 'resume', hint: 'Open the detail page' })
    assert.equal(cmd.ok, true)
    assert.equal(cmd.status, 'final_signal_held')
    const st = await h.call({ op: 'drive_status' })
    assert.equal(st.ok, true)
    assert.equal(st.op, 'drive_status')
    assert.equal(st.steps, 4)
    assert.equal(st.active, false)
    assert.equal(st.terminal, true)
    assert.equal(st.verified, true, 'drive_status exposes the acceptance flag')
    assert.equal(st.proof, 'predeclared', 'drive_status exposes the proof source')
    assert.equal(st.supervision, 'rescue', 'drive_status exposes the supervision level')
    assert.deepEqual(st.degraded, { reason: 'provider_degraded', since: 2, scope: 'run' },
      'drive_status exposes the bounded degraded fact')
    // drive_status 的 `handoff_open` 是同一交接的回显，键名跟事实走（不混进 `handoff`）。
    assert.equal('handoff' in st, false, 'a read-only echo is not reported as a newly opened handoff')
    assert.equal((st.handoff_open as Record<string, unknown>).stop_code, 'low_confidence')
    const cl = await h.call({ op: 'drive_close' })
    assert.equal(cl.ok, true)
    assert.equal(cl.op, 'drive_close')
    assert.equal(cl.closed, true)
    const sm = cl.summary as Record<string, unknown>
    assert.equal(sm.stop_code, 'final_signal_held')
    assert.equal(sm.steps, 4)
  })
})

test('session drive：引擎失败 = engineFailure 形状（session 继续存活，不泄露池）', async () => {
  await withHarness({
    routes: [{ type: 'drive', respond: { ok: false, code: 'config_error', reason: 'attached page outside hosts', session_alive: true, pool: ['LEAK'] } }],
  }, async (h) => {
    const r = await h.call({ op: 'drive', goal: 'x' })
    assert.equal(r.ok, false)
    assert.equal(r.code, 'config_error')
    assert.equal(r['session_alive'], true)
    assert.ok(!('pool' in r) && !('candidates' in r))
  })
})

test('session drive：终态 resume 的 drive_terminal/reason 透传 + target 到达引擎', async () => {
  await withHarness({
    routes: [
      // lineIncludes 断言 target 真的组进了引擎指令行（桥静默丢弃 target 的回归会被拦住）。
      { type: 'driveCommand', lineIncludes: '"target":"search-term"', respond: {
        ok: false, code: 'drive_terminal', reason: 'the pilot driver is terminal; start a new session to drive again',
        stop_code: 'final_signal_held', status: 'done', outcome: 'stay', cmd: 'resume',
      } },
    ],
  }, async (h) => {
    const r = await h.call({ op: 'drive_command', cmd: 'resume', value: 'amber', target: 'search-term' })
    assert.equal(r.ok, false)
    assert.equal(r.code, 'drive_terminal')
    assert.equal(r.reason, 'the pilot driver is terminal; start a new session to drive again')
    assert.equal(r.stop_code, 'final_signal_held')
    assert.equal(r.outcome, 'stay')
    assert.equal(r.cmd, 'resume')
  })
})

test('session drive：失败回执 reason 为空时回落嵌套 command.reason', async () => {
  await withHarness({
    routes: [{ type: 'driveCommand', respond: {
      ok: false, code: 'config_error', cmd: 'resume', outcome: 'stay',
      command: { type: 'command_result', ok: false, code: 'config_error', reason: 'resume without an open handoff' },
    } }],
  }, async (h) => {
    const r = await h.call({ op: 'drive_command', cmd: 'resume' })
    assert.equal(r.ok, false)
    assert.equal(r.code, 'config_error')
    assert.equal(r.reason, 'resume without an open handoff', 'the nested single-line reason reaches the caller')
  })
})

/* ---- 4.5b 引擎有、桥此前丢的七项事实：逐项到达 / 缺键不补 / 超长裁剪 ---- */

test('started 事件：expect_url/attached/out_dir 到达桥面事件行（超长裁剪）', async () => {
  const started = {
    type: 'started', ok: true, attached: true, url: 'http://fixture.local/page',
    out_dir: `/tmp/${'d'.repeat(400)}`, expect_url: `/${'e'.repeat(400)}`,
    frames_excluded: undefined, pilot: true,
  }
  await withHarness({
    routes: [{ type: 'drive', respond: { ok: true, status: 'await_pick', started, events: [started] } }],
  }, async (h) => {
    const r = await h.call({ op: 'drive', goal: 'started evidence' })
    const events = r.events as Array<Record<string, unknown>>
    const ev = events.find((e) => e.type === 'started') as Record<string, unknown>
    assert.equal(ev.attached, true, 'attached reaches the started event row')
    assert.equal(String(ev.out_dir).length, 300, 'out_dir is clipped to the started cap')
    assert.equal(String(ev.expect_url).length, 300, 'expect_url is clipped to the started cap')
    assert.equal(String(ev.url), 'http://fixture.local/page', 'url keeps its existing shape')
  })
  await withHarness({
    routes: [{ type: 'drive', respond: { ok: true, status: 'await_pick', events: [{ type: 'started', ok: true, url: 'http://fixture.local/page' }] } }],
  }, async (h) => {
    const r = await h.call({ op: 'drive', goal: 'old started shape' })
    const ev = (r.events as Array<Record<string, unknown>>)[0] as Record<string, unknown>
    assert.equal('attached' in ev, false, 'no engine key = no bridge key (attached)')
    assert.equal('out_dir' in ev, false, 'no engine key = no bridge key (out_dir)')
    assert.equal('expect_url' in ev, false, 'no engine key = no bridge key (expect_url)')
  })
})

test('read：matched_count/matched_zero 到达桥面（缺键不补）', async () => {
  await withHarness({
    routes: [
      { type: 'read', lineIncludes: '"selector":"#x"', respond: { ok: true, what: 'text', selector: '#x', value: 'first', matched_count: 3 } },
      { type: 'read', lineIncludes: '"selector":"#none"', respond: { ok: true, what: 'text', selector: '#none', value: null, matched_count: 0, matched_zero: true } },
      { type: 'read', lineIncludes: '"selector":"#v"', respond: { ok: true, what: 'value', selector: '#v', value: 'v' } },
    ],
  }, async (h) => {
    const one = await h.call({ op: 'read', what: 'text', selector: '#x' })
    assert.equal(one.matched_count, 3, 'the match count reaches the caller')
    assert.equal('matched_zero' in one, false, 'a nonzero count never invents matched_zero')
    const zero = await h.call({ op: 'read', what: 'text', selector: '#none' })
    assert.equal(zero.matched_count, 0)
    assert.equal(zero.matched_zero, true, 'zero hits are distinguishable from an empty value')
    const none = await h.call({ op: 'read', what: 'value', selector: '#v' })
    assert.equal('matched_count' in none, false, 'no engine count = no bridge key')
    assert.equal('matched_zero' in none, false)
  })
})

test('act scroll：container + scroll_target/source/ambiguous_candidates 到达桥面（超长裁剪）', async () => {
  await withHarness({
    routes: [{
      type: 'act', targetIncludes: 'scrolling',
      respond: {
        ok: true, op: 'scroll', target: 'page', executed: true, ref: null, how: 'scrolled',
        changed: true, moved: true, delta: 120, url: 'http://fixture.local/page',
        scroll_target: `div#${'t'.repeat(400)}`, scroll_target_source: 'fallback',
        ambiguous_candidates: 2, container: `div#${'c'.repeat(400)}`,
        scroll: { scrollTop: 400, scrollHeight: 1200, clientHeight: 800 },
      },
    }],
  }, async (h) => {
    const r = await h.call({ op: 'act', act_op: 'scroll', target: 'scrolling-target', to: 'bottom' })
    assert.equal(r.ok, true)
    assert.equal(String(r.scroll_target).length, 300, 'scroll_target is clipped to its cap')
    assert.equal(r.scroll_target_source, 'fallback', 'the source fact survives')
    assert.equal(r.ambiguous_candidates, 2, 'the fallback candidate count survives')
    assert.equal(String(r.container).length, 120, 'container is clipped to its cap')
  })
  await withHarness({
    routes: [{ type: 'act', targetIncludes: 'plainscroll', respond: {
      ok: true, op: 'scroll', target: '#list', executed: true, ref: 'e1', how: 'scrolled',
      changed: false, moved: false, url: 'http://fixture.local/page',
    } }],
  }, async (h) => {
    const r = await h.call({ op: 'act', act_op: 'scroll', target: 'plainscroll-target' })
    assert.equal('container' in r, false, 'standard path = no container key')
    assert.equal('scroll_target' in r, false, 'no engine surface facts = no keys')
  })
})

test('act after：post:true 追加有界后置回读；缺省时旧形状逐字节不变', async () => {
  const legacyAfter = {
    url: 'http://fixture.local/next',
    counts: { elements: 7, admitted: 5, omitted: 2 },
    truncated: false,
    title: 'legacy-title',
  }
  await withHarness({
    routes: [
      {
        // 请求行必须真的带上 post:true 才命中——证明桥把 opt-in 透传到了引擎。
        type: 'act', targetIncludes: 'poston', lineIncludes: '"post":true',
        respond: {
          ok: true, op: 'click', target: 'poston-target', executed: true, ref: 'e1', how: 'clicked',
          changed: true, url: 'http://fixture.local/next',
          after: {
            ...legacyAfter,
            title: `t${'i'.repeat(400)}`,
            settled: { settled: true, waited_ms: 120, mutations: 3 },
            region_text: 'r'.repeat(500),
            admitted: [
              { label: 'L'.repeat(60), hint: 'h'.repeat(300) },
              ...Array.from({ length: 5 }, (_, i) => ({ label: `row-${i}`, hint: `hint-${i}` })),
            ],
          },
        },
      },
      {
        type: 'act', targetIncludes: 'postoff',
        respond: {
          ok: true, op: 'click', target: 'postoff-target', executed: true, ref: 'e2', how: 'clicked',
          changed: false, url: 'http://fixture.local/page', after: legacyAfter,
        },
      },
    ],
  }, async (h) => {
    const on = await h.call({ op: 'act', act_op: 'click', target: 'poston-target', post: true })
    assert.equal(on.ok, true)
    const after = on.after as Record<string, unknown>
    assert.equal(String(after.title).length, 200, 'title is capped at 200 when post is on')
    assert.deepEqual(after.settled, { settled: true, waited_ms: 120, mutations: 3 })
    assert.equal(String(after.region_text).length, 450, 'region_text is capped at 450')
    const rows = after.admitted as Array<Record<string, unknown>>
    assert.equal(rows.length, 5, 'admitted is capped at 5 rows')
    assert.equal(String(rows[0].label).length, 40, 'admitted label is clipped to 40')
    assert.equal(String(rows[0].hint).length, 200, 'admitted hint is clipped to 200')
    assert.equal('ref' in (rows[0] as Record<string, unknown>), false, 'ref never becomes an action address')

    const off = await h.call({ op: 'act', act_op: 'click', target: 'postoff-target' })
    assert.equal(off.ok, true)
    assert.deepEqual(off.after, legacyAfter, 'default post keeps the legacy after byte for byte')
    assert.deepEqual(Object.keys(off.after as Record<string, unknown>).sort(), ['counts', 'title', 'truncated', 'url'])
    const paused = await h.call({ op: 'act', act_op: 'click', target: 'postoff-target', post: false })
    assert.deepEqual(paused.after, legacyAfter, 'post:false keeps the legacy after byte for byte')
  })
})

test('act post：非法值 = config_error（动作前拒绝）', async () => {
  await withHarness({ routes: [] }, async (h) => {
    const r = await h.call({ op: 'act', act_op: 'click', target: 'never-runs', post: 'yes' as unknown as boolean })
    assert.equal(r.ok, false)
    assert.equal(r.code, 'config_error')
    assert.match(String(r.reason), /post must be a boolean/)
    const arr = await h.call({ op: 'act', act_op: 'click', target: 'never-runs', post: [] as unknown as boolean })
    assert.equal(arr.ok, false)
    assert.equal(arr.code, 'config_error')
    assert.match(String(arr.reason), /post must be a boolean or an object/)
  })
})

test('act post 对象：{read}/{extract} 透传引擎并在 after 有界复制 + 模型可见渲染', async () => {
  const legacyAfter = {
    url: 'http://fixture.local/next',
    counts: { elements: 7, admitted: 5, omitted: 2 },
    truncated: false,
    title: 'legacy-title',
  }
  const longValue = 'v'.repeat(2500)
  const longSelector = 's'.repeat(400)
  const longCell = `t0-${'x'.repeat(2500)}`
  const rows = Array.from({ length: 25 }, (_, i) => ({ title: i === 0 ? longCell : `t${i}-${'x'.repeat(2500)}` }))
  await withHarness({
    routes: [
      {
        // 请求行必须逐字节带上对象 post——证明桥未在本地拒绝/改写对象，而是透传给引擎。
        type: 'act', targetIncludes: 'postobj-read',
        lineIncludes: '"post":{"read":{"selector":"#state","what":"text"}}',
        respond: {
          ok: true, op: 'click', target: 'postobj-read', executed: true, ref: 'e1', how: 'clicked',
          changed: true, url: 'http://fixture.local/next',
          after: {
            ...legacyAfter,
            read: {
              ok: true, what: 'text', selector: longSelector, value: longValue,
              matched_count: 2,
            },
          },
        },
      },
      {
        type: 'act', targetIncludes: 'postobj-extract',
        lineIncludes: '"post":{"extract":{"rows":".card","fields":{"title":".title"}}}',
        respond: {
          ok: true, op: 'click', target: 'postobj-extract', executed: true, ref: 'e2', how: 'clicked',
          changed: true, url: 'http://fixture.local/next',
          after: {
            ...legacyAfter,
            extract: {
              ok: true, rows, count: 25, capped: false, max_items: 25, blank_rows: 0,
              settled: true, scroll_settled: true, offset: 0, total: 25, has_more: false,
            },
          },
        },
      },
      {
        type: 'act', targetIncludes: 'postobj-fail',
        lineIncludes: '"post":{"read":{"selector":"#nope"}}',
        respond: {
          ok: true, op: 'click', target: 'postobj-fail', executed: true, ref: 'e3', how: 'clicked',
          changed: true, url: 'http://fixture.local/next',
          after: {
            ...legacyAfter,
            read: {
              ok: false, code: 'matched_zero', reason: 'post read text(#nope) matched 0 elements',
              what: 'text', selector: '#nope', value: null, matched_count: 0, matched_zero: true,
            },
          },
        },
      },
    ],
  }, async (h) => {
    const readRun = await h.call({
      op: 'act', act_op: 'click', target: 'postobj-read',
      post: { read: { selector: '#state', what: 'text' } },
    })
    assert.equal(readRun.ok, true)
    const readAfter = readRun.after as Record<string, unknown>
    const read = readAfter.read as Record<string, unknown>
    assert.equal(read.ok, true)
    assert.equal(read.what, 'text')
    assert.equal(String(read.selector).length, 300, 'after.read.selector is capped at 300')
    assert.equal(String(read.value).length, 2000, 'after.read.value is capped at 2000')
    assert.equal(read.value_truncated, true, 'a capped read value is flagged')
    assert.equal(read.matched_count, 2)
    assert.equal('ref' in read, false, 'no invented keys in after.read')
    const readText = renderSessionResult(readRun)
    assert.ok(readText.includes('after.read: text('), 'render shows the read subject')
    assert.ok(readText.includes('(truncated)'), 'render marks the capped value')
    assert.ok(readText.length < 6000, `read rendering stays bounded (got ${readText.length})`)

    const extractRun = await h.call({
      op: 'act', act_op: 'click', target: 'postobj-extract',
      post: { extract: { rows: '.card', fields: { title: '.title' } } },
    })
    assert.equal(extractRun.ok, true)
    const extractAfter = extractRun.after as Record<string, unknown>
    const extract = extractAfter.extract as Record<string, unknown>
    assert.equal(extract.ok, true)
    const kept = extract.rows as Array<Record<string, unknown>>
    assert.ok(kept.length >= 1 && kept.length <= 20, `after.extract rows are capped (got ${kept.length})`)
    assert.ok(JSON.stringify(kept).length <= 12000, `after.extract rows stay within 12000 chars (got ${JSON.stringify(kept).length})`)
    assert.equal(extract.rows_truncated, true, 'row truncation is visible')
    assert.equal(extract.cells_truncated, true, 'cell truncation is visible')
    assert.equal(String(kept[0]?.title).length, 2000, 'extract cells are capped at 2000')
    assert.equal(extract.count, 25, 'engine count fact is copied, not recomputed')
    assert.equal(extract.max_items, 25)
    assert.equal(extract.settled, true)
    const extractText = renderSessionResult(extractRun)
    assert.ok(extractText.includes('after.extract: 25 row(s)'), 'render shows the extract count')
    assert.ok(extractText.includes('rows truncated') && extractText.includes('cells truncated'), 'render flags truncation')
    assert.ok(extractText.includes('"title":"t0-'), 'render includes the extracted rows')
    assert.ok(extractText.length < 20000, `extract rendering stays bounded (got ${extractText.length})`)

    const failRun = await h.call({
      op: 'act', act_op: 'click', target: 'postobj-fail',
      post: { read: { selector: '#nope' } },
    })
    assert.equal(failRun.ok, true, 'a failed post read never flips the action ok')
    assert.equal(failRun.executed, true)
    assert.equal(failRun.code, undefined)
    const failRead = (failRun.after as Record<string, unknown>).read as Record<string, unknown>
    assert.equal(failRead.ok, false)
    assert.equal(failRead.code, 'matched_zero')
    const failText = renderSessionResult(failRun)
    assert.ok(failText.includes('after.read: FAIL matched_zero'), 'render surfaces the failed post read')
  })
})

test('drive_close：note（未起驾驶）与 already（重复关闭）到达桥面', async () => {
  const note = `no pilot driver was started in this session ${'n'.repeat(400)}`
  await withHarness({
    routes: [{ type: 'driveClose', respond: { ok: true, closed: false, note } }],
  }, async (h) => {
    const first = await h.call({ op: 'drive_close' })
    assert.equal(first.closed, false)
    assert.equal(String(first.note).length, 300, 'the no-driver note reaches the caller, bounded')
  })
  await withHarness({
    routes: [{ type: 'driveClose', respond: { ok: true, closed: true, already: true, out_dir: '/tmp/pilot-closed' } }],
  }, async (h) => {
    const second = await h.call({ op: 'drive_close' })
    assert.equal(second.closed, true)
    assert.equal(second.already, true, 'a repeated close is visible as already:true')
    assert.equal(second.out_dir, '/tmp/pilot-closed')
  })
})

test('events[] handoff：完整交接块到达桥面事件行（有界、缺键不补）', async () => {
  const handoff = {
    stop_code: 'off_task_page', step_id: 2, goal_digest: 'g', expect_url: '/page',
    why_stuck: { summary: 's', evidence: { off_envelope: 'http://away.invalid/x' } },
    what_would_unblock: ['redirect back'], pool: ['LEAK'], candidates: ['LEAK'],
  }
  await withHarness({
    routes: [{ type: 'drive', respond: {
      ok: true, status: 'handoff', stop_code: 'off_task_page',
      events: [{ type: 'handoff', pilot: true, unsolicited: true, handoff }],
    } }],
  }, async (h) => {
    const r = await h.call({ op: 'drive', goal: 'handoff event' })
    const ev = (r.events as Array<Record<string, unknown>>).find((e) => e.type === 'handoff') as Record<string, unknown>
    const ho = ev.handoff as Record<string, unknown>
    assert.ok(ho !== undefined, 'the handoff block reaches the events row')
    assert.equal(ho.stop_code, 'off_task_page')
    assert.equal(ho.step_id, 2)
    assert.equal(ho.expect_url, '/page')
    assert.ok(!('pool' in ho) && !('candidates' in ho), 'the events row never carries pool/candidate rows')
    assert.equal('why_stuck' in ho, false, 'the evidence block stays dropped (top-level facts only)')
  })
  await withHarness({
    routes: [{ type: 'drive', respond: { ok: true, status: 'await_pick', events: [{ type: 'handoff', pilot: true }] } }],
  }, async (h) => {
    const r = await h.call({ op: 'drive', goal: 'bare handoff event' })
    const ev = (r.events as Array<Record<string, unknown>>)[0] as Record<string, unknown>
    assert.equal('handoff' in ev, false, 'a handoff event without a block invents no key')
  })
})

test('drive：首轮响应 started 块到达桥面（有界、缺键不补）', async () => {
  const started = {
    type: 'started', ok: true, attached: true, url: 'http://fixture.local/page',
    out_dir: '/tmp/pilot-started', expect_url: '/page', pilot: true,
    frames_excluded: [{ origin: `http://frame.test/${'z'.repeat(400)}`, index: 2 }],
    code: `c${'o'.repeat(200)}`, reason: `r${'e'.repeat(400)}`,
  }
  await withHarness({
    routes: [{ type: 'drive', respond: { ok: true, status: 'await_pick', started } }],
  }, async (h) => {
    const r = await h.call({ op: 'drive', goal: 'started block' })
    const st = r.started as Record<string, unknown>
    assert.ok(st !== undefined, 'the started block reaches the first drive response')
    assert.equal(st.ok, true)
    assert.equal(st.attached, true)
    assert.equal(st.url, 'http://fixture.local/page')
    assert.equal(st.out_dir, '/tmp/pilot-started')
    assert.equal(st.expect_url, '/page')
    assert.equal(String(st.code).length, 120, 'code is clipped')
    assert.equal(String(st.reason).length, 300, 'reason is clipped')
    const frames = st.frames_excluded as Array<{ origin: string; index: number }>
    assert.equal(frames.length, 1)
    assert.equal(frames[0]!.origin.length, 120, 'excluded frame origin shares the handoff cap')
  })
  await withHarness({
    routes: [{ type: 'drive', respond: { ok: true, status: 'await_pick' } }],
  }, async (h) => {
    const r = await h.call({ op: 'drive', goal: 'no started block' })
    assert.equal('started' in r, false, 'no engine started block = no bridge key')
  })
})

test('drive_close summary：failed_asks/cache/expect_url/code/reason/last_error 到达桥面', async () => {
  const summary = {
    type: 'pilot_end', pilot: true, ok: false, stop_code: 'off_task_page', steps: 3, max_steps: 8,
    conf_floor: 0.5, model_asks: 2, rule_picks: 1, model_picks: 1, handoffs: 1, fallbacks: 0,
    driver: 'model', failed_asks: 1, aborted: false,
    cache: { hits: 4, misses: 2, extra: 'LEAK' },
    url: 'http://fixture.local/detail',
    out_dir: `/tmp/${'o'.repeat(400)}`,
    expect_url: `/${'e'.repeat(400)}`,
    code: `c${'o'.repeat(200)}`,
    reason: `r${'e'.repeat(400)}`,
    last_error: `l${'a'.repeat(400)}`,
    pool: ['LEAK'],
  }
  await withHarness({
    routes: [{ type: 'driveClose', respond: {
      ok: true, closed: true, pilot: true, attached: true, steps: 3, model_asks: 2,
      out_dir: '/tmp/pilot-summary', summary, events: [],
    } }],
  }, async (h) => {
    const r = await h.call({ op: 'drive_close' })
    const sm = r.summary as Record<string, unknown>
    assert.equal(sm.failed_asks, 1, 'failed asks reach the caller')
    assert.deepEqual(sm.cache, { hits: 4, misses: 2 }, 'cache is bounded to the two counts')
    assert.equal(sm.driver, 'model')
    assert.equal(String(sm.out_dir).length, 300, 'out_dir is clipped by the summary cap')
    assert.equal(String(sm.expect_url).length, 300, 'expect_url is clipped by the summary cap')
    assert.equal(String(sm.code).length, 120, 'code is clipped by the summary cap')
    assert.equal(String(sm.reason).length, 300, 'reason is clipped by the summary cap')
    assert.equal(String(sm.last_error).length, 300, 'last_error is clipped by the summary cap')
    assert.ok(!('pool' in sm), 'engine extras never leak through the summary')
  })
  await withHarness({
    routes: [{ type: 'driveClose', respond: {
      ok: true, closed: true, summary: { type: 'pilot_end', pilot: true, stop_code: 'final_signal_held', steps: 1 },
    } }],
  }, async (h) => {
    const r = await h.call({ op: 'drive_close' })
    const sm = r.summary as Record<string, unknown>
    for (const key of ['failed_asks', 'cache', 'expect_url', 'code', 'reason', 'last_error']) {
      assert.equal(key in sm, false, `no engine ${key} = no bridge key`)
    }
  })
})

/* ---- 4.6 extract 稳定读：双指标缺省门证据透传（F89） ---- */

test('extract settled：缺省门证据透传（F89）', async () => {
  await withHarness({
    routes: [
      // 缺省 extract（无 waitSettled 字段）：引擎响应带 settled=false + blank_rows=2（懒渲染骨架）
      { type: 'extract', lineIncludes: 'extract', respond: {
        ok: true, rows: [{ name: '' }, { name: '' }], count: 2, capped: false,
        blank_rows: 2, settled: false, scroll_settled: true,
      } },
    ],
  }, async (h) => {
    const r = await h.call({ op: 'extract', rows: '.h-row', fields: { name: '.' } })
    assert.equal(r.ok, true)
    // F6 教训的直接适用：投影丢键 = 白做——三个键都必须到达桥面
    assert.equal(r['blank_rows'], 2)
    assert.equal(r['settled'], false)
    assert.equal(r['scroll_settled'], true)
  })
})

test('extract settled：opt-out 无 settled 键（形状不变）+ 非法值 config_error', async () => {
  await withHarness({
    routes: [
      // opt-out 请求体带 "waitSettled":false：引擎回 opt-out 形状（settled 缺席）
      { type: 'extract', lineIncludes: '"waitSettled":false', respond: {
        ok: true, rows: [{ name: '' }], count: 1, capped: false, blank_rows: 1, scroll_settled: true,
      } },
    ],
  }, async (h) => {
    const r = await h.call({ op: 'extract', rows: '.h-row', fields: { name: '.' }, wait_settled: false })
    assert.equal(r.ok, true)
    assert.ok(!('settled' in r), 'opt-out = no gate = no settled key (never claim stability without evidence)')
    assert.equal(r['blank_rows'], 1)
    assert.equal(r['scroll_settled'], true)
    const bad = await h.call({ op: 'extract', rows: '.h-row', fields: { name: '.' }, wait_settled: 'yes' as unknown as boolean })
    assert.equal(bad.ok, false)
    assert.equal(bad.code, 'config_error')
  })
})

test('shape_problem：落空时的形状判别有界透传（kind 闭集 + reason/suggestion ≤200）', async () => {
  await withHarness({
    routes: [{
      type: 'act', targetIncludes: 'shaped',
      respond: {
        ok: false, code: 'target_not_found', executed: false, url: 'http://fixture.local/page',
        reason: 'target "button 搜索" matched nothing in a pool of 61 element(s)',
        // 引擎实际形状：同一份同时进 diagnostics（引擎构造）与顶层（会话回显）。
        shape_problem: { kind: 'role-word-plus-text', reason: 'r'.repeat(400), suggestion: 's'.repeat(400) },
        diagnostics: {
          target: 'button 搜索', pool_size: 61, hint_shape: 'bare', hint_len: 9,
          shape_problem: { kind: 'role-word-plus-text', reason: 'r'.repeat(400), suggestion: 's'.repeat(400) },
        },
      },
    }],
  }, async (h) => {
    const r = await h.call({ op: 'act', act_op: 'click', target: 'shaped-target' })
    assert.equal(r.ok, false)
    assert.equal(r.code, 'target_not_found')
    // 形状判别随 diagnostics 透传（引擎把它放在 diagnostics 里；会话线另在顶层回显同一份）。
    const sp = (r['diagnostics'] as Record<string, unknown> | undefined)?.['shape_problem'] as Record<string, unknown> | undefined
    assert.ok(sp !== undefined, 'shape_problem must reach the bridge diagnostics block')
    assert.equal(sp['kind'], 'role-word-plus-text', 'kind must survive the closed-set filter')
    assert.equal(String(sp['reason']).length, 200, 'reason must be clipped to 200')
    assert.equal(String(sp['suggestion']).length, 200, 'suggestion must be clipped to 200')
    // diagnostics 内的同一份也要透传（引擎给才有）
    const diag = r['diagnostics'] as Record<string, unknown>
    assert.ok(diag !== undefined, 'diagnostics must still pass through')
    assert.equal(diag['pool_size'], 61)
  })
})

test('shape_problem：未知 kind 被丢弃（闭集纪律，不外扩词面）', async () => {
  await withHarness({
    routes: [{
      type: 'act', targetIncludes: 'shapedbad',
      respond: {
        ok: false, code: 'target_not_found', executed: false, url: 'http://fixture.local/page',
        shape_problem: { kind: 'made-up-kind', reason: 'x' },
      },
    }],
  }, async (h) => {
    const r = await h.call({ op: 'act', act_op: 'click', target: 'shapedbad-target' })
    const diag = r['diagnostics'] as Record<string, unknown> | undefined
    assert.ok(diag === undefined || !('shape_problem' in diag), 'unknown kind must not be projected (closed set stays closed)')
  })
})

test('execution_state：action-timeout 的 unknown 派发事实透传', async () => {
  await withHarness({
    routes: [{
      type: 'act', targetIncludes: 'timing',
      respond: {
        ok: false, code: 'action-timeout', executed: false, url: 'http://fixture.local/page',
        reason: 'still not actionable: it is not just slow', execution_state: 'unknown',
      },
    }],
  }, async (h) => {
    const r = await h.call({ op: 'act', act_op: 'click', target: 'timing-target' })
    assert.equal(r.code, 'action-timeout')
    assert.equal(r['execution_state'], 'unknown', 'unknown dispatch must reach the caller (never silently "not executed")')
  })
})

test('execution_state：其它失败不补该键（形状不变）', async () => {
  await withHarness({
    routes: [{
      type: 'act', targetIncludes: 'notiming',
      respond: { ok: false, code: 'target_not_found', executed: false, url: 'http://fixture.local/page', reason: 'no match' },
    }],
  }, async (h) => {
    const r = await h.call({ op: 'act', act_op: 'click', target: 'notiming-target' })
    assert.ok(!('execution_state' in r), 'no engine key = no bridge key')
  })
})

test('buildEnv：有头浏览器需要的显示变量必须透过（DISPLAY/XAUTHORITY/WAYLAND_DISPLAY）', async () => {
  const { buildEnv } = await import('../src/bridge.ts')
  const saved = { DISPLAY: process.env['DISPLAY'], XAUTHORITY: process.env['XAUTHORITY'] }
  try {
    process.env['DISPLAY'] = ':99'
    process.env['XAUTHORITY'] = '/tmp/xauth-probe'
    const env = buildEnv({ repoPath: '.', envMode: 'allowlist', forwardEnv: [] } as never)
    assert.equal(env['DISPLAY'], ':99', 'DISPLAY must reach the engine child (headful otherwise never starts)')
    assert.equal(env['XAUTHORITY'], '/tmp/xauth-probe', 'XAUTHORITY must reach the engine child')
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v
    }
  }
})

test('sessionGoneMessage：idle 回收要说清是超时回收并给重开方式', async () => {
  const { sessionGoneMessage } = await import('../src/session.ts')
  const reaped = sessionGoneMessage('s-abc', 'idle_timeout')
  assert.ok(/reclaimed after idle timeout/.test(reaped), `idle 回收要说清是超时回收（拿到 ${reaped}）`)
  assert.ok(/open a new session/.test(reaped), `应给出重开方式（拿到 ${reaped}）`)
  assert.ok(/idle_timeout_ms/.test(reaped), `应提到可调大 TTL（拿到 ${reaped}）`)
  // 其它死因 / 未知会话仍是原来的"不存在"文案（键集与措辞不变）
  assert.equal(sessionGoneMessage('s-abc'), 'no live session "s-abc"')
  assert.equal(sessionGoneMessage('s-abc', 'child_exited'), 'no live session "s-abc"')
})

test('看门狗：引擎静默超阈 → engine_unresponsive（kill + 证据 + 无 stop_code）', async () => {
  await withHarness({ manager: { watchdogMs: 120 }, routes: [{ type: 'act', silent: true, respond: {} }] }, async (h) => {
    const r = await h.call({ op: 'act', act_op: 'click', target: '#x' })
    assert.equal(r.ok, false, 'a silent engine is a real failure, not a budget')
    assert.equal(r.code, 'engine_unresponsive')
    assert.equal(r.session_alive, false, 'the engine is killed: the session is gone')
    assert.equal(r.stop_code, undefined, 'silence never carries a stop_code (budget is a reply, not a timeout)')
    assert.equal(typeof r.silent_ms, 'number')
    assert.ok(String(r.evidence ?? '').endsWith('session-stalled.json'))
  })
})

test('看门狗：无 id 的进度行复位计时器（长 op 不被误杀）', async () => {
  await withHarness({
    manager: { watchdogMs: 200 },
    progress: { everyMs: 30, lines: [{ type: 'drive_progress', step: 1 }] },
    routes: [{ type: 'act', delayMs: 500, respond: { ok: true, changed: true } }],
  }, async (h) => {
    const r = await h.call({ op: 'act', act_op: 'click', target: '#x' })
    assert.equal(r.ok, true, 'progress lines keep a slow-but-alive op alive')
  })
})

test('reaper：在途请求不算空闲（长 drive 不被 idle 回收）', async () => {
  await withHarness({
    // idleMs 会被钳到 BRIDGE_SESSION_IDLE.minExplicitMs（1000ms）：在途 op 必须比它长才算数。
    manager: { idleMs: 1000, reaperMs: 60 },
    routes: [{ type: 'drive', delayMs: 2500, respond: { ok: true, status: 'done', steps: 2, url: 'http://fixture.local/dash' } }],
  }, async (h) => {
    const r = await h.call({ op: 'drive', goal: 'reach the dashboard' })
    assert.equal(r.ok, true, 'a slow in-flight drive is not idle')
    const list = await h.call({ op: 'list' })
    const rows = Array.isArray(list.sessions) ? list.sessions as Array<Record<string, unknown>> : []
    assert.equal(rows.some((s) => s['session_id'] === h.sid), true,
      'the session survived a long drive instead of being reaped mid-flight')
    const after = await h.call({ op: 'observe' })
    assert.equal(after.ok, true, 'and it is still usable afterwards')
  })
})

test('reaper：引擎一直说话却永不回执 → 在途绝对上限判死（不是无限续命）', async () => {
  await withHarness({
    // 进度行每 25ms 复位看门狗（600s 缺省）：只有 pendingMaxMs 能兜住"这一条永远不回"。
    manager: { idleMs: 60_000, reaperMs: 40, pendingMaxMs: 1200 },
    progress: { everyMs: 25 },
    routes: [{ type: 'observe', silent: true, respond: {} }],
  }, async (h) => {
    const r = await h.call({ op: 'observe' })
    assert.equal(r.ok, false, 'a request that never gets a reply must not hang forever')
    assert.equal(r.code, 'engine_unresponsive')
    assert.equal(r.session_alive, false)
    assert.ok(String(r.reason).includes('without a reply'), `reason must name the stuck request (got ${String(r.reason)})`)
    assert.ok(typeof r.evidence === 'string' && (r.evidence as string).endsWith('session-stuck.json'),
      `stuck evidence must be on disk (got ${String(r.evidence)})`)
  })
})

test('reaper：空闲会话照常回收，并说清是 idle 超时而不是"不存在"', async () => {
  await withHarness({ manager: { idleMs: 1000, reaperMs: 60 } }, async (h) => {
    await new Promise((resolve) => setTimeout(resolve, 1700))
    const r = await h.call({ op: 'observe' })
    assert.equal(r.ok, false)
    assert.equal(r.code, 'session_not_found')
    assert.equal(r.reclaimed, true, 'a bridge-reaped session says it was reclaimed')
    assert.ok(String(r.reason).includes('reclaimed after idle timeout'),
      `reason must explain the reclaim (got ${String(r.reason)})`)
  })
})

test('预算停不是终态：can_continue/budget 透出，continue 续跑同一驾驶段', async () => {
  await withHarness({
    routes: [{
      type: 'drive',
      respond: {
        ok: true, status: 'handoff', stop_code: 'budget_exceeded', terminal: false, can_continue: true,
        budget: { granted: 32, used: 32, remaining: 0, extend_default: 32, ceiling: 400 },
      },
    }, {
      type: 'driveCommand',
      respond: { ok: true, outcome: 'drive', status: 'handoff', stop_code: 'budget_exceeded', terminal: false, can_continue: true },
    }],
  }, async (h) => {
    const r = await h.call({ op: 'drive', goal: 'open the detail page' })
    assert.equal(r.ok, true)
    assert.equal(r.stop_code, 'budget_exceeded')
    assert.equal(r.terminal, false, 'a budget stop is not terminal')
    assert.equal(r.can_continue, true)
    assert.deepEqual(r.budget, { granted: 32, used: 32, remaining: 0, extend_default: 32, ceiling: 400 })
    const c = await h.call({ op: 'drive_command', cmd: 'continue', extend_steps: 32 })
    assert.equal(c.ok, true)
    assert.equal(c.outcome, 'drive', 'continue resumes the same pilot state')
  })
})

test('timeout_ms 收敛：只有 wait_for 接受；drive/goto 传入 = config_error 且不发请求', async () => {
  await withHarness({}, async (h) => {
    for (const args of [
      { op: 'drive' as const, goal: 'x', timeout_ms: 1000 },
      { op: 'goto' as const, url: 'http://fixture.local/next', timeout_ms: 1000 },
    ]) {
      const r = await h.call(args)
      assert.equal(r.ok, false, `${String(args.op)} must reject a removed timeout_ms`)
      assert.equal(r.code, 'config_error')
    }
    const w = await h.call({ op: 'wait_for', signal: { css_exists: '#done' }, timeout_ms: 1200 })
    assert.equal(w.ok, true, 'wait_for keeps its poll window')
  })
})

test('drive 回执带 record 落点（中途就能核对记录，而不是等 close）', async () => {
  await withHarness({
    routes: [{
      type: 'drive',
      respond: {
        ok: true, status: 'handoff', stop_code: 'low_confidence',
        handoff: { stop_code: 'low_confidence', step_id: 1, why_stuck: { summary: 's' } },
      },
    }],
  }, async (h) => {
    const r = await h.call({ op: 'drive', goal: 'open the detail page' })
    assert.equal(r.ok, true)
    assert.equal(typeof r.record, 'string', 'drive must echo the record path')
    assert.ok(String(r.record).endsWith('actions.jsonl'), 'record points at the session actions file')
    assert.equal(r.stop_code, 'low_confidence')
  })
})

test('drive row_facts：声明原样进引擎行；非对象 = config_error（不发请求）', async () => {
  await withHarness({
    routes: [{
      type: 'drive', lineIncludes: '"row_facts"',
      respond: { ok: true, status: 'await_pick' },
    }],
  }, async (h) => {
    const ok = await h.call({
      op: 'drive', goal: 'open the detail page', driver: 'agent',
      row_facts: { fields: [{ key: 'when', pick: { kind: 'time' } }] },
    })
    assert.equal(ok.ok, true)
    assert.equal(ok.status, 'await_pick', 'the row_facts declaration reached the engine line verbatim')
    const bad = await h.call({ op: 'drive', goal: 'open the detail page', row_facts: 'x' as never })
    assert.equal(bad.code, 'config_error', 'a non-object row_facts is rejected before the engine')
  })
})
