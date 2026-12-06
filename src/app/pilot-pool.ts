/**
 * 一轮驾驶的**候选池**（settle 门 + 与 run 同一条抽取链）与随池换代的 fram 排除/禁选视图。
 *
 * 抽出来是为了让"抽池"在运行时文件里只剩一行：池、排除帧、禁选 ref 三者必须同源产出，
 * 分开写就会出现"证据里排除了、动作面却还在选"的错位。
 */
import type { AnyPage } from "../engine/executor.ts";
import type { BrowserMiddleware } from "../engine/executor.ts";
import type { ElemPool } from "../engine/elem-model.ts";
import { frameExclusionsOf } from "./pilot-evidence.ts";
import type { FrameExclusion } from "./pilot-contract.ts";
import type { PilotLedger } from "./pilot-ledger.ts";

interface PoolForDrive {
  elems: ElemPool;
  excludedFrames: FrameExclusion[];
  /** 本轮在新池上重新导出的禁选 ref（按 esig 换代，不粘旧 ref）。 */
  forbiddenRefs: ReadonlySet<string>;
}

export async function poolForDriveOf(a: {
  mw: BrowserMiddleware;
  page: AnyPage;
  hosts: string[] | null;
  ledger: PilotLedger;
}): Promise<PoolForDrive> {
  let { elems } = await a.mw._extractPoolSettled(a.page, "bucketed");
  // 观测体检：池空先重抽一次——一瞬间的空帧不该被当成"没什么可问"（后者会误导处置方向）。
  if (Object.keys(elems).length === 0) ({ elems } = await a.mw._extractPoolSettled(a.page, "bucketed"));
  return {
    elems,
    excludedFrames: frameExclusionsOf(a.page, a.hosts),
    forbiddenRefs: a.ledger.forbiddenRefs(elems),
  };
}
