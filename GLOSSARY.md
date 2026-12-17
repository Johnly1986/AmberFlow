# AmberFlow

决策引擎主驾的可验证浏览器流程引擎：人给出目标与值，引擎选元素、执行、核对信号，卡住停驶交接。本词汇表只收录**会话面与协议**里一词一义的领域术语。

## Language

**会话协议（session protocol）**:
引擎请求线（`amber session` 的 JSONL 请求）与桥工具面（`amberflow_session`）共同承载的协议；两面的参数名与参数集可以不同，共享的闭集、界限、缺省与错误语义由**协议规格**单源定义。
_Avoid_: 会话接口、会话 API、session 协议层

**协议规格（protocol spec）**:
**会话协议**的声明式、可执行定义：每个 op 的字段、类型、必填、缺省、闭集、范围、未知键策略与错误模板；**引擎面**与**桥面**都用它校验，工具 schema 由它生成。可委托命名的独立子语言校验器（如信号语言、`extract.fields` 的 `@attr` 白名单）做深校验。
_Avoid_: 协议表、契约表、闭集表（指 `session-contract.ts` 的纯数据表时可用「数据表」）、schema

**委托校验器（delegated validator）**:
**协议规格**按名字引用、但不拥有实现的独立校验器（信号语言、`extract.fields` 的 `@attr` 白名单、`drive.intent`、`drive.policy`、`drive.row_facts`、`drive.expect_arrival`）；**引擎面**执行它做深校验，**桥面**只验协议层类型并转发，由引擎回传 reason。
_Avoid_: 子校验器、hook、插件

**引擎面（engine face）**:
**会话协议**在 `amber session` JSONL 请求线的 adapter 面，也是共享语义的准绳：两面同一字段的缺省、边界与错误码有分歧时，以引擎行为为准；**显式面绑定**除外。
_Avoid_: 引擎侧、后端、服务端

**桥面（bridge face）**:
**会话协议**在 `amberflow_session` 工具面的 adapter 面。
_Avoid_: 桥侧、前端、客户端

**显式面绑定（explicit face binding）**:
**协议规格**中为某一面显式声明、与另一面不同的取值或规则（如 `observe.max` 的桥面缺省 60、桥工具参数集的 `format`/`save`/`record`），必须逐项登记理由与实测依据；未登记的两面差异仍算漂移。
_Avoid_: 面 profile、差异、例外

**会话启动选项（session start options）**:
建立会话时传入的参数（`open` 的 headful / window / hosts / target_resolution / idle_timeout_ms 与 `amber session` 的对应旗标）；与请求 op 同属**会话协议**，桥的 `open` 与 CLI 各自是它在两面的 adapter。
_Avoid_: 启动参数、open 参数

**闭集（closed set）**:
协议中取值被限定为固定有限集合的规则；集合外的值必须被结构化拒绝，不做静默降级。
_Avoid_: 枚举、白名单（白名单指可列举但不穷尽的允许表，如 `extract.fields` 的 `@attr` 白名单）

**未知键策略（unknown-key policy）**:
每个 op 对未声明入参的显式策略：`reject`（动作前 `config_error`，`allowed` 列出错这一面的可用名）、`ignore`（静默忽略）与 `deferred`。**`deferred` 在当前解释器中与 `ignore` 运行时完全等价**，仅作首轮灰度审计元数据（登记暂缓扩围的 op），不是另一种运行时语义；首轮 `reject` 覆盖 `explore`、整个 drive 族（`drive`/`driveCommand`/`driveStatus`/`driveClose` 及桥对应 op）与 `act.post` 顶层/嵌套闭集。`act.post` 闭集由引擎在动作前拒绝、桥读层转发；`act` 顶层未知键仍 deferred。
_Avoid_: 宽松模式、deferred 当成"以后再校验"

**桥本地早拒（bridge local early reject）**:
在发出引擎请求或执行动作之前，由桥读层按规格中为桥面显式登记的规则直接返回结构化错误（同一错误对象外壳，无引擎往返、不 spawn、不动作）。典型：`act` 的 `fill`/`select` 缺 `value` 回 `needs_value`、`set_range` 缺 `value` 回 `config_error` + `details.allowed_value_shapes`、`act.selector` 非 scroll、`target`/`on_ambiguous`、`tab` 空/缺 `match`；与"引擎拒绝/桥读层转发"的规则（如 `act.post` 顶层/嵌套闭集）按面区分。桥只在 `value === undefined` 时算缺值；`set_range` 值存在但形状非法与 `value:null` 仍转发引擎。
_Avoid_: 本地校验、提前报错、engine-rejected

**投影规格（projection spec）**:
声明一个响应块如何从上游事实投影为下游结构的规格：字段的源键与目标键、类型、**三层投影**的界、条目上限、闭集、省略与截断语义与命名的特殊变换；**引擎面**与**桥面**共用同一个 projector。
_Avoid_: cap 表（指旧的纯数据三列表时可用「cap 表」）、响应 schema

**三层投影（three-layer projection）**:
同一响应块依次经生产者、**引擎面**、**桥面**三层投影，每层对同一字段有各自的界（producer / engine / bridge 列）；后一层不因前一层已裁剪而省略自己的界。
_Avoid_: 三段裁剪、多层过滤
