#!/usr/bin/env python3
"""StockPing 补货实时推送：长轮询自建 API 的事件流，一有补货就立刻发 TG 卡片（本人 + TG 群）。

只盯一个数据源：自建 API http://127.0.0.1:8899/v1/events（已覆盖全部 40 家商家，
DMIT/ZgoCloud 走原生抓取，其余 38 家走公开 StockPing 做上游）。
  - 9 款 DMIT/ZgoCloud（WATCH_IDS）：卡片带用户自己的 aff 下单按钮。
  - 其余 38 家：只报便宜货，月付 <= $5 或年付等价 <= $30；卡片用产品自己的购买链接。

用法：
  python3 notify.py           # 前台跑，Ctrl-C 停
  python3 notify.py --test    # 发三张测试卡片（DMIT + Zgo + 一家便宜货，本人 + 群）

状态记在 notify-state.json：事件游标 + 各产品上次状态，重启不重复推、不漏推。
数据方挂了就等 5 秒重试，游标不动，事件不会丢。
"""
import json
import os
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

BASE = Path(os.environ.get('STOCKPING_BASE', '/opt/stockping'))
API = os.environ.get('STOCKPING_API', 'http://127.0.0.1:8899')
TOKEN_FILE = Path('/root/.dmit-monitor/bot-token')
STATE_FILE = BASE / 'notify-state.json'
# 收件人从环境变量读，不要把 TG ID 写进代码（仓库是公开的）：
# NOTIFY_CHAT_ID = 本人私聊，NOTIFY_GROUP_ID = TG 群；
# service 文件用 EnvironmentFile=/opt/stockping/notify.env 注入
CHAT_ID = os.environ.get('NOTIFY_CHAT_ID', '')
GROUP_CHAT_ID = os.environ.get('NOTIFY_GROUP_ID', '')

# 只推这 9 款（DMIT 4 + ZgoCloud 3 + LA 特价 2），卡片带 aff
WATCH_IDS = {
    'dmit:253', 'dmit:254', 'dmit:259', 'dmit:260',
    'zgovps:142', 'zgovps:143', 'zgovps:68',
    'zgovps:134', 'zgovps:136',
}
# 其余 34 家的便宜货规则：月付 <= $5 或年付等价 <= $30（金额不分币种）
CHEAP_MONTHLY_MAX = 5
CHEAP_ANNUAL_MAX = 30
# 便宜货不看这两家（它们走 WATCH_IDS，带 aff，不重复报）
CHEAP_SKIP_MERCHANTS = {'dmit', 'zgovps'}

ZGO_LINES = {
    'los-angeles-amd-optimised-vps': 'CN2 GIA+9929+CMIN2',
    'los-angeles-amd-intel-vps': '9929+CMIN2',
    'special-offer': 'CN2 GIA+9929+CMIN2',
}

# 卡片补充信息（对齐补货频道卡片的模板；只写核实过的，
# 数据源没有、又没核实的字段直接不显示，绝不编）
MERCHANT_META = {
    # 中文名 / 域名注册日（RDAP 核实）/ 有没有独立 TG 频道 / 经营范围
    'novix': {'alias': '诺联', 'domain_date': '2025-04-15',
              'has_channel': True, 'scope': ['住宅IP']},
}
PRODUCT_META = {
    # 系列描述 / 介绍全文覆盖 / 测试 IP / 回程优化标注
    'novix:55': {
        'series': '德国IDC机房IP回程中国优化VPS',
        'detail': ['1 vCPU 核心', '768 MB DDR4 内存', '10 GB RAID10 SSD 硬盘',
                   '100 Mbps 峰值上行带宽', '100 Mbps 峰值下行带宽',
                   '500 GB 每月双向流量', '1x 独享广播IDC 机房IPv4',
                   '测试IP：189.24.99.2', '镜子：☁️全球Tier-1 骨干网络',
                   '✅中国大陆回程连接优化'],
    },
    'novix:59': {'test_ip': '38.133.154.2',
                 'route_note': '✅中国大陆回程连接优化'},
}


def log(msg):
    print(time.strftime('%Y-%m-%d %H:%M:%S'), msg, flush=True)


def fmt_ts(iso):
    if not iso:
        return ''
    try:
        return iso[5:10] + ' ' + iso[11:16]
    except Exception:
        return ''


def price_numbers(product):
    """返回 (月付, 年付等价)，算不出为 None。"""
    pr = product.get('price') or {}
    amt = pr.get('amount')
    cyc = (pr.get('cycle') or '').lower()
    if amt is None or amt <= 0:
        return None, None
    if cyc in ('month', 'monthly'):
        return amt, amt * 12
    if cyc in ('year', 'annual', 'annually'):
        return amt / 12, amt
    if cyc in ('quarter', 'quarterly'):
        return amt / 3, amt * 4
    if cyc in ('half', 'semiannual', 'semi-annual', 'halfyear', 'half-year'):
        return amt / 6, amt * 2
    return None, None


def is_cheap(product):
    monthly, annual = price_numbers(product)
    if monthly is not None and monthly <= CHEAP_MONTHLY_MAX:
        return True
    if annual is not None and annual <= CHEAP_ANNUAL_MAX:
        return True
    return False


def line_text(product):
    if product['merchant'] == 'dmit':
        return product.get('line') or ''
    if product['merchant'] == 'zgovps':
        return ZGO_LINES.get(product.get('line') or '', '')
    return product.get('line') or ''


def spec_lines(spec, spec_text):
    """把配置展开成介绍行（对齐截图那种卡片：1 vCPU 核心 / 768 MB 内存 / …）。"""
    spec = spec or {}
    lines = []
    cpu = spec.get('cpu')
    if cpu:
        lines.append(f'{cpu} vCPU 核心')
    ram_mb = spec.get('ram_mb')
    if isinstance(ram_mb, int):
        lines.append(f'{ram_mb // 1024} GB 内存' if ram_mb >= 1024
                     else f'{ram_mb} MB 内存')
    disk_gb = spec.get('disk_gb')
    if disk_gb:
        dtype = (spec.get('disk_type') or '').strip()
        lines.append(f'{disk_gb} GB {dtype} 硬盘'.strip())
    port = spec.get('port_mbps')
    if isinstance(port, int):
        lines.append(f'{port // 1000} Gbps 带宽' if port >= 1000
                     else f'{port} Mbps 带宽')
    if spec.get('traffic_unlimited'):
        lines.append('流量 不限')
    else:
        traffic = spec.get('traffic_gb')
        if isinstance(traffic, int):
            if traffic >= 1024:
                lines.append(f'{round(traffic / 1024, 2):g} TB 每月流量')
            else:
                lines.append(f'{traffic} GB 每月流量')
    if not lines and spec_text:
        lines.append(spec_text)
    return lines


def series_text(product):
    """系列：line 字段；slug（fra-idc-vps）转成大写系列码。"""
    line = line_text(product)
    if not line:
        return ''
    if ' ' in line or '-' not in line:
        return line
    return line.upper()


CYCLE_WORD = {'month': 'Monthly', 'monthly': 'Monthly',
              'year': 'Annually', 'annual': 'Annually',
              'annually': 'Annually', 'quarter': 'Quarterly',
              'quarterly': 'Quarterly', 'half': 'Semi-Annually',
              'semiannual': 'Semi-Annually', 'semi-annual': 'Semi-Annually'}
CURR_SYMBOL = {'CAD': 'C$', 'USD': '$', 'EUR': '€', 'GBP': '£',
               'CNY': '¥', 'JPY': '¥', 'AUD': 'A$', 'HKD': 'HK$'}


def fmt_price(product):
    """C$4.99 CAD / Monthly（频道卡片的价格写法）。"""
    pr = product.get('price') or {}
    amt = pr.get('amount')
    if amt is None:
        return pr.get('text') or ''
    cur = (pr.get('currency') or '').upper()
    price = f"{CURR_SYMBOL.get(cur, '')}{amt:.2f} {cur}".strip()
    word = CYCLE_WORD.get((pr.get('cycle') or '').lower(), '')
    return f'{price} / {word}' if word else price


def fmt_date(iso_date):
    """2025-04-15 -> 2025年04月15日。"""
    try:
        y, m, d = iso_date.split('-')
        return f'{y}年{m}月{d}日'
    except Exception:
        return iso_date or ''


def card_text(provider, product):
    merchant = product['merchant']
    meta = MERCHANT_META.get(merchant, {})
    pmeta = PRODUCT_META.get(product.get('id') or '', {})
    price = fmt_price(product)
    qty = product.get('stock_qty')
    stock = f'{qty} 可用' if isinstance(qty, int) else '有货'
    checked = fmt_ts(product.get('last_checked') or '')
    changed = fmt_ts(product.get('last_change') or '')
    when = ''
    if checked and changed:
        when = f'检测于 {checked} · 上次变化 {changed}'
    elif checked:
        when = f'检测于 {checked}'
    mname = product.get('merchant_name') or merchant
    if meta.get('alias'):
        mname += f" | {meta['alias']}"
    parts = [f'🚨 {provider} 补货', '',
             f'商家： {mname}']
    if meta.get('domain_date'):
        parts.append(f"时间： {fmt_date(meta['domain_date'])}")
    if meta.get('has_channel'):
        parts.append('频道： 存在独立频道')
    series = pmeta.get('series') or series_text(product)
    if series:
        parts.append(f'系列： {series}')
    parts.append(f"产品： {product['name']}")
    parts.append(f'库存： {stock}')
    parts.append(f'价格： {price}')
    detail = pmeta.get('detail')
    lines = list(detail) if detail else spec_lines(
        product.get('spec'), product.get('spec_text'))
    if pmeta.get('test_ip'):
        lines.append(f"测试IP：{pmeta['test_ip']}")
    if pmeta.get('route_note'):
        lines.append(pmeta['route_note'])
    if lines:
        parts.append('')
        parts.append('介绍：')
        parts.extend(lines)
    route = line_text(product) if merchant in ('dmit', 'zgovps') else ''
    if route:
        parts.append(f'线路： {route}')
    scope = meta.get('scope')
    if scope:
        parts.append('')
        parts.append('经营范围：')
        parts.extend(f'• {s}' for s in scope)
    if when:
        parts.append('')
        parts.append(f'🕐 {when}')
    return '\n'.join(parts)


def keyboard(url):
    return {'inline_keyboard': [[{'text': '🛒 去下单', 'url': url}]]}


def send_telegram(text, reply_markup=None, chat_id=CHAT_ID):
    if not chat_id:
        log('未设置收件人（NOTIFY_CHAT_ID / NOTIFY_GROUP_ID），跳过 Telegram 通知')
        return False
    try:
        token = TOKEN_FILE.read_text(encoding='utf-8').strip()
    except FileNotFoundError:
        log('未放 bot token，跳过 Telegram 通知')
        return False
    if not token:
        log('bot-token 文件是空的')
        return False
    payload = {'chat_id': chat_id, 'text': text, 'parse_mode': 'HTML',
               'disable_web_page_preview': True}
    if reply_markup:
        payload['reply_markup'] = reply_markup
    body = json.dumps(payload).encode('utf-8')
    req = urllib.request.Request(
        f'https://api.telegram.org/bot{token}/sendMessage',
        data=body, headers={'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            resp = json.loads(r.read().decode('utf-8'))
        if resp.get('ok'):
            log(f'Telegram 已发送到 {chat_id}')
            return True
        log(f'Telegram 返回错误 ({chat_id}): {resp}')
        return False
    except Exception as e:
        log(f'Telegram 发送失败 ({chat_id}): {e}')
        return False


def alert_all(text, reply_markup=None):
    ok_dm = send_telegram(text, reply_markup, chat_id=CHAT_ID)
    ok_group = send_telegram(text, reply_markup, chat_id=GROUP_CHAT_ID)
    return ok_dm, ok_group


def api_get(path, timeout=45):
    req = urllib.request.Request(API + path,
                                 headers={'User-Agent': 'stockping-notify/1.0'})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode('utf-8'))


def load_state():
    state = {'cursor': None, 'status': {}}
    if STATE_FILE.exists():
        try:
            loaded = json.loads(STATE_FILE.read_text(encoding='utf-8'))
            if isinstance(loaded, dict):
                if loaded.get('cursor') is not None:
                    state['cursor'] = loaded['cursor']
                if isinstance(loaded.get('status'), dict):
                    state['status'] = loaded['status']
        except Exception as e:
            log(f'读状态文件失败: {e}')
    return state


def save_state(state):
    BASE.mkdir(parents=True, exist_ok=True)
    STATE_FILE.write_text(json.dumps(state, ensure_ascii=False, indent=2),
                          encoding='utf-8')


def provider_name(product):
    return product.get('merchant_name') or product['merchant']


def init_cursor():
    """首次启动：从最新事件往后看，不补推历史。"""
    try:
        data = api_get('/v1/events?since=0', timeout=15)
        return data.get('next', 0)
    except Exception as e:
        log(f'启动时取事件游标失败: {e}，cursor 从 0 开始')
        return 0


def handle_event(state, event):
    pid = event.get('id')
    merchant = event.get('merchant') or ''
    if event.get('type') == 'sold_out':
        state['status'][pid] = 'sold_out'
        return
    if event.get('type') != 'restock':
        return
    watched = pid in WATCH_IDS
    # 先用事件自带的产品快照过一遍价钱：34 家里的贵货直接跳过，不浪费一次请求
    snapshot = event.get('product') or {}
    if (not watched and merchant not in CHEAP_SKIP_MERCHANTS
            and snapshot and not is_cheap(snapshot)):
        monthly, annual = price_numbers(snapshot)
        log(f'{pid}: 补货但不够便宜（月付 {monthly} / 年付等价 {annual}），跳过')
        state['status'][pid] = 'available'
        return
    # 补货：先跟 API 确认现在还有货
    try:
        product = api_get(f"/v1/products/{urllib.parse.quote(pid, safe='')}",
                          timeout=15)
    except Exception as e:
        log(f'{pid}: 确认库存失败 ({e})，跳过')
        return
    if not product or product.get('in_stock') is False:
        state['status'][pid] = 'sold_out'
        log(f'{pid}: 事件说补货但已售罄，跳过')
        return
    if watched:
        log(f'{pid}: 补货，推送')
        alert_all(card_text(provider_name(product), product),
                  keyboard(product.get('url')))
    elif merchant not in CHEAP_SKIP_MERCHANTS and is_cheap(product):
        log(f"{pid}: 便宜货补货，推送 ({product.get('merchant_name')})")
        alert_all(card_text(product.get('merchant_name') or merchant, product),
                  keyboard(product.get('url')))
    else:
        log(f'{pid}: 补货但不在关注范围，跳过')
    state['status'][pid] = 'available'


def run():
    state = load_state()
    if state.get('cursor') is None:
        state['cursor'] = init_cursor()
        save_state(state)
    log(f'实时推送启动：API {API}，cursor={state["cursor"]}，全部商家')
    while True:
        try:
            data = api_get(f"/v1/events?since={state['cursor']}&wait=30",
                           timeout=45)
        except Exception as e:
            log(f'长轮询失败: {e}，5 秒后重试')
            time.sleep(5)
            continue
        for ev in data.get('events') or []:
            try:
                handle_event(state, ev)
            except Exception as e:
                log(f"处理事件失败 {ev.get('seq')}: {e}")
            state['cursor'] = max(state['cursor'], ev.get('seq', 0))
        if data.get('next') is not None:
            state['cursor'] = max(state['cursor'], data['next'])
        if data.get('events'):
            save_state(state)


def test():
    """发三张测试卡片（DMIT + Zgo + 一家便宜货，本人 + 群），都走自建 API。"""
    samples = []
    for pid in ('dmit:253', 'zgovps:142', 'greencloud:1591'):
        try:
            samples.append(api_get(
                f"/v1/products/{urllib.parse.quote(pid, safe='')}",
                timeout=15))
        except Exception as e:
            log(f'取 {pid} 失败: {e}')
    if len(samples) < 3:
        samples.append(
            {'merchant': 'greencloud', 'merchant_name': 'GreenCloud',
             'name': 'EPYCLA-1', 'price': {'text': '$25/年'},
             'spec': {'cpu': 1, 'ram_mb': 2048, 'disk_gb': 25,
                      'disk_type': None, 'port_mbps': 10000,
                      'traffic_gb': 3072, 'traffic_unlimited': False},
             'line': 'premium-kvm-sale',
             'url': 'https://greencloudvps.com/billing/store/premium-kvm-sale/epycla-1',
             'last_checked': None, 'last_change': None})
    for p in samples:
        provider = (provider_name(p) if p['merchant'] in ('dmit', 'zgovps')
                    else (p.get('merchant_name') or p['merchant']))
        text = card_text(provider, p)
        text = text.replace('🚨 ', '✅ 实时推送已启动（测试卡片）\n🚨 ', 1)
        alert_all(text, keyboard(p.get('url')))
    log('测试卡片已发')


if __name__ == '__main__':
    if '--test' in sys.argv:
        test()
    else:
        run()
