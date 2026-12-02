# 装箱 API v1

API 和页面使用同一个本机地址。机器可读的接口定义位于 `/openapi.json`。可以直接提交 [混装示例](../examples/mixed.json)。

| 方法与路径 | 响应 |
| --- | --- |
| `GET /api/health` | 服务状态、引擎版本和并行求解上限 |
| `POST /api/pack` | `202` 和新求解任务 |
| `GET /api/pack/{job_id}` | 任务状态与已完成结果 |
| `DELETE /api/pack/{job_id}` | 请求终止该任务，返回其当前状态 |
| `POST /api/validate` | `200` 和编辑布局的校验结果，包括业务违规 |

## 求解请求

```json
{
  "schema_version": 1,
  "units": {"length": "mm", "weight": "g"},
  "containers": [{"id": "box", "quantity": 2, "dimensions": ["24.5", "12", "12"], "max_payload_g": "2000"}],
  "items": [{"id": "cube", "quantity": 3, "dimensions": ["10.25", "10", "10"], "weight_g": "600", "keep_upright": true}],
  "configuration": {"minimum_support_ratio": "0.75", "clearance_mm": "0"}
}
```

`dimensions` 向量为 `[长, 宽, 高]`。`position` 向量为 `[x, y, z]`，表示货物实物包围盒的最小角，相对箱体内侧原点，且 `+z` 朝上。前端显示厘米和千克，API 接收毫米和克。前端渲染在体积中心映射 `[x+长/2, z+高/2, y+宽/2]`，并将毫米换算为厘米。结果中的尺寸已经按 `orientation` 转换，贴合容器坐标轴。

长度及坐标必须精确表示为 `1/16000 mm` 的倍数，重量必须精确表示为 `1/8000000 g` 的倍数。测量值使用无指数的十进制字符串。校验接口允许坐标包含负号，以便报告越界。`schema_version`、数量、预算、候选数使用 JSON 整数。容器类型 ID 和产品 ID 在各自列表内唯一，最长 64 个字符，不含空白、控制字符和 `#`。`cube#3` 是 `cube` 的第三件实例，`box#2` 是 `box` 的第二个容器实例。`container_id` 在容器对象里是容器类型 ID，在货物摆放对象里是所属容器的实例 ID。

### 约束和默认值

| 字段 | 含义 |
| --- | --- |
| 容器 `max_payload_g` | 货物总重上限，默认 `null` 表示无限制 |
| 货物 `allowed_rotations` | 允许的朝向，从 `LWH`、`LHW`、`WLH`、`WHL`、`HLW`、`HWL` 中选取，默认全部允许。字符依次表示容器 x、y、z 轴采用原件哪条边 |
| 货物 `keep_upright` | 仅保留 `LWH` 和 `WLH`，默认 `false` |
| 全局或货物 `minimum_support_ratio` | 底面支撑比例，取两者的较大值。全局默认 `"0.75"`，货物默认 `null`。比例步长为百万分之一。全局显式设零时会提示可能出现悬空 |
| 货物 `must_be_on_floor` | 要求装载包络底面位于地面，默认 `false` |
| 货物 `stackable` | `false` 时其他货物不能直接压在该货物上，默认 `true` |
| 货物 `max_top_load_g` | 此件可承受的上方累计质量，按直接接触面积向下分摊，默认 `null`。限制不包括本件自重 |
| 全局 `clearance_mm` | 货物各面外扩的包络厚度，默认 `"0"`。每件离箱壁至少 `c`，沿包络分隔的两件之间至少 `2c`。落地、支撑和堆载按这些包络接触计算。当 `c > 0` 时，实物可以和下方实物或箱底有间距。外包装尺寸应只录入一次 |
| 全局 `solver_profile` | `fast`、`balanced` 或 `quality`，默认 `balanced` |
| 全局 `time_limit_ms` | Packvium 搜索墙钟预算，默认 `1500`，范围 1 至 10000 毫秒 |
| 全局 `effort_limit` | Packvium 的候选评估预算，默认 `50000`，范围 1 至 250000 |
| 全局 `alternatives` | 最多保留的真实方案数（含首选），默认 `3`，范围 1 至 3。重复几何若只有同类实例编号变化会被折叠 |

请求允许最多 50 种产品、300 件货物、12 种容器和 40 个可用容器。每条边最多 1000000 mm，订单总重最多 1000000000 g，单个箱体或货物体积、订单总货物体积和可用容器总容积各最多 10³⁰ 立方长度刻度。两种 POST 请求均在字段校验阶段拒绝超限。请求体上限为 128 KiB。

## 任务和求解结果

每次请求和查询都返回 `schema_version`、`job_id`、`state`、`result` 和 `error`。各状态的含义如下。

| `state` | 含义 |
| --- | --- |
| `queued`、`running` | 等待启动或正在求解。客户端可轮询，建议间隔约 200 至 500 毫秒 |
| `completed` | `result` 提供布局。有效订单即使部分或全部没有装入仍使用此状态 |
| `cancelled` | 进程尚未启动，或服务已确认求解进程退出 |
| `timed_out` | 服务硬时限触发，求解进程已退出，`error.code` 为 `hard_timeout` |
| `failed` | 处理异常，`error` 保留错误码；Packvium 请求异常按可用性提供 `reason` 和 `field` |

服务最多运行 2 个求解进程。服务硬时限为 Packvium 预算加 5 秒，用于启动、收尾和结果转换。Packvium 在自身预算内交回的结果保持 `completed`，由 `result.termination.code` 区分 `complete`、`effort_limit`、`time_limit` 等原因。达到服务硬时限时没有可取回的部分结果。已完成任务保留最多 10 分钟，总任务记录达到 32 条时会先清理最早结束的任务。服务重启后任务记录消失。取消和自然完成有竞争时，取消接口可能返回先得到的已完成结果。

`result.status`、`result.feasibility`、`result.termination`、`result.optimality` 与 `result.warnings` 保留 Packvium 事实和项目的约束提示。`optimality.code` 为 `proven_optimal` 才有最优性证明。`elapsed_ms` 为引擎报告的计算耗时。`solutions[]` 从 `rank: 1` 开始排列，并包含各自的状态、警告、箱体、未装货物、统计与回放顺序。`unpacked[]` 保留单件和产品 ID、`reason`、原始的 `detail[]` 和 `proof`。

每个容器含 `id`、`container_id`、`dimensions`、`max_payload_g`、`placements` 和 `stats`。每条摆放含 `id`、`product_id`、`container_id`、`position`、`dimensions`、`original_dimensions`、`orientation`、`weight_g`、`support_ratio` 和 `top_load_g`。统计中 `packed_volume_mm3` 是货物实物体积之和，`capacity_volume_mm3` 是所用箱体的内体积之和，`utilization_ratio` 是两者的比值。容器内的 `unpacked_count` 为 0，未装数量归属于整体方案。实物体积、内体积和重量为十进制字符串。单箱重量只包括货物重量。`replay.source` 为 `position_order`，按箱内由低到高，再按水平位置排列。它描述画面中的布局回放顺序，对进箱路径和装载动作未作验证。

## 手动编辑与校验

`POST /api/validate` 接收完整的原始请求和修改后的布局。提交与当前候选方案相同的箱体、货物实例和摆放。请求只包含摆放位置和朝向，服务从原始请求重建尺寸、重量、规则和包络。未出现在布局中的原始货物统计为未装。例如，编辑得到下面的两件货物布局时，可构造相应的 `layout` 字段。

```json
{
  "containers": [
    {
      "id": "box#1",
      "container_id": "box",
      "placements": [
        {"id": "cube#1", "position": ["0", "0", "0"], "orientation": "LWH"},
        {"id": "cube#2", "position": ["13.25", "0", "0"], "orientation": "LWH"}
      ]
    }
  ]
}
```

请求根对象提供 `schema_version: 1`、`request` 和 `layout`。响应含 `valid`、`issues`、`containers`、`stats`、`warnings`。每条违规含 `code`、`detail`、`container_id` 和 `placement_ids`。可用代码包括 `outside_container`、`collision`、`forbidden_rotation`、`must_be_on_floor`、`insufficient_support`、`centre_of_gravity_unsupported`、`non_stackable`、`top_load_exceeded` 和 `payload_exceeded`。未知或重复的实例 ID 以及超出容器库存也会报告。已验证容器的支撑和顶部载荷由新位置重新计算，存在违规的容器这两项为 `null`。数值统计同时显示待修正的摆放。Packvium `Point` 模型不接受负包络原点，适配层先标出这类货物越界，其余货物继续由 Packvium 校验。修复越界后重新校验，可发现此前与该越界货物关联的其它问题。服务同时允许两次校验。

`422` 表示请求字段非法，`413` 表示请求体过大，`429` 表示服务正忙，`404` 表示任务缺失或过期，`500` 表示布局校验处理异常。HTTP 错误的 `detail` 对象含 `code` 和 `message`，`422` 另含标识字段位置的 `fields[]`。

## 上游接口和扩展位置

适配层调用 Packvium 1.12.0 导出的 `Packer`、`PackingConfig`、`PackingRequest`、`Placement` 和 `IndependentSolutionValidator`。校验复用原生边界、碰撞、接触、载重和规则检查。显示用的顶部载荷和支撑由固定版本 Packvium 的接触图派生。公开的 JSON `packvium.validate` 面向包含完整求解事实与评分的原生结果，项目使用独立领域校验器处理手动摆放。参见 [固定版公开 API 文档](https://github.com/packvium/packvium-python/blob/0e3cc1e778d4575bdd5b11a7a1dbf4dec63fc0dc/docs/PUBLIC-API.md) 和 [校验器源码](https://github.com/packvium/packvium-python/blob/0e3cc1e778d4575bdd5b11a7a1dbf4dec63fc0dc/src/packvium/validation.py)。

当前 `items[].shape_type` 的值为 `rigid_cuboid`。增加凸包时应扩展 `backend/schemas.py` 中的形状与旋转模型、`backend/adapter.py` 的点集和原生校验映射，以及前端的模型加载、轴向变换和包络渲染。三维模型资源应同时记录显示和求解的几何来源。
