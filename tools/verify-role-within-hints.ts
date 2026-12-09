/**
 * `role-within-hints` —— 候选生成第 7 档（角色词 + 祖先锚）的**仓内可复现离线断言**。
 *
 * 为什么需要它：这一档只在「label 不可用」时产候选（空 / 1 字符 / >80），真实页面上最典型
 * 的靶子是图标按钮（`<button>×</button>` 这类单字符 label）——它的正确性靠合成池就能钉死，
 * 而任何回归（把 label 档一起改坏、把闭集扩到任意 tag、非数组 `anchor_ids` 抛穿）都会在
 * 一次自证里现形。纯内存、零浏览器、零网络，毫秒级。
 *
 * 断言面：
 *   ① 正靶：单字符 label + 双段锚 且锚外同 label ⇒ 恰好 `<角色词> within:#最近祖先`；
 *   ② 无 `anchor_ids` ⇒ 不产、不抛；
 *   ③ 非法段（含 `>`）⇒ 不产 `within:#a>b`；
 *   ④ 锚链 >4 段 ⇒ 只生长到 4 段（更长链在 parseHint 声明上限外，永不生成）；
 *   ⑤ label 可用 ⇒ 第 7 档不产（label 档已覆盖）；
 *   ⑥ div/span 等非闭集标签 ⇒ 不产（hint 闭集没有「任意 tag + 限定后缀」）；
 *   ⑦ fail-closed：`input within:#m` 被 tag 形状的 submit 偏好拿走时 push 拒收 ⇒ 候选为空；
 *   ⑧ 回归钉：既有生成档位的候选**逐字节不变**（≥6 组固定期望串：label+anchor / label+frame /
 *      label+within 链 / row_texts(in-row) / row_index / 身份档 data-test·id·name·href）；
 *   ⑨ 角色词映射闭集（a → link）；
 *   ⑩ 非数组 `anchor_ids`（inspect/observe 主路径的脏形状）⇒ 不抛、不产；
 *   ⑪ E7 同型补偿：首个非法段**之后**的外层合法单层锚仍要试（`["a>b","good"]` ⇒
 *      `button within:#good`），与 label 档同一条纪律。
 */
import { suggestHints } from "../src/engine/hint-suggest.ts";
import type { Elem, ElemPool } from "../src/engine/extraction.ts";

let failures = 0;
let checks = 0;
function check(name: string, ok: boolean, detail?: string): void {
  checks += 1;
  if (ok) return;
  failures += 1;
  console.error(`  ✗ ${name}${detail === undefined ? "" : ` —— ${detail}`}`);
}

function elem(ref: string, scan: number, fields: Partial<Elem> & { tag: string }): Elem {
  return { ref, scan, ...fields } as Elem;
}

function poolOf(rows: Elem[]): ElemPool {
  return Object.fromEntries(rows.map((r) => [String(r.ref), r]));
}

function same(actual: string[], expected: string[]): boolean {
  return actual.length === expected.length && actual.every((h, i) => h === expected[i]);
}

/* ① 正靶：单字符 label + 双段锚，锚外同 label 按钮逼出 within 唯一性 ---------------- */
{
  const target = elem("e0", 100, { tag: "button", label: "×", full_label: "×", anchor_ids: ["modal", "app"] });
  const outside = elem("e1", 200, { tag: "button", label: "×", full_label: "×", anchor_ids: ["other"] });
  const pool = poolOf([target, outside]);
  const hints = suggestHints(target, pool);
  check("单字符 label + 双段锚 ⇒ 恰好产 `button within:#modal`",
    same(hints, ["button within:#modal"]), JSON.stringify(hints));
  // 同 label 的锚外按钮按**自己的**最近祖先自证（`#other`），证明本档逐元素取锚、
  // 不是把「池里第一条 within 候选」复制给所有人。
  check("锚外同 label 按钮按自己的锚自证（button within:#other）",
    same(suggestHints(outside, pool), ["button within:#other"]), JSON.stringify(suggestHints(outside, pool)));
}

/* ② 无 anchor_ids ⇒ 不产、不抛 ------------------------------------------------------ */
{
  const target = elem("e0", 100, { tag: "button", label: "×", full_label: "×" });
  const pool = poolOf([target, elem("e1", 200, { tag: "button", label: "×", full_label: "×" })]);
  let hints: string[] = [];
  let threw = false;
  try { hints = suggestHints(target, pool); } catch { threw = true; }
  check("无 anchor_ids ⇒ [] 且不抛", !threw && same(hints, []), threw ? "threw" : JSON.stringify(hints));
}

/* ③ 非法段（含 `>`）⇒ 不产 `within:#a>b` ------------------------------------------ */
{
  const target = elem("e0", 100, { tag: "button", label: "×", full_label: "×", anchor_ids: ["a>b"] });
  const pool = poolOf([target, elem("e1", 200, { tag: "button", label: "×", full_label: "×", anchor_ids: ["other"] })]);
  const hints = suggestHints(target, pool);
  check("非法段（a>b）⇒ 不产 within:#a>b（首个非法段停）",
    !hints.some((h) => h.includes("a>b")) && same(hints, []), JSON.stringify(hints));
}

/* ④ 锚链 >4 段 ⇒ 只生长到 4 段 ----------------------------------------------------- */
{
  // e0 五段锚、e1 三段锚且同 label：k=1..3 的两条链都被 e1 撞掉，k=4 才自证唯一——
  // 若循环越过 4 段会给出 `#a5>#a4>#a3>#a2>#a1`（parseHint 声明上限外的死 hint）。
  const target = elem("e0", 100, {
    tag: "button", label: "×", full_label: "×", anchor_ids: ["a1", "a2", "a3", "a4", "a5"],
  });
  const shorter = elem("e1", 200, {
    tag: "button", label: "×", full_label: "×", anchor_ids: ["a1", "a2", "a3"],
  });
  const hints = suggestHints(target, poolOf([target, shorter]));
  check("锚链 5 段 ⇒ 只到 4 段（不生成 5 段死 hint）",
    same(hints, ["button within:#a4>#a3>#a2>#a1"]), JSON.stringify(hints));
}

/* ⑤ label 可用 ⇒ 第 7 档不产（label 档已覆盖） -------------------------------------- */
{
  const target = elem("e0", 100, {
    tag: "button", label: "提交", full_label: "提交", anchor_ids: ["modal", "app"],
  });
  const hints = suggestHints(target, poolOf([
    target, elem("e1", 200, { tag: "button", label: "提交", full_label: "提交" }),
  ]));
  check("labelUsable 为真 ⇒ 不产第 7 档（无 `button within:` 候选）",
    !hints.some((h) => h.startsWith("button within:")), JSON.stringify(hints));
}

/* ⑥ div/span 等非闭集标签 ⇒ 不产 ------------------------------------------------ */
{
  const target = elem("e0", 100, { tag: "div", label: "", full_label: "", anchor_ids: ["modal"] });
  const hints = suggestHints(target, poolOf([
    target, elem("e1", 200, { tag: "button", label: "×", full_label: "×", anchor_ids: ["other"] }),
  ]));
  check("div（非闭集角色词）⇒ 不产（任意 tag + 限定后缀仍不覆盖）", same(hints, []), JSON.stringify(hints));
}

/* ⑦ fail-closed：submit 偏好吃掉 tag 形状后 push 拒收 --------------------------------- */
{
  // `input within:#m` 的 tag 形状会把命中集收窄到 type=submit 控件；目标不是它 ⇒ 自证失败 ⇒
  // 候选为空（宁可不产，也不给一条会点到别的元素的 hint）。
  const target = elem("e0", 100, { tag: "input", label: "", full_label: "", anchor_ids: ["m"] });
  const submit = elem("e1", 200, {
    tag: "input", label: "", full_label: "", anchor_ids: ["m"], input_type: "submit",
  });
  const hints = suggestHints(target, poolOf([target, submit]));
  check("`input within:#m` 被 submit 偏好拿走 ⇒ 候选为空（fail-closed）", same(hints, []), JSON.stringify(hints));
}

/* ⑧ 回归钉：既有生成档位的候选逐字节不变（固定期望串；旧实现不可回溯，一次钉厚） ------ */
{
  // 每组的 pool 都让目标之外的同类元素**不满足该形状**，从而逼出目标档位；期望串是当前
  // 生成纪律的逐字节快照——改了任何一档的顺序/形状/上限，这里先红。
  interface Pin {
    name: string;
    target: Elem;
    others: Elem[];
    expected: string[];
  }
  const pins: Pin[] = [
    {
      name: "label + within 单层",
      target: elem("e0", 100, { tag: "button", label: "提交", full_label: "提交", anchor_ids: ["modal"] }),
      others: [elem("e1", 200, { tag: "button", label: "提交", full_label: "提交" })],
      expected: ["提交 within:#modal"],
    },
    {
      name: "label + frame 单段",
      target: elem("e0", 100, {
        tag: "button", label: "关闭", full_label: "关闭",
        frame_origin: "https://f.example", frame_path: ["https://root.example"],
      }),
      others: [elem("e1", 200, { tag: "button", label: "关闭", full_label: "关闭" })],
      expected: ["关闭 frame:https://f.example"],
    },
    {
      name: "label + within 链（单层不自证唯一）",
      target: elem("e0", 100, { tag: "button", label: "删除", full_label: "删除", anchor_ids: ["a1", "a2", "a3"] }),
      others: [elem("e1", 200, { tag: "button", label: "删除", full_label: "删除", anchor_ids: ["a1"] })],
      expected: ["删除 within:#a2>#a1"],
    },
    {
      name: "row_texts → in-row",
      target: elem("e0", 100, {
        tag: "button", label: "查看", full_label: "查看", row_texts: ["t-1042 ¥120"], row_index: 1,
      }),
      others: [elem("e1", 200, {
        tag: "button", label: "查看", full_label: "查看", row_texts: ["t-2048 ¥90"], row_index: 2,
      })],
      expected: ["查看 in-row:t-1042"],
    },
    {
      name: "row_index（同文案重复组）",
      target: elem("e0", 100, { tag: "button", label: "条目", full_label: "条目", row_index: 2 }),
      others: [elem("e1", 200, { tag: "button", label: "条目", full_label: "条目", row_index: 3 })],
      expected: ["条目 row-index:2"],
    },
    {
      name: "身份档 data-test + id",
      target: elem("e0", 100, { tag: "a", label: "详情", full_label: "详情", id: "go", data_test: "detail" }),
      others: [elem("e1", 200, { tag: "a", label: "详情", full_label: "详情" })],
      expected: ["[data-test=detail]", "a[data-test=detail]", "#go"],
    },
    {
      name: "身份档 name + href",
      target: elem("e0", 100, {
        tag: "a", label: "详情", full_label: "详情", name: "detail-link", href_full: "/item/42",
      }),
      others: [elem("e1", 200, { tag: "a", label: "详情", full_label: "详情" })],
      expected: ["[name=detail-link]", "a[name=detail-link]", "a[href=/item/42]"],
    },
  ];
  for (const pin of pins) {
    const actual = suggestHints(pin.target, poolOf([pin.target, ...pin.others]));
    check(`回归钉：${pin.name} 候选逐字节不变`, same(actual, pin.expected),
      `expected=${JSON.stringify(pin.expected)} actual=${JSON.stringify(actual)}`);
  }
}

/* ⑪ E7 同型补偿：首个非法段之后的外层合法单层锚仍要试 ------------------------------ */
{
  // 与 label 档 E7 同一条纪律：生长链在非法段停下正确，但该段之后的外层合法祖先仍是
  // 可用单层锚；不补这段会让 `["a>b","good"]` 这类输入凭空丢掉 #good。
  const target = elem("e0", 100, { tag: "button", label: "×", full_label: "×", anchor_ids: ["a>b", "good"] });
  const hints = suggestHints(target, poolOf([
    target, elem("e1", 200, { tag: "button", label: "×", full_label: "×", anchor_ids: ["other"] }),
  ]));
  check("E7 外层补偿：非法段之后的合法单层锚仍产 `button within:#good`",
    same(hints, ["button within:#good"]), JSON.stringify(hints));
  // 非法段之后全是非法段 ⇒ 仍然什么都不产（补偿不得把非法段当锚）。
  const noGood = elem("e0", 100, { tag: "button", label: "×", full_label: "×", anchor_ids: ["a>b", "c>d"] });
  const none = suggestHints(noGood, poolOf([
    noGood, elem("e1", 200, { tag: "button", label: "×", full_label: "×", anchor_ids: ["other"] }),
  ]));
  check("E7 外层补偿：其后没有合法段 ⇒ 仍不产", same(none, []), JSON.stringify(none));
}

/* ⑨ 角色词映射闭集（a → link） ---------------------------------------------------- */
{
  const target = elem("e0", 100, { tag: "a", label: "×", full_label: "×", anchor_ids: ["nav"] });
  const pool = poolOf([target, elem("e1", 200, { tag: "a", label: "×", full_label: "×", anchor_ids: ["other"] })]);
  const hints = suggestHints(target, pool);
  check("a ⇒ 角色词 link（闭集映射）", same(hints, ["link within:#nav"]), JSON.stringify(hints));
}

/* ⑩ 非数组 anchor_ids ⇒ 不抛、不产 ------------------------------------------------ */
{
  const target = elem("e0", 100, {
    tag: "button", label: "×", full_label: "×", anchor_ids: "modal" as unknown as string[],
  });
  const pool = poolOf([target, elem("e1", 200, { tag: "button", label: "×", full_label: "×", anchor_ids: ["other"] })]);
  let hints: string[] = [];
  let threw = false;
  try { hints = suggestHints(target, pool); } catch { threw = true; }
  check("非数组 anchor_ids ⇒ 不抛、不产（Array.isArray 守）",
    !threw && same(hints, []), threw ? "threw" : JSON.stringify(hints));
}

if (failures > 0) {
  console.error(`role-within-hints: ${failures}/${checks} assertion(s) failed`);
  process.exit(1);
}
console.log(`role-within-hints: ${checks} assertions passed (synthetic pool; no browser)`);
