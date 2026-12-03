# StockPing 最小版（自建）

你自己的补货监控 API，跑在 VPS（66.85.92.59）上，公网地址：

**https://stock.899215.xyz**

对齐 StockPing 的子集接口，全部 GET、不用 key、时间是北京时间。

## 用法

```bash
curl https://stock.899215.xyz/v1/merchants
curl "https://stock.899215.xyz/v1/products?merchant=dmit&in_stock=1"
curl "https://stock.899215.xyz/v1/products?merchant=zgovps&q=Optimised"
curl https://stock.899215.xyz/v1/products/dmit:253
curl "https://stock.899215.xyz/v1/events?since=0"
curl "https://stock.899215.xyz/v1/events?since=<next>&wait=30"  # 长轮询
curl -N https://stock.899215.xyz/v1/stream                    # SSE 实时推送
```

`/v1/products` 参数：`merchant`（逗号分隔）、`line`、`in_stock=1`、
`status=in_stock|sold_out|unknown`、`q=关键词`、`format=text`（一行一条纯文本）。

## 现在覆盖

| 商家 | 产品数 | 来源 | 延迟 |
|------|--------|------|------|
| DMIT（`dmit`） | 92 | 公开 StockPing API 上游优先，VPSMap 备用 | 约 1 分钟；备用源 10–15 分钟 |
| ZgoCloud（`zgovps`） | 12 | 官网直读 | 无 |
| 其余 38 家 | ~1600 | 公开 StockPing API 做上游 | 约 1 分钟 |

共 40 家商家、约 1700 款产品（StockPing 那边也在长新商家：
2026-12-02 上午刚加了 ByteVirt、Radonet、ZoroCloud、Zouter 4 家，
本 API 已同步跟进）。

DMIT 盯的 4 款和 ZgoCloud 盯的 3 款 + 特价 134/136 都在里面，
价格/配置是按官网实测写死的（`DMIT_KNOWN` / `ZGO_KNOWN`）；
其他产品只取抓到的字段。DMIT 上游数据会先核对 4 款重点产品的编号、
名称和价格，核对失败或上游不可用时自动切 VPSMap 备用；备用源的延迟
售罄状态不会覆盖当前有货状态，避免同一补货重复提醒。

## 架构

- 单文件 `app.py`，纯 Python 标准库，不用 pip。
- 轮询线程 60 秒一轮 → 写 SQLite（`/opt/stockping/stockping.db`，
  `products` + `events` + `meta` 三张表）→ HTTP 服务读库返回。
- DMIT 和 38 家上游商家另有上游 `/v1/events` 长轮询线程：事件一到就
  立即刷新对应商家（同一家 5 秒内合并），60 秒轮询保留作兜底对账。
  上游游标存 `meta`，首次运行从最新 seq 开始不重推历史，刷新后再落盘；
  ZgoCloud 官网直读，不走上游事件。
- 只有状态在 `sold_out` ↔ 有货（原生抓取写 `available`、上游透传写
  `in_stock`，两者都算）之间变化才记事件，
  新发现的产品不记事件（`last_change` 为空）。
- 服务：`stockping.service`（`systemctl status stockping`），
  监听 `127.0.0.1:8899`，公网走 Cloudflare Tunnel（`stock.899215.xyz`）。
- 返回的购买链接：DMIT/ZgoCloud/GreenCloud/NovixLink 带用户自己的 AFF（DMIT aff 30126，
  ZgoCloud affid 2177，GreenCloud aff 10585，NovixLink aff 779，追加到产品链接上）；
  其余 36 家用上游给的原链接。
  实时推送是另一个服务 `notify.py`（见下）。

## 怎么加一家商家

1. 写个抓取函数，返回 StockPing 形状的产品列表（`id` 形如 `商家:pid`，
   `status` 是 `in_stock` / `sold_out` / `unknown`，`in_stock` 是 true/false/None）。
   参考 `fetch_dmit_products` / `fetch_zgo_products`。
2. 在 `MERCHANTS` 里加一行配置，在 `FETCHERS` 里挂上函数。
3. 有官网实测的价格/配置，写进 `*_KNOWN` 表里覆盖抓取字段。
4. `scp app.py` 到 VPS，`systemctl restart stockping`。

## 坑（都是踩过的）

- DMIT 从这台 VPS 直接抓会被 403，所以走公开 StockPing API 上游，
  VPSMap 只作备用；新商家如果也拦机房 IP，要么找别的源，要么换干净出口 IP。
- VPSMap 上 11 款 DMIT 显示“请去官网确认库存”（最后成功 2026/10/22），
  这些在 API 里是 `unknown`，不是有货也不是没货。
- 免费自建服务没 SLA；真到抢货的时候，以官网和 `notify.py` 的提醒为准。

## 实时推送 notify.py

`notify.py` 长轮询自建 API 的事件流，一有补货就立刻发卡片到本人 + TG 群。
单循环，只盯自建 API（`$STOCKPING_API`，默认本机 8899），不再直连公开 StockPing：
- 只盯的 9 款 DMIT/ZgoCloud（`WATCH_IDS`）：卡片带 aff 下单按钮。
- 其余 38 家：只报便宜货——月付 ≤ $5 或年付等价 ≤ $30（金额不分币种）；
  DMIT/ZgoCloud 跳过（走 aff，不重复报）。卡片用产品自己的购买链接，
  样式对齐补货频道卡片：商家（含中文名）/ 时间（域名注册日）/ 频道 / 系列 /
  产品 / 库存 / 价格 + 介绍 + 线路（DMIT/Zgo）+ 经营范围 + 检测时间，
  下单按钮带 aff。中文名、域名注册日、频道、经营范围、测试 IP、
  回程优化这些数据源没有的字段，写在 notify.py 的
  `MERCHANT_META` / `PRODUCT_META` 里，只写核实过的；
  不知道的字段直接不显示。

状态记在 `/opt/stockping/notify-state.json`（一个游标 + 各产品上次状态）。
收件人（本人私聊 + TG 群）和 bot token 都不在代码里：token 在
`/root/.dmit-monitor/bot-token`（600 权限）；收件人写在
`/opt/stockping/notify.env`（`NOTIFY_CHAT_ID` / `NOTIFY_GROUP_ID` 两行，
600 权限），service 用 `EnvironmentFile=` 读它。仓库是公开的，
不要把 TG ID 写进代码或 service 文件里。
想改便宜货的价钱线：改 `CHEAP_MONTHLY_MAX` / `CHEAP_ANNUAL_MAX`，
`systemctl restart stockping-notify`。
- 推送前会先跟数据源确认还有货（防止上了几秒就卖完）。
- 测试：`python3 /opt/stockping/notify.py --test` 发三张测试卡片（本人 + 群）。
- 原来 `check.py` 的 10 分钟定时提醒已停用（避免重复推），回退：
  `systemctl enable --now dmit-monitor.timer`。
