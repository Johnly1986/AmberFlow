/**
 * `amber pilot` 的**解锁建议**闭集（从 `pilot-contract` 拆出，守单文件行预算）。
 *
 * 与契约面同一份纪律：建议由**停因查表**确定性生成（不是模型建议、不进 hint 解析面），
 * 条数 ≤3、单条 ≤200 字符（桥面 `unblockItemMaxChars`）——Agent 读到即可照抄执行。
 */
import { PILOT_BUDGET_EXTEND_STEPS, PILOT_BUDGET_TOTAL_CEILING } from "./pilot-contract.ts";
import type { LowConfidenceKind, PilotStopCode, PilotStopReason } from "./pilot-contract.ts";
import type { ObserveWaitFact } from "./pilot-observe.ts";

/** 解锁建议的可选现场事实（确定性生成用；不是模型建议，也不进 hint 解析面）。 */
export interface PilotUnblockContext {
  /** 被 hosts 信封排除的子 frame origins（handoff 证据同源）。 */
  framesExcluded?: readonly string[];
  /** 派生停因（决定 `off_task_page` 的解锁方向：给授权 vs 回任务页）。 */
  stopReason?: PilotStopReason;
  /** 动作前否决（页面没离开）：此时**不能**说"回任务页/核对 --expect-url"。 */
  blockedBeforeAction?: boolean;
  /** 到站停（`low_confidence` + arrival-suspected）：解锁要给可照抄的完成信号形状。 */
  arrivalSuspected?: boolean;
  /** 本次 run 已预声明完成信号（到站停的方向变成"核对信号"，不是"去声明一个"）。 */
  finalSignalDeclared?: boolean;
  /** 未决值需求的值袋键（needs_value 停时由驾驶面记录；用于生成可照抄的 resume 形状）。 */
  needsValueKey?: string;
  /** 未决值需求的目标描述（可读提示用；不参与解析）。 */
  needsValueTarget?: string;
  /**
   * 模型**显式弃权**（`model_abstain` 事实或概率头 argmax 落在保留弃权槽）：`low_confidence`
   * 的建议按池构成分流——池里有可用候选（`model-unsure`）给可核对的双分支：目标在 top-k/池里
   * 才是题面不可达（`resume{goal}` 细化题面），不在当前页就换入口/页面/会话；
   * 池召回（空池/全禁选）仍保留入口召回方向，不把抽取问题误标成题面问题。
   */
  modelAbstained?: boolean;
  /**
   * 低置信三义分类（与交接顶层 `low_confidence_kind` 同一读数）：弃权分支用它把
   * 「池里有可用候选」（`model-unsure`，是否题面不可达还要看目标在不在池里）与
   * 「池召回」（`observation-empty` / `observation-all-forbidden`）分开；缺省 = 不猜档位
   * （沿用既有分支）。
   */
  lowConfidenceKind?: LowConfidenceKind;
  /**
   * 遮挡前置条件（`precondition_named.name === "modal-blocking"`）：目标没达成、是点不动，
   * 弃权分支不能被引向细化题面（摘要的遮挡方向优先级高于弃权）。
   */
  modalBlocked?: boolean;
  /**
   * 观察等待事实（抽池时目标在 DOM 但不可见）：`low_confidence` 的第一条建议指向
   * 动画/iframe/换入口，而不是调题面——题面改不出一个被 CSS 藏住的目标。
   */
  observeWait?: ObserveWaitFact | null;
}

/** 停因 → 基础解锁建议闭集（确定性生成；按停因查表，不是模型建议）。 */
function baseUnblockHints(stop: PilotStopCode, ctx?: PilotUnblockContext): string[] {
  switch (stop) {
    case "low_confidence":
      // 到站停是"已到达"，不是"模型选不准"：方向必须指向完成信号，否则声明了到达也永远 exit 3。
      if (ctx?.arrivalSuspected === true) {
        if (ctx.finalSignalDeclared === true) {
          return [
            "已到站但 final_signal 未成立：核对信号的选择器/URL（expect_arrival 只决定何时停，不判完成）",
            "finish 现场给信号形状同样只认 checkSignal 的裁决结果",
          ];
        }
        return [
          "已到站但未声明完成信号：声明 --final-signal（如 {\"url_contains\":\"/maps\"}）后 finish 验信号才会 pass；"
            + "否则 exit 3（停因=已到站，不是失败）",
          "起会话时预声明 final_signal（expect_arrival 只决定何时停，不判完成）",
        ];
      }
      // 抽池时目标在 DOM 但不可见、等待窗口已走完：先查页面呈现（动画/iframe/换入口）。
      // 入口顺序在弃权分支之前：等待过就没等到，方向不能再推回"调题面/换说法"。
      if (ctx?.observeWait != null) {
        const waited = String(ctx.observeWait.waited_ms);
        return [
          ctx.observeWait.found
            ? `已等 ${waited} ms、隐藏目标已可见但模型仍弃权：先核对是否已达成（声明 final_signal 后 finish），再查入口`
            : `已等 ${waited} ms、探测到隐藏目标仍未可见：查动画/iframe/换入口（目标可能在未声明的 iframe 内），不要调题面`,
          "若目标其实已达成：声明 final_signal 后 finish（完成只认信号）；否则 observe 核对池里缺的入口",
        ];
      }
      // 弃权（模型看过候选仍说"都不推进"）按事实分流：到站证据已在上面返回，这里区分
      // 池里有可用候选（是否题面不可达取决于目标在不在池里，交给看得到页面与 top-k 的调用方
      // 核对）与池召回（空池/全禁选）。已达成仍以声明信号后 finish 收口（完成只认信号）。
      if (ctx?.modelAbstained === true) {
        if (ctx.modalBlocked !== true && ctx.lowConfidenceKind === "model-unsure") {
          const finish = ctx.finalSignalDeclared === true
            ? "若目标其实已达成：核对已声明的 final_signal 后 finish（完成只认信号）"
            : "若目标其实已达成：声明 final_signal 后 finish（完成只认信号）";
          return [
            "先看 top-k/池里有没有目标本身：在 → 题面不可达，resume{goal} 细化题面（补背景/补目标/补前置条件；步史与账本保留）；不在 → 目标不在当前页：换入口/换页面/换会话（headless 受限视图可 open{headful:true} 重开）",
            `${finish}；否则先 observe 核对池里缺的入口再 resume 带 hint 点名`,
          ];
        }
        return [
          "若目标其实已达成：声明 final_signal 后 finish（完成只认信号）；"
            + "否则先 observe 核对池里是否缺了入口，再 resume 带 hint 点名",
          "模型已看过候选仍说都不推进：缺的是达成确认或入口召回，不是把目标换个说法",
        ];
      }
      return [
        "resume 带 hint 点名更精确的目标（hint 唯一命中即确定性执行，不花模型）",
        "redirect 换更具体的总目标后重驾驶",
      ];
    case "target_ambiguous":
      return [
        "resume 带 hint 收窄（闭集：#id | tag[attr=value] | bare-token 等既有 hint 语法）",
        "重新 observe 看候选证据后点名",
      ];
    case "needs_value": {
      // 已知目标键时给可照抄的形状：Agent 照抄即确定性绑定到产生 needs_value 的目标；
      // 键未知（无记录/异常路径）退回无键建议，绝不发明键。
      const key = ctx?.needsValueKey ?? "";
      const target = ctx?.needsValueTarget ?? "";
      const named = key === ""
        ? "resume 带 value 显式给值（值来自 Agent = 显式给定，引擎绝不猜）"
        : `resume 带 value：{"${key}":"<值>"}${target === "" ? "" : `（目标：${target}）`}（值来自 Agent，引擎绝不猜）`;
      return [named, "起会话时预声明 --slots k=v"];
    }
    case "stuck_inert":
      return [
        "resume 带 hint 换目标（连续无变化的元素已被禁）",
        "redirect 换入口或目标",
      ];
    case "no_model_runtime":
      return [
        "amber doctor 体检决策源；模型产物不齐时 npm run model:fetch",
        "resume 带 hint 走确定性解析（规则档不花模型）",
      ];
    case "budget_exceeded":
      return [
        `continue 追加 ${PILOT_BUDGET_EXTEND_STEPS} 步并接上同一驾驶段（步史/禁选/账本/证据都不丢）`,
        `要加多少步显式给 continue{extend_steps:N}（1..200，累计上限 ${PILOT_BUDGET_TOTAL_CEILING}）`,
        "不值得继续就 abort 停在已走轨迹：起新 session 会断开证据链，别默认这么做",
      ];
    case "off_task_page":
      // 动作前否决 = 页面**没**离开：说"回任务页/核对 --expect-url"是错误建议（无路可回）。
      if (ctx?.stopReason === "account_wall_before") {
        return [
          "这一步会被带进登录/SSO 页且未授权：需要登录就在 CLI 声明 --allow-login-wall"
            + "（桥面 drive.policy 不可自授），或 resume 点名该入口（只授权这一步）",
          "不需要登录就换一个任务域内的推进目标（redirect 改目标，别走登录入口）",
        ];
      }
      if (ctx?.stopReason === "account_wall_after") {
        return [
          "redirect 回任务页（上一步把驾驶带进了账号域；登录/SSO 不作为驾驶面）",
          "确认这一跳是任务需要的：需要就在 CLI 声明 --allow-login-wall（应用层可写同一键），或 resume 点名该入口",
        ];
      }
      return [
        "redirect 回任务页（当前 URL 已偏离发起方声明的 --expect-url）",
        "核对 --expect-url 与入口 URL：只写稳定的路径片段（如 /maps），不要写 query",
      ];
    case "host_not_allowed":
      return [
        "redirect 回信封内的页面（驾驶已走出 hosts：登录/第三方跳转不作为驾驶面）",
        "确认这一步导航是任务需要的：需要就把它加进 hosts，不需要就别点那个入口",
      ];
    case "unreachable":
      return [
        "先验证站点可达（curl/fetch）：不可达就等站点恢复或换入口，不是改 hosts/声明",
        "可达则稍后重试或换入口（桥面 drive 没有 timeout 参数；交接块顶层的 nav_error 带浏览器原文 net::ERR_*）",
      ];
    case "config_error":
      return [
        "核对交接块顶层的 nav_error：端口被拒（ERR_UNSAFE_PORT）/URL 畸形 = 改入口 URL，不要重试",
        "确认声明的 hosts 与实际入口一致后 redirect 回可用页面",
      ];
    case "browser_dead":
      return ["redirect 重开入口页（浏览器已死，现场不可恢复）"];
    case "page_builtins_clobbered":
      // 零动作的页面故障：不走 hint/hosts（那两步不会让页面恢复内建），现场只有两条真解。
      return [
        "让页面在引导后恢复原生 JS 内建后重试（直连只在 amber record --cdp / amberflow_learn.cdp）；不要改 hint/hosts 声明",
        "先只读核对被换的内建（probeBuiltins），确认恢复不了再换入口或放弃该页",
      ];
    case "final_signal_held":
      return []; // 正因收尾，无需解锁
  }
}

/**
 * 停因 → 解锁建议闭集（确定性生成；≤3 条）。
 *
 * frame 排除只在「候选面可能因此残缺」的停因上当根因级解锁项（low_confidence /
 * target_ambiguous / needs_value / stuck_inert）——budget_exceeded 是"这一预算段走满"，
 * 把 frame 建议放它前面会误导（实测 Maps 页常驻一个与任务无关的 ogs launcher frame）。
 */
export function unblockHintsFor(stop: PilotStopCode, ctx?: PilotUnblockContext): string[] {
  // 走查实测：目标在跨源 iframe（ogs.google.com 九宫格）时，动作池里根本没有候选——
  // 只看 stop_code 会误判成"模型选不准"。把 frame 排除事实变成可执行的 envelope 建议。
  const frameStop = stop === "low_confidence" || stop === "target_ambiguous"
    || stop === "needs_value" || stop === "stuck_inert";
  const frames = frameStop
    ? [...new Set((ctx?.framesExcluded ?? []).filter((o) => o !== ""))].slice(0, 2)
    : [];
  const frameHint = frames.length === 0
    ? [] : [`目标可能在未声明的 iframe 内：把 ${frames.join(", ")} 加入 hosts（--host / hosts 参数）后重试`];
  return [...frameHint, ...baseUnblockHints(stop, ctx)].slice(0, 3);
}
