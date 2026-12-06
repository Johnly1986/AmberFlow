/**
 * 桥生成物漂移守卫：比较 `src/*.generated.ts`（引擎侧生成器的源）
 * 与 `lib/types/*.generated.js`（桥运行时实际加载的编译产物）。
 *
 * 存在理由：工具描述、概述层、六步法、会话/运行契约都以字符串与常量数组的形式"编译进" lib，
 * 桥不 import 引擎源码。引擎侧改了生成物、桥忘了 `npm run build`，运行时就会继续分发旧话术
 * 与旧闭集，且没有任何报错——这类静默过期只能靠源码/产物逐字段比对抓出来。
 * 修法：`cd integrations/dsh-bridge && npm run build`。
 *
 * 退出码：0 一致；1 漂移（列出文件与字段）；2 产物缺失。
 */
import { existsSync, readdirSync } from 'node:fs'

const srcDir = new URL('../src/', import.meta.url)
const libDir = new URL('../lib/types/', import.meta.url)

const generated = readdirSync(srcDir)
  .filter((name) => name.endsWith('.generated.ts'))
  .sort()

if (!existsSync(libDir)) {
  // lib/ 是 gitignore 的构建产物：未构建的 checkout（fresh clone / CI 静态检查）没有可比对象。
  // 这里跳过而不是失败——「有产物但过期」才是要拦的缺陷。
  console.log('bridge:drift  skipped（lib/ 未构建；部署前先 cd integrations/dsh-bridge && npm run build）')
  process.exit(0)
}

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

if (drifts.length === 0) {
  console.log(`bridge:drift  ok（${generated.length} 个生成物 / ${compared} 个常量与 src 一致）`)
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
