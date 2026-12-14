# magpie-model-fingerprint

[lm.ikale.io](https://lm.ikale.io/#/?mode=api) 模型指纹检测的 magpie 页面插件：把原版网站搬进 magpie 的窗口，
取样走 magpie 自己的网关 —— 直接用网关里已经接好的模型，不用填 Base URL，也不用贴 API Key。

Page plugin version of [lm.ikale.io](https://lm.ikale.io/#/?mode=api): the same fingerprint check, sampling through the magpie gateway instead of a hand-filled endpoint and key.

这是 [dsh-model-fingerprint](https://github.com/MaiMai0812/dsh-model-fingerprint) 的 magpie 版：判分、参考库、
界面都沿用同一份实现，换掉的只有「模型从哪来」和「页面挂在哪」。

## 原版网站

<https://lm.ikale.io/#/?mode=api>

让模型随手写下一串 1 到 355 的整数，把回复与站点提供的模型参考库比对，判断这条路由背后到底是哪家的模型，
并给出候选排名；样本足够时给出校准概率。

计算全在本地。结果按「供应商 / 模型」记在页面下方的总览里，下次打开还在。

## 使用方法

1. 打开 magpie，在页面列表里点「模型指纹」。
2. 选服务商与模型（该模型声明了推理强度的话还能再选一档），点「开始检测」。
3. 1–2 条样本给出相对排名（`partial`，没有概率）；3 条样本给出校准概率（`scored`）。
4. 每张样本卡片可以单条重试，也可以同时重试多条；跑完的卡片上标着这条的输出速度（tok/s）。
5. 切走页面、关掉窗口都不影响：作业跑在插件的本地服务里，回来会接回进度；离开期间已经跑完的话，
   回来直接复原上一次的结果，顶部提示「已恢复上一次的检测结果」。
6. 「总览」按服务商分组、一行排两张卡片，只列网关当前还挂着的模型；每行是某个模型最近一次的检测结果。
   直接点模型名就能立刻开始检测这个模型；点「多选」可以勾选多个模型，点「开始批量测试」后会按勾选顺序排队、逐个跑完。
   模型从网关里删掉之后，它那条测试记录也一并清掉，不会再占一行。顶部搜索框按服务商或模型名过滤，
   右上角「清空记录」清掉本地历史。

样本数、并行发送、宽松模式（凑够目标数字就停）在「采样选项」里调，改动自动保存。
参考库可以点「刷新数据」从原版网站重新拉取，清单与检测器成对落盘，重启后不会被随包副本顶回旧版。

模型列表是上一次扫到的快照，打开页面不会去问一遍网关；要换成最新的，点右上角「重新扫描」。
这份快照也落在本地，重启之后还是上次那批模型。

检测结果是库内统计排序，不是身份证明：模型不在参考库里时，它给出的是最接近的那个，而不是「未知」。

## 安装

```powershell
# 本地目录（开发时）
magpie plugin add "D:\IT\DSH工作区\DSH插件\magpie-model-fingerprint"

# 或者直接从 GitHub
magpie plugin add github:MaiMai0812/magpie-model-fingerprint
```

装完在 magpie 里启用，页面列表里就会出现「模型指纹」。

## 它是怎么接上的

magpie 的插件页面跑在 `sandbox="allow-scripts"` 的框架里，CSP 是 `default-src 'none'`、`connect-src 'none'`：
页面里不能联网，脚本只能来自插件自己的目录。所以这里分成两半：

| 文件 | 角色 |
| --- | --- |
| `page/index.html` + `page/boot.js` | 带路页：跑在 magpie 的沙箱里，问 magpie 要主题、语言、端口，然后把自己导航到本地服务 |
| `server.mjs` | 本地服务：默认 `127.0.0.1:3487`，同时提供界面静态文件与 `/dsh-model-fingerprint/*` 接口 |
| `page/app.html` + `page/app.js` | 真正的界面：由本地服务提供，接口用 `fetch` 直接调（跨来源，见下） |
| `page/runtime.js` | 一层很薄的宿主替身：补上原界面要的 `locale` / `slots` / `effect`，界面代码因此一行没改 |
| `page/client.js` | 原插件的界面（React），只把文案里的「DSH」换成了「magpie」 |
| `lib/gateway.js` | 找网关、带鉴权、发 `/v1/chat/completions` |
| `lib/llm.js` | 把网关包装成原界面期待的 `llm` 服务（`listProviders` / `modelsOf` / `infoOf` / `stream`） |
| `lib/{engine,detector,fingerprint,challenge}.js` | 取样调度、参考库、判分、提示词生成，与原插件一致 |

网关地址按这个顺序找：`MAGPIE_GATEWAY` → `MAGPIE_ADDR` → `gateway.json` 里的 `addr` →
`settings.json` 里的 `gatewayPort` / `port` / `listen` → `http://127.0.0.1:3425`。
网关要鉴权时读 `MAGPIE_API_KEY` / `MAGPIE_GATEWAY_KEY`，或者 `caller-keys.json` 里的第一条。

页面服务端口可以在插件设置里改（`port`），默认 3487。magpie 的页面插件默认端口普遍是 3488（例如 magpie-image 就固定占着它），
所以这里刻意避开。端口被占用时只原地退避重试（magpie 重载插件时旧进程会短暂压着同一个端口），不会顺延到别的端口——
页面和 magpie 的 web 代理都只认设置里的端口，顺延只会让页面落到别的程序上。等不到就在日志里报错，把设置里的 `port` 换一个空闲端口即可。

框架是 `sandbox="allow-scripts"` 且没有 `allow-same-origin`，所以页面虽然从 `127.0.0.1:3487` 加载，却是个**不透明来源**：
它 `fetch` 自己的接口在浏览器眼里已经算跨来源。因此接口响应带 `Access-Control-Allow-Origin: *` 并处理 `OPTIONS` 预检，
页面地址（`/` 与 `/app.html`）由服务现填一个凭证（`<meta name="mf-token">`），每个接口都校验它 ——
没有这个凭证的请求一律 403，别人的页面就算能发请求也拿不到数据。

凭证落在配置目录的 `page-token` 里，跨重启不变；万一还是对不上（比如你手动删过它），接口会回
`403 {"code":"token"}`，页面自己去 `GET /dsh-model-fingerprint/token` 换一张再重试，用户看不到这一步。
`/token` 只认没有来源或同站的请求，别的网站带着自己的 `Origin` 来会被拒 —— 所以 `ACAO: *` 不会把凭证白送出去。

本地数据（历史记录、模型快照、下载下来的参考库）放在：

- Windows：`%APPDATA%\magpie\model-fingerprint`
- macOS：`~/Library/Application Support/magpie/model-fingerprint`
- 其他：`$XDG_CONFIG_HOME/magpie/model-fingerprint`（默认 `~/.config/magpie/model-fingerprint`）

## 许可

MIT，见 [LICENSE](LICENSE)。参考库与判分口径来自 [lm.ikale.io](https://lm.ikale.io/#/?mode=api)。
