/**
 * 桥生成物漂移守卫：比较 `src/*.generated.ts`（引擎侧生成器的源）
 * 与 `lib/types/*.generated.js`（桥运行时实际加载的编译产物）。
 *
 * 存在理由：工具描述、概述层、六步法、会话/运行契约都以字符串与常量数组的形式"编译进" lib，
 * 桥不 import 引擎源码。引擎侧改了生成物、桥忘了 `npm run build`，运行时就会继续分发旧话术
 * 与旧闭集，且没有任何报错——这类静默过期只能靠源码/产物逐字段比对抓出来。
 * 修法：`cd integrations/dsh-bridge && npm run build`。
 *
 * 源侧行为探针与共享向量不依赖 lib：即使 lib 未构建也先跑，不会整条跳过；lib 存在时再做
 * 源↔产物比对与函数导出（`readBridgeCall`）的行为对照。
 *
 * 退出码：0 一致；1 漂移（列出文件与字段）；2 产物缺失。
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { readInterpreterInlined } from '../../../tools/session-protocol-inline.ts'

const srcDir = new URL('../src/', import.meta.url)
const libDir = new URL('../lib/types/', import.meta.url)

const generated = readdirSync(srcDir)
  .filter((name) => name.endsWith('.generated.ts'))
  .sort()

if (generated.length === 0) {
  console.error('bridge:drift  src/ 下没有 *.generated.ts，生成器可能已迁移，请更新本守卫')
  process.exit(2)
}

const isPlainObject = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const comparable = (value) =>
  typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
  || Array.isArray(value) || isPlainObject(value)

const normalize = (value) => {
  if (Array.isArray(value)) return value.map(normalize)
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, normalize(value[key])]))
  }
  return value
}
const same = (a, b) => JSON.stringify(normalize(a)) === JSON.stringify(normalize(b))
const preview = (value) => {
  if (value === undefined) return '<缺失>'
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  return text.length > 100 ? `${text.slice(0, 100)}…` : text
}

const protocolSrcUrl = new URL('../src/session-protocol.generated.ts', import.meta.url)
const sourceProtocol = await import(protocolSrcUrl.href)
const repoProtocol = await import(new URL('../../../src/support/session-protocol.ts', import.meta.url).href)
const repoVectors = await import(new URL('../../../src/support/session-protocol-vectors.ts', import.meta.url).href)
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))
const interpreterInline = readInterpreterInlined(repoRoot)
const interpreterSource = interpreterInline.source
const projectionSrcUrl = new URL('../src/session-projection.generated.ts', import.meta.url)
const sourceProjection = await import(projectionSrcUrl.href)
const repoProjection = await import(new URL('../../../src/support/session-projection.ts', import.meta.url).href)
const repoProjectionAfter = await import(new URL('../../../src/support/session-projection-after.ts', import.meta.url).href)
const projectionHandoffSource = readFileSync(new URL('../../../src/support/session-projection.ts', import.meta.url), 'utf8')
const projectionAfterSource = readFileSync(new URL('../../../src/support/session-projection-after.ts', import.meta.url), 'utf8')
const projectionSpec = {
  handoff: repoProjection.SESSION_HANDOFF_PROJECTION_SPEC,
  after: repoProjectionAfter.SESSION_AFTER_PROJECTION_SPEC,
}
const projectionHandoffProbe = {
  stop_code: 'low_confidence', step_id: 2, goal_digest: 'g'.repeat(400), url: 'u'.repeat(400),
  why_stuck: { summary: 's'.repeat(500), evidence: { off_envelope: 'x'.repeat(1200) } },
  what_would_unblock: ['a', 'b', 'c', 'd'], evidence_refs: { dom: 'd' },
  top_k: [{ ref: 'r', label: 'l'.repeat(100), score: 0.123456 }],
  frames_excluded: [{ origin: 'o'.repeat(200), index: 0 }],
  weak_picks: [{ step: 1, target: 't'.repeat(200), conf: 0.1, picked_by: 'model' }],
  resume_actions: [{ args: { hint: 'h'.repeat(400), skip: true } }],
  unblock_actions: [{ cmd: 'c', args: { value: 'v'.repeat(300) } }],
  ledger: [{ desc: 'd', tries: 2, last_outcome: 'x' }], forbidden: ['e'],
  pool_window: { cap: 8, pool_size: 2, at_cap: false },
  precondition_named: { name: 'n'.repeat(40), evidence: 'e'.repeat(250) },
  wall: { host: 'h'.repeat(200), path: 'p'.repeat(300) }, from_url: 'f'.repeat(500),
  stop_reason: 'r'.repeat(50), route_kind: 'k'.repeat(50), low_confidence_kind: 'l'.repeat(50),
  nav_error: 'n'.repeat(400), off_envelope: 'o'.repeat(400),
  model_abstain: { pool_size: 1, asks: 1 }, observation: { pool_size: 1, forbidden: 0, empty_labels: 0 },
  expect_url: 'e'.repeat(400), needs_value: { target: 't', key: 'k', ref: 'r' },
  resume_hint: { hint: 'h'.repeat(400), missed: true },
  policy_refused: { key: 'k'.repeat(50), requested: 'r'.repeat(300), effective: 'denied' },
  final_signal: 'f'.repeat(500), signal_source: 's'.repeat(50), abstain_reason: 'a'.repeat(50),
}
const projectionAfterProbe = {
  url: 'u', counts: { elements: 1 }, truncated: false, title: 't'.repeat(400),
  settled: { settled: true, waited_ms: 2, mutations: 1 }, region_text: 'r'.repeat(600),
  admitted: [{ label: 'l'.repeat(60), hint: 'h'.repeat(300) }],
  read: { ok: true, what: 'text', selector: '#s', value: 'v'.repeat(2500), matched_count: 1 },
  extract: { ok: true, rows: [{ a: 'b'.repeat(2500) }], count: 1, capped: false, max_items: 20, blank_rows: 0 },
}
const runProjectionProbes = (mod) => {
  const problems = []
  for (const face of ['engine', 'bridge']) {
    const got = mod.projectHandoff(projectionHandoffProbe, face)
    const expect = repoProjection.projectHandoff(projectionHandoffProbe, face)
    if (!same(got, expect)) problems.push({ id: `projectHandoff:${face}`, got, expect })
  }
  for (const [face, post] of [['bridge', true], ['engine', true], ['engine', false]]) {
    const got = mod.projectAfter(projectionAfterProbe, face, { post })
    const expect = repoProjectionAfter.projectAfter(projectionAfterProbe, face, { post })
    if (!same(got, expect)) problems.push({ id: `projectAfter:${face}:${String(post)}`, got, expect })
  }
  return problems
}
const sourceVectors = Array.isArray(sourceProtocol.BRIDGE_SESSION_PROTOCOL_VECTORS)
  ? sourceProtocol.BRIDGE_SESSION_PROTOCOL_VECTORS
  : []

const sourceProbeProblems = []
let sourceProbeCount = 0
if (interpreterInline.problems.length > 0) {
  sourceProbeProblems.push({
    id: 'interpreter-sources', got: interpreterInline.problems.join('; '), expect: '零依赖解释器两源语法/白名单 import/内联产物无 import 自检通过',
  })
}
const expectedDigest = createHash('sha256')
  .update(interpreterSource)
  .update('\n')
  .update(JSON.stringify(repoProtocol.SESSION_PROTOCOL))
  .update('\n')
  .update(JSON.stringify(repoVectors.SESSION_PROTOCOL_VECTORS))
  .digest('hex')
if (sourceProtocol.BRIDGE_SESSION_PROTOCOL_DIGEST !== expectedDigest) {
  sourceProbeProblems.push({
    id: 'digest',
    got: sourceProtocol.BRIDGE_SESSION_PROTOCOL_DIGEST,
    expect: expectedDigest,
  })
}
if (!same(sourceProtocol.BRIDGE_SESSION_PROTOCOL_SPEC, repoProtocol.SESSION_PROTOCOL)) {
  sourceProbeProblems.push({ id: 'spec', got: 'generated spec', expect: 'source SESSION_PROTOCOL' })
}
if (!same(sourceProtocol.BRIDGE_SESSION_PROTOCOL_VECTORS, repoVectors.SESSION_PROTOCOL_VECTORS)) {
  sourceProbeProblems.push({ id: 'vectors', got: 'generated vectors', expect: 'source SESSION_PROTOCOL_VECTORS' })
}
for (const vector of sourceVectors) {
  if (!isPlainObject(vector) || vector.face !== 'bridge') continue
  sourceProbeCount += 1
  const got = sourceProtocol.readBridgeCall(vector.input, vector.context)
  if (!same(got, vector.expect)) {
    sourceProbeProblems.push({ id: vector.id, got, expect: vector.expect })
  }
}
if (sourceProbeCount === 0) {
  sourceProbeProblems.push({ id: '<none>', got: 'no bridge vectors', expect: '>=1' })
}
const expectedProjectionDigest = createHash('sha256')
  .update(projectionHandoffSource)
  .update('\n')
  .update(projectionAfterSource)
  .update('\n')
  .update(JSON.stringify(projectionSpec))
  .digest('hex')
if (sourceProjection.BRIDGE_SESSION_PROJECTION_DIGEST !== expectedProjectionDigest) {
  sourceProbeProblems.push({
    id: 'projection:digest',
    got: sourceProjection.BRIDGE_SESSION_PROJECTION_DIGEST,
    expect: expectedProjectionDigest,
  })
}
if (!same(sourceProjection.BRIDGE_SESSION_PROJECTION_SPEC, projectionSpec)) {
  sourceProbeProblems.push({ id: 'projection:spec', got: 'generated spec', expect: 'source specs' })
}
const sourceProjectionProbes = runProjectionProbes(sourceProjection)
sourceProbeProblems.push(...sourceProjectionProbes.map((p) => ({ ...p, id: `projection:${p.id}` })))
sourceProbeCount += 5
if (sourceProbeProblems.length > 0) {
  console.error(`bridge:drift  源侧协议/投影探针失败（${sourceProbeProblems.length}）：`)
  for (const problem of sourceProbeProblems) {
    console.error(`  - ${problem.id}`)
    console.error(`      got:    ${preview(problem.got)}`)
    console.error(`      expect: ${preview(problem.expect)}`)
  }
  process.exit(1)
}

if (!existsSync(libDir)) {
  console.log(`bridge:drift  源侧协议/投影探针 ok（${sourceProbeCount} 条）；lib/ 未构建——跳过编译产物比对（部署前先 cd integrations/dsh-bridge && npm run build）`)
  process.exit(0)
}

const missing = []
const drifts = []
let compared = 0

for (const file of generated) {
  const base = file.replace(/\.ts$/, '')
  const libUrl = new URL(`${base}.js`, libDir)
  if (!existsSync(libUrl)) {
    missing.push(base)
    continue
  }
  const srcModule = await import(new URL(file, srcDir).href)
  const libModule = await import(libUrl.href)
  const keys = new Set(
    [...Object.keys(srcModule), ...Object.keys(libModule)]
      .filter((key) => comparable(srcModule[key]) || comparable(libModule[key])),
  )
  for (const key of [...keys].sort()) {
    compared += 1
    if (!same(srcModule[key], libModule[key])) {
      drifts.push({ file: base, key, src: srcModule[key], lib: libModule[key] })
    }
  }
}

if (missing.length > 0) {
  console.error(`bridge:drift  产物缺失（${missing.length}）：${missing.join(', ')}`)
  console.error('先跑：cd integrations/dsh-bridge && npm run build')
  process.exit(2)
}

if (existsSync(new URL('session-projection.generated.js', libDir))) {
  const libProjection = await import(new URL('session-projection.generated.js', libDir).href)
  for (const problem of runProjectionProbes(libProjection)) {
    drifts.push({ file: 'session-projection.generated', key: `probe:${problem.id}`, src: problem.expect, lib: problem.got })
  }
}

if (existsSync(new URL('session-protocol.generated.js', libDir))) {
  const libProtocol = await import(new URL('session-protocol.generated.js', libDir).href)
  for (const vector of sourceVectors) {
    if (!isPlainObject(vector) || vector.face !== 'bridge') continue
    const srcValue = sourceProtocol.readBridgeCall(vector.input, vector.context)
    const libValue = libProtocol.readBridgeCall(vector.input, vector.context)
    if (!same(srcValue, libValue)) {
      drifts.push({ file: 'session-protocol.generated', key: `readBridgeCall:${vector.id}`, src: srcValue, lib: libValue })
    }
  }
}

if (drifts.length === 0) {
  console.log(`bridge:drift  ok（${generated.length} 个生成物 / ${compared} 个常量与 src 一致；源侧协议/投影探针 ${sourceProbeCount} 条）`)
  process.exit(0)
}

console.error(`bridge:drift  运行时产物已过期（${drifts.length} 个字段）：`)
for (const { file, key, src, lib } of drifts) {
  console.error(`  - ${file} :: ${key}`)
  console.error(`      src: ${preview(src)}`)
  console.error(`      lib: ${preview(lib)}`)
}
console.error('\n修法：cd integrations/dsh-bridge && npm run build（重启宿主后生效）')
process.exit(1)
