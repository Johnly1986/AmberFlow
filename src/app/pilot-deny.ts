/**
 * 危险动作被策略拒绝时的**唯一记账体**（从驾驶运行时拆出，守 800 行硬上限）。
 *
 * 只做投影：进一步动作、不改判定。拒绝是一条**已发生事实**——它计一步、进步骤序列、进轨迹、
 * 进账本、累 inert，并在达阈值时交出 `stuck_inert`。安全语义（危险闸门 default-deny）
 * 仍由调用方持有；本函数拿到的已经是一个"被拒"的结论。
 */
import type { Elem } from "../engine/elem-model.ts";
import { PILOT_INERT_LIMIT } from "./pilot-contract.ts";
import type { PilotLedger } from "./pilot-ledger.ts";
import type { PickEvidence, DrivingStep, PickAuthority } from "./pilot-tree.ts";
import type { RouteClass } from "./pilot-route.ts";

interface PolicyDenyInput {
  goal: string;
  op: "click" | "check" | "fill" | "select";
  target: string;
  ref: string;
  el: Elem;
  by: "rule" | "model";
  authority: PickAuthority;
  routeClass: RouteClass;
  evidence: PickEvidence | null;
  observeHints: readonly string[];
  urlBefore: string;
  stepCount: number;
  inertRun: number;
  history: DrivingStep[];
  forbidden: Set<string>;
  ledger: PilotLedger;
  record: (line: import("./pilot-contract.ts").PilotRecordLine) => void;
  respond: (event: Record<string, unknown>) => void;
}

interface PolicyDenyResult {
  /** 拒绝记为一步（`stepCount` 由调用方回写）。 */
  stepCount: number;
  /** inert 计数（由调用方回写）；达阈值时 `stop` 非空。 */
  inertRun: number;
  stop?: "stuck_inert";
}

export function denyByPolicy(a: PolicyDenyInput): PolicyDenyResult {
  a.history.push({
    op: a.op, target: a.target, ref: null, how: null, ok: false, changed: false, step: a.stepCount + 1,
    picked_by: a.by, pick_authority: a.authority, route_kind: a.routeClass,
    ...(a.evidence === null ? {} : { conf: a.evidence.conf }),
    ...(a.observeHints.length === 0 ? {} : { observe_hints: [...a.observeHints] }),
  });
  const stepCount = a.stepCount + 1;
  const deniedAction = {
    op: a.op, target: a.target, ref: null, how: null, ok: false, changed: false, elapsed_ms: 0,
    code: "risk_declined",
    ...(a.observeHints.length === 0 ? {} : { observe_hints: [...a.observeHints] }),
  };
  a.record({
    i: stepCount - 1, ts: new Date().toISOString(), type: "drive", goal: a.goal,
    picked_by: a.by, pick_authority: a.authority, route_kind: a.routeClass,
    ...(a.evidence === null ? {} : { pick: a.evidence }),
    action: deniedAction, url_before: a.urlBefore, url_after: a.urlBefore,
  });
  a.respond({
    type: "drive", ok: false, step: stepCount, picked_by: a.by,
    pick_authority: a.authority, route_kind: a.routeClass,
    op: a.op, target: a.target, ref: null, changed: false, url: a.urlBefore, elapsed_ms: 0,
    ...(a.evidence === null ? {}
      : {
        conf: a.evidence.conf, shape: a.evidence.shape, pool_size: a.evidence.pool_size, via: a.evidence.via,
      }),
  });
  a.forbidden.add(a.ref);
  a.ledger.bump(a.el, a.target, "risk_declined");
  const inertRun = a.inertRun + 1;
  return inertRun >= PILOT_INERT_LIMIT ? { stepCount, inertRun, stop: "stuck_inert" } : { stepCount, inertRun };
}
