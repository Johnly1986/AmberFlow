/**
 * 驾驶步的 before/after 状态快照（导出时归纳 `done` 的原料）。
 *
 * 只在会话 `--record` 开时由 driver 注入开启（`PilotOptions.captureStates`）；每次动作尝试
 * 落 `states/<step>-before.json` / `<step>-after.json`。捕获失败**不打断驾驶**——导出侧
 * 按「缺状态 = 该步无法归纳」处理，绝不猜信号。
 *
 * 单独成文件：驾驶状态机只调 `before`/`after` 两个钩子，快照的抓取/落盘/失败降级与
 * 驾驶语义无关；也避免 `pilot-runtime` 越过文件行数硬上限。
 */
import fs from "node:fs";
import path from "node:path";
import { ensureDir } from "../support/amberflow-home.ts";
import { ELEMENT_EVAL_TIMEOUT_MS } from "../support/tuning.ts";
import { captureStateView, type StateView } from "../flow/signal-induction.ts";
import type { AnyPage } from "../engine/executor.ts";

/** 观察窗口（与 `captureStateView` 缺省同量级；显式钉住，避免缺省漂移改变导出原料）。 */
const MAX_WITNESS = 120;
/** 连续失败上限：页面 evaluate 恒不返回时停采，避免每步白付两次超时。 */
const MAX_FAILURES = 3;

export class PilotStateCapture {
  private readonly dir: string;
  private readonly log: (line: string) => void;
  /** 多段会话的段标签（文件名前缀 `states/<tag>-*`）；缺省 = 旧名。 */
  private readonly tag: string | undefined;
  private failures = 0;

  constructor(dir: string, log: (line: string) => void, artifactTag?: string) {
    this.dir = dir;
    this.log = log;
    this.tag = artifactTag === undefined || artifactTag === "" ? undefined : artifactTag;
    // 目录创建失败与捕获失败同档：旁路降级，不把「开记录」变成会话启动失败。
    try { ensureDir(dir); } catch (e) {
      this.log(`state capture dir unavailable (${dir}): ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  async before(step: number, page: AnyPage): Promise<void> {
    await this.write(step, "before", page);
  }

  async after(step: number, page: AnyPage): Promise<void> {
    await this.write(step, "after", page);
  }

  private pathFor(step: number, phase: "before" | "after"): string {
    const name = this.tag === undefined ? `${step}-${phase}.json` : `${this.tag}-${step}-${phase}.json`;
    return path.join(this.dir, name);
  }

  /**
   * 有界捕获：`page.evaluate` 没有自己的超时（元素只读求值曾被 30s 默认超时咬过），
   * 快照是旁路原料，绝不允许把驾驶热路径挂在一个不返回的 evaluate 上。
   */
  private async capture(page: AnyPage): Promise<StateView | null> {
    return await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), ELEMENT_EVAL_TIMEOUT_MS);
      captureStateView(page as never, { maxWitness: MAX_WITNESS }).then(
        (state) => { clearTimeout(timer); resolve(state); },
        () => { clearTimeout(timer); resolve(null); },
      );
    });
  }

  private async write(step: number, phase: "before" | "after", page: AnyPage): Promise<void> {
    if (this.failures >= MAX_FAILURES) return;
    try {
      const state = await this.capture(page);
      if (state === null) {
        this.failures += 1;
        this.log(`state capture failed (${phase} step ${step}): evaluate timed out or threw after ${ELEMENT_EVAL_TIMEOUT_MS}ms`);
        if (this.failures === MAX_FAILURES) this.log("state capture disabled for this drive after repeated failures");
        return;
      }
      this.failures = 0;
      fs.writeFileSync(this.pathFor(step, phase), JSON.stringify(state), "utf8");
    } catch (e) {
      // 快照是导出原料，不是驾驶证据：失败只降级为日志，停因/动作语义不变。
      this.log(`state capture failed (${phase} step ${step}): ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
