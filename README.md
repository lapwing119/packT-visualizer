# Packvium 装箱可视化

这个本地工具用于长方体装箱。Xebet 提供输入表单、Three.js 三维场景、视角控制和编辑交互。FastAPI 在同一地址提供页面及 API。默认引擎 Packvium 在独立子进程内求解，后端适配层负责单位、实例 ID、规则、结果和编辑校验。Xebet 原 Worker 可在页面上切换，用于单箱对照。

## 安装和启动

- 本次运行环境为 Windows 10 x64、Python 3.14.6、Git 2.56、Node.js 24.22.2。应用需要 Git、Python 3.12 或更新版本。Windows PowerShell 或 PowerShell 7 均可运行脚本。Node.js 仅用于开发测试。
- 在项目目录打开 PowerShell。首次安装会向包索引下载固定依赖，并从随项目提供的 Packvium 固定提交构建安装包。虚拟环境位于项目的 `.venv` 中，前端的搭建和运行不需要 npm 或 CDN。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\Install.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\Start.ps1
```

在服务窗口按 `Ctrl+C` 停止。启动脚本可以从任何工作目录调用，所有项目路径都从脚本所在位置解析。使用 PowerShell 7 时，也可以执行 `pwsh -NoProfile -File ./Install.ps1` 和 `pwsh -NoProfile -File ./Start.ps1`。启动后访问 [本地装箱工作台](http://127.0.0.1:8000/) 。

如果复制项目时遗漏 Packvium 的 Git 工作副本，在 `upstream/packvium` 路径为空或不存在时可按下面方式重新取得固定提交。

```powershell
git clone --branch v1.12.0 --depth 1 https://github.com/packvium/packvium-python.git upstream/packvium
git -C upstream/packvium rev-parse HEAD
```

## 装箱、回放和编辑

1. 选择默认的 **Packvium**。设置主容器内长、内宽、内高和货物数量，在需要时添加容器规格或增加容器数量。页面尺寸按 cm、重量按 kg 输入。主容器可载货量由总重上限减去容器自重得到，附加容器直接填写货物载重上限。
2. 添加货物并填写尺寸、重量、数量和所需约束，点击自动装箱。运行期间可以取消。超出部分货物可装范围时，已装和未装都会保留在同一结果中。容器切换器显示各箱的布局和分箱统计，未装列表显示原因和原始诊断码。
3. 使用场景按钮和鼠标旋转视角。布局回放会逐件显示当前选中容器的货物。回放来源是摆放坐标排序形成的展示顺序，仅供查看布局。进入手动编辑后，可拖动、旋转或移出当前容器中的已装货物，也可精确填写坐标。修改后使用校验按钮，查看后端反馈和场景高亮。可恢复求解时的布局。
4. 如需和原算法对照，切换到 **Xebet Worker**。该路径使用上游的单箱输入语义及交互校验。切回 Packvium 可使用其容器和货物规则以及后端最终校验。

体积利用率为货物实物体积之和除以对应容器内体积。方案汇总使用所有已用容器的内体积之和为分母。重量统计仅计算货物重量。

## 规则和单位

- 容器尺寸应填写可用内尺寸，货物尺寸应填写完整外包装尺寸。**保持直立**要求原高仍处于竖直轴。API 也可限定 `LWH`、`LHW`、`WLH`、`WHL`、`HLW`、`HWL` 中的朝向，每个代码依次描述摆放后 X、Y、Z 对应的原尺寸。
- **最低底部支撑比例**的默认值为 0.75，指底面至少 75% 获得支撑。可为单种货物提高阈值，Packvium 取全局与单件设置中的较高值。**必须落地**要求包络直接位于容器底部。**禁止上方堆叠**限制上方承载，**顶部载荷**限制其他货物通过支撑传来的重量。
- **间隙 `clearance`** 是 Packvium 在货物的每个面外增加的包络厚度。设置 `c` 时，货物离箱壁至少 `c`，沿包络分隔的两件货物至少相隔 `2c`。支撑和落地按 Packvium 的间隙包络计算；在 `c > 0` 时，画面中的实际货物底面可与地面相距 `c`。如果外包装已包含衬垫，只填写实际外尺寸一次。
- API 长度以十进制字符串传 mm，重量以字符串传 g。`position` 描述实体最低角点，Z 轴竖直。场景把 Z 映射为 Three.js 的 Y，并用摆放尺寸的一半从角点计算模型中心。未改动的位置和尺寸保留精确的 API 数据。编辑将新的显示坐标投影至受支持的精确刻度，再由后端验证。
- Packvium 的时间预算是求解目标。算法若在预算末已有布局，可以返回可行结果及终止原因。在证明标记为真时才显示已证明的最优性。超过服务的硬期限时，服务结束求解子进程。这一情况与用户取消、无可装布局及服务器异常分别反馈。

## API 和示例

`examples/mixed.json` 包含两个纸箱、可装入的两种货物和一件超尺寸货物，并包含小数尺寸。PowerShell 可直接提交此文件。服务同时提供 [OpenAPI JSON](http://127.0.0.1:8000/openapi.json)。

在页面复现时，将容器数量设为 2，内尺寸设为 `60.025 × 40 × 35 cm`，空箱重量设为 `0 kg`，整箱限重设为 `5 kg`。录入三件 `26.0125 × 17 × 12 cm`、每件 `2.1 kg` 的货物并保持直立，再录入两件 `12.55 × 9.5 × 8 cm`、每件 `0.25 kg` 的落地货物，以及一件 `62 × 41 × 36 cm`、重 `0.5 kg` 的货物。正常结果为两箱共装入五件，最后一件因超尺寸未装入。

```powershell
$api = 'http://127.0.0.1:8000/api'
Invoke-RestMethod "$api/health"
$job = Invoke-RestMethod "$api/pack" -Method Post -ContentType 'application/json' -InFile '.\examples\mixed.json'
do {
    Start-Sleep -Milliseconds 200
    $job = Invoke-RestMethod "$api/pack/$($job.job_id)"
} while ($job.state -in @('queued', 'running'))
$job | ConvertTo-Json -Depth 35
```

`POST /api/pack` 创建任务，`GET /api/pack/{job_id}` 查询结果，`DELETE /api/pack/{job_id}` 取消任务。`POST /api/validate` 接收原始装箱请求和当前编辑后布局。项目的版本化数据契约记录在 [API 说明](docs/API.md) 中。

## 排错和验收命令

- **端口被占用**。使用 `powershell -NoProfile -ExecutionPolicy Bypass -File .\Start.ps1 -Port 8001`，浏览器和测试 URL 也改为 8001。
- **Python 版本或依赖失败**。执行 `python --version` 和 `git --version` 检查工具。可使用 `-PythonCommand` 指定已安装的 Python。若为其他设备复制项目，请先在新设备通过 `Install.ps1` 创建自己的 `.venv`。初装需要访问 Python 包索引，启动时使用本地前端资源和已安装的 Python 依赖。
- **计算超时或服务暂忙**。先用较少的货物和容器检查输入，随后适当调高预算再重试。若取消反馈仍在确认，等候服务回复后再提交。
- **局域网访问**。可显式传入 `-BindAddress 0.0.0.0`，然后使用运行机器的局域网地址和配置端口。此应用没有认证，适合受控的本机或信任网络。
- **三维场景不可用**。用支持 WebGL 的桌面浏览器打开页面，查看浏览器的硬件加速设置。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\Install.ps1 -WithTests
.\.venv\Scripts\python.exe -m pytest -q tests
npm --prefix frontend run check
npm --prefix frontend test
npm --prefix tests ci --no-audit --no-fund
npm --prefix tests run browser -- http://127.0.0.1:8000
```

浏览器验收需要 Node.js 22.12 或更新版本，使用已安装的 Edge 或 Chrome，可通过 `BROWSER_PATH` 指定其他 Chromium 浏览器的可执行文件。运行前先启动本地服务。

本次在 Windows 上完成了项目虚拟环境安装、同源启动和混装示例求解。32 项 API 测试、10 项前端单元测试和 9 组 Edge 浏览器验收通过。浏览器验收包括实际拖动、逐件回放、跨箱查看、错误高亮、取消和过期结果防护。浏览器的服务异常及超时通过受控响应触发，后端测试另行验证求解进程的硬超时与退出。

## 源码和扩展边界

- `frontend/` 包含基于 Xebet 的页面、离线 Three.js 资源和专用 Packvium 客户端、布局适配与界面接入。原算法和 Worker 保留在该目录中。
- `backend/` 包含 FastAPI、版本化模型、独立的 Packvium 转换和任务进程管理。`upstream/` 保留两个对应的上游工作副本、文档与许可证，Packvium 的算法源码保持原样。
- **Xebet 2.6.0** `cddd944bef8d91446446867e7f93d3a8f4e37838`，MIT。项目中保留 Xebet 及其打包的 Three.js 许可文本。[Xebet 固定提交](https://github.com/Xebet/3d-packing-simulator/tree/cddd944bef8d91446446867e7f93d3a8f4e37838)
- **Packvium 1.12.0** `0e3cc1e778d4575bdd5b11a7a1dbf4dec63fc0dc`，MIT。[Packvium 固定提交](https://github.com/packvium/packvium-python/tree/0e3cc1e778d4575bdd5b11a7a1dbf4dec63fc0dc)
- 当前输入、编辑和验收面向长方体布局。编辑范围是当前容器内已经摆放的货物。新增凸包时应先扩展版本化货物模型、朝向映射和后台验证，再给三维适配层加凸包几何及变换。真实三维模型可作为独立展示几何加载，并沿用相同的尺寸、角点、轴向映射和实例标识。STL/STEP 嵌套、机器人执行顺序、车轴载荷与配送路线目前均未接入。


## Packvium 增强搜索

在 Packvium 设置中选择“增强”，会将建议时限设为 10000 ms。先执行通用搜索，再检测共同边长，按用户原有允许朝向生成对齐分支。分支使用完整 quality 配置；按原始请求独立校验并以原目标评分择优，不改变上游算法。默认仍为均衡。

接口新增可选字段 `configuration.search_mode`：`balanced`（默认）或 `enhanced`。总求解时限和候选评估预算由多次尝试共享，取消仍终止求解子进程。结果警告包含各次装入数量；不会把受限朝向下的最优性证明冒充原问题证明。无共同边长或额外尝试失败时保留已校验的通用方案。


## Xebet 分层搜索改进

分层数量分配取消平均数量范围限制，使用面积容量提前剪枝、等价层去重和面积平衡排序。Worker 按实际候选数量逐个领取任务，不再固定截断前30个。二维回溯先保留小件优先路径，再尝试面积和边长顺序，后续阶段增加交叉边界与右侧贴边候选。每个顺序采用短节点/时间预算，明确返回 found、time_limit、node_limit 等状态，不宣称全局无解。每种容器轴向下的 Worker 分层与贪心共享时间预算，分层最多占75%，保留原三维贪心后备。

分层生成仍有访问节点及候选总数安全上限；二维求解仍是有限候选与顺序组合，不能保证任意输入全装或全局最优。新增从空箱45/48/49件、缩放、改名、倒序和邻近数量回归测试，不读取既有布局。


## 从 GitHub 克隆

```powershell
git clone --recurse-submodules https://github.com/lapwing119/packvium-visualizer.git
cd packvium-visualizer
powershell -NoProfile -ExecutionPolicy Bypass -File .\Install.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\Start.ps1
```

若未递归克隆，请先运行 `git submodule update --init --recursive`。安装会在项目中创建 `.venv`；本地备份、日志和依赖目录不包含在发布快照中。浏览器截图通过可选的 `BROWSER_ARTIFACT_DIR` 指定输出目录，不依赖开发机路径。
