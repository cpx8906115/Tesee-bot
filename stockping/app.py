#!/usr/bin/env python3
"""StockPing 最小版：42 家商家库存 API（自建，纯标准库，无需 pip）。

用法：
  python3 app.py            # 监听 127.0.0.1:8899，轮询 60 秒一轮
  STOCKPING_PORT=8899 STOCKPING_BASE=/opt/stockping python3 app.py

接口（和 StockPing 对齐的子集，全部 GET、不用 key、时间是北京时间）：
  GET /                                   说明页（纯文本）
  GET /v1/merchants                       商家列表、轮询频率、在线状态
  GET /v1/products?merchant=dmit&in_stock=1&status=sold_out&q=LA&format=text
  GET /v1/products/{id}                   单个产品，如 /v1/products/dmit:253
  GET /v1/events?since=0&wait=30          补货/售罄事件，长轮询（wait 最多 30 秒）
  GET /v1/stream?since=0                  SSE 实时推送

数据源：
  - DMIT：公开 StockPing API 上游优先（重点款编号/价格核对通过才用），
    上游不可用或核对失败时自动切 VPSMap 备用；购买链接始终换成
    用户自己的 AFF。VPSMap 每 10-15 分钟更新一次，只作备用。
  - ZgoCloud：官网 clients.zgovps.com 直接读（HTTP 200），按钮
    Out of stock! / Continue 即库存状态；特价页一起扫。
  - DediOne / FireVPS / SmartHost：官网 WHMCS 商店直读，
    产品框的 Out of Stock 文案即售罄；购买链接带用户 aff。
  - 其余 37 家：走公开 StockPing API（https://stockping.meowvps.com）
    做上游，每家一个请求按 merchant 拉产品，原样透传；上游挂了
    本轮就保留旧数据，DMIT/Zgo 不受影响。
  - DMIT 和其余上游商家另有上游 /v1/events 长轮询触发：事件一到就
    立即刷新对应商家，60 秒轮询保留作兜底对账；游标落盘，重启不重推
    历史。ZgoCloud 仍官网直读，不走上游事件。
  - 只有状态在 sold_out <-> 有货（available / in_stock）之间变化时才记事件；
    新发现的产品不记事件（last_change 为空，和 StockPing 一致）。
  - 购买链接带用户自己的 AFF：DMIT aff 30126，ZgoCloud affid 2177，
    GreenCloud aff 10585（追加 ?aff=10585 到产品链接上），
    NovixLink aff 779（追加 &aff=779 到 cart.php 链接上），
    DediOne aff 740、FireVPS aff 120、SmartHost aff 395。
    其余 35 家用上游给的原链接（没有 aff）。
"""
import calendar
import json
import os
import re
import sqlite3
import subprocess
import threading
import time
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

BASE = Path(os.environ.get('STOCKPING_BASE', '/opt/stockping'))
DB_PATH = BASE / 'stockping.db'
PORT = int(os.environ.get('STOCKPING_PORT', '8899'))
POLL_INTERVAL = int(os.environ.get('STOCKPING_POLL_INTERVAL', '60'))
HOST = '127.0.0.1'

# 用户自己的推广 ID
DMIT_AFF_ID = '30126'
ZGO_AFF_ID = '2177'
# 上游 37 家里已有 aff 的商家：产品链接后追加该参数
AFF_PARAMS = {'greencloud': 'aff=10585',  # GreenCloud，2026-12-02 Jay 给的链接
              'novix': 'aff=779'}  # NovixLink，2026-12-02 Jay 给的链接


def dmit_buy_url(pid):
    return (f'https://www.dmit.io/aff.php?aff={DMIT_AFF_ID}'
            f'&pid={pid}&billingcycle=monthly')


def zgo_buy_url(line):
    return f'{ZGO_BASE}/index.php?/cart/{line}/&affid={ZGO_AFF_ID}'

UA = {'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 '
                   '(KHTML, like Gecko) Chrome/120 Safari/537.36'}

# 商家配置：轮询间隔（秒）、源站自身延迟（秒）
MERCHANTS = [
    {'id': 'dmit', 'name': 'DMIT', 'poll_interval_s': POLL_INTERVAL,
     'source_delay_s': 0, 'source': 'StockPing 上游（VPSMap 备用）'},
    {'id': 'zgovps', 'name': 'ZgoCloud', 'poll_interval_s': POLL_INTERVAL,
     'source_delay_s': 0, 'source': '官网直读'},
    {'id': 'dedione', 'name': 'DediOne', 'poll_interval_s': POLL_INTERVAL,
     'source_delay_s': 0, 'source': '官网直读'},
    {'id': 'firevps', 'name': 'FireVPS', 'poll_interval_s': POLL_INTERVAL,
     'source_delay_s': 0, 'source': '官网直读'},
    {'id': 'smarthost', 'name': 'SmartHost', 'poll_interval_s': POLL_INTERVAL,
     'source_delay_s': 0, 'source': '官网直读'},
]

# 其余 37 家走公开 StockPing 做上游（id, 显示名）
SP_MERCHANTS = [
    ('aaitr', 'Aaitr'), ('akko', 'AkkoCloud'), ('aethercloud', 'AetherCloud'),
    ('attvps', 'ATTVPS'), ('backwaves', 'Backwaves'),
    ('blossom', 'Blossom Host'), ('bugpw', 'BUG NET'), ('bocchi', 'Bocchi'),
    ('bwh', 'BandwagonHost'), ('cloudsilk', 'CloudSilk'),
    ('clouds666', '666Clouds'), ('datawave', 'Datawave'),
    ('flawless', 'FlawlessNode'), ('gomami', 'Gomami'),
    ('greencloud', 'GreenCloud'), ('highend', 'HighEndNetwork'),
    ('lowendrack', 'LowEndRack'), ('moonvm', 'MoonVM'), ('neburst', 'Neburst'),
    ('novix', 'NovixLink'), ('panstar', 'Panstar'), ('ppf', 'PPFlight'),
    ('qqpw', 'qq.pw'), ('resiux', 'ResiUX'),
    ('salty', 'SaltyFish'), ('sanet', 'SA.net'), ('sixtynet', 'SixtyNet'),
    ('tcscloud', 'TCSCloud'), ('usvps24', 'USVPS24'), ('vmiss', 'VMISS'),
    ('vps', 'V.PS'), ('vpstaxi', 'VPS.Taxi'), ('yunyoo', 'Yunyoo'),
    # 2026-12-02 上午新增（StockPing 从 36 家扩到 40 家）
    ('bytevirt', 'ByteVirt'), ('radonet', 'Radonet'),
    ('zouter', 'Zouter'), ('zoro', 'ZoroCloud'),
]
SP_UPSTREAM = os.environ.get('STOCKPING_UPSTREAM',
                             'https://stockping.meowvps.com')
# 上游事件触发覆盖 DMIT + 37 家上游商家；ZgoCloud 官网直读，不在此列。
UPSTREAM_EVENT_MERCHANTS = ['dmit'] + [mid for mid, _ in SP_MERCHANTS]
UPSTREAM_EVENT_MIN_REFRESH_S = 5
MERCHANTS.extend(
    {'id': mid, 'name': name, 'poll_interval_s': POLL_INTERVAL,
     'source_delay_s': 0, 'source': 'StockPing 上游'}
    for mid, name in SP_MERCHANTS)

# ---- 已核实过的产品（价格/配置以官网实测为准，其他产品只取抓到的字段）----
# DMIT pid -> (套餐名, 线路, 月付价, 规格字典, 规格文本)
DMIT_KNOWN = {
    253: ('LAX.AS3.Pro.TINY', 'Premium CN2 GIA', 11.9,
          {'cpu': 1, 'ram_mb': 2048, 'disk_gb': 20, 'disk_type': 'SSD',
           'port_mbps': 2000, 'traffic_gb': 1536, 'traffic_unlimited': False},
          '1C2G20GB 2Gbps@1.5TB/月'),
    259: ('LAX.AS3.EB.TINY', 'Eyeball 9929/CMIN2', 11.9,
          {'cpu': 1, 'ram_mb': 2048, 'disk_gb': 20, 'disk_type': 'SSD',
           'port_mbps': 2000, 'traffic_gb': 1536, 'traffic_unlimited': False},
          '1C2G20GB 2Gbps@1.5TB/月'),
    254: ('LAX.AS3.Pro.Pocket', 'Premium CN2 GIA', 17.9,
          {'cpu': 2, 'ram_mb': 2048, 'disk_gb': 40, 'disk_type': 'SSD',
           'port_mbps': 4000, 'traffic_gb': 3072, 'traffic_unlimited': False},
          '2C2G40GB 4Gbps@3TB/月'),
    260: ('LAX.AS3.EB.Pocket', 'Eyeball 9929/CMIN2', 17.9,
          {'cpu': 2, 'ram_mb': 2048, 'disk_gb': 40, 'disk_type': 'SSD',
           'port_mbps': 4000, 'traffic_gb': 3072, 'traffic_unlimited': False},
          '2C2G40GB 4Gbps@3TB/月'),
}
# ZgoCloud pid -> (套餐名, 产品线, 季付价/年付价, 规格字典, 规格文本)
ZGO_KNOWN = {
    142: ('LA AMD Optimised Starter', 'los-angeles-amd-optimised-vps',
          20, 72,
          {'cpu': 1, 'ram_mb': 1024, 'disk_gb': 10, 'disk_type': 'NVMe',
           'port_mbps': 200, 'traffic_gb': 500, 'traffic_unlimited': False},
          '1C1G10GB NVMe 200Mbps@500GB/月'),
    143: ('LA AMD Optimised Standard', 'los-angeles-amd-optimised-vps',
          38, 132,
          {'cpu': 2, 'ram_mb': 2048, 'disk_gb': 20, 'disk_type': 'NVMe',
           'port_mbps': 200, 'traffic_gb': 1024, 'traffic_unlimited': False},
          '2C2G20GB NVMe 200Mbps@1TB/月'),
    68: ('LA AMD VPS Starter', 'los-angeles-amd-intel-vps',
         20, 72,
         {'cpu': 1, 'ram_mb': 2048, 'disk_gb': 30, 'disk_type': 'NVMe',
          'port_mbps': 300, 'traffic_gb': 1024, 'traffic_unlimited': False},
         '1C2G30GB NVMe 300Mbps@1TB/月'),
    134: ('LA AMD Optimised VPS - Specials - Starter', 'special-offer',
          None, 58,
          {'cpu': 1, 'ram_mb': 1024, 'disk_gb': 10, 'disk_type': 'NVMe',
           'port_mbps': 200, 'traffic_gb': 500, 'traffic_unlimited': False},
          '1C1G10GB NVMe 200Mbps@500GB/月'),
    136: ('LA AMD Optimised VPS - Specials - Standard', 'special-offer',
          None, 108,
          {'cpu': 2, 'ram_mb': 2048, 'disk_gb': 20, 'disk_type': 'NVMe',
           'port_mbps': 200, 'traffic_gb': 1024, 'traffic_unlimited': False},
          '2C2G20GB NVMe 200Mbps@1TB/月'),
}

DMIT_URLS = [
    'https://vpsmap.net/en/?provider=dmit&sort=stock_desc',
    'https://vpsmap.net/en/?provider=dmit&sort=stock_desc&page=2',
]
ZGO_BASE = 'https://clients.zgovps.com'
ZGO_GROUP_URLS = [
    (ZGO_BASE + '/index.php?/cart/los-angeles-amd-optimised-vps/',
     'los-angeles-amd-optimised-vps'),
    (ZGO_BASE + '/index.php?/cart/los-angeles-amd-intel-vps/',
     'los-angeles-amd-intel-vps'),
]
ZGO_SPECIALS_URL = ZGO_BASE + '/index.php?/cart/special-offer/'


def log(msg):
    print(time.strftime('%Y-%m-%d %H:%M:%S'), msg, flush=True)


def cst_iso(ts=None):
    """时间戳 -> 北京时间 ISO 8601，如 2026-12-02T07:44:00+08:00。"""
    if ts is None:
        ts = time.time()
    return time.strftime('%Y-%m-%dT%H:%M:%S+08:00', time.gmtime(ts + 8 * 3600))


def fetch(url):
    for attempt in (1, 2):
        try:
            req = urllib.request.Request(url, headers=UA)
            with urllib.request.urlopen(req, timeout=30) as r:
                return r.read().decode('utf-8', 'ignore')
        except Exception as e:
            log(f'fetch {url} 失败 (attempt {attempt}): {e}')
            time.sleep(5)
    return None


def fetch_json(url, timeout=45):
    """单次 JSON 请求（长轮询用，不重试、不睡，避免拖住事件线程）。"""
    try:
        req = urllib.request.Request(url, headers=UA)
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read().decode('utf-8', 'ignore'))
    except Exception as e:
        log(f'fetch_json {url} 失败: {e}')
        return None


def parse_vpsmap(html):
    """VPSMap DMIT 列表页 -> [{name, pid, status, spec, spec_text, price}]。

    行里的 "DMIT · #253" 就是 DMIT 官方 pid；行里还有 CPU/RAM、
    硬盘/流量、目录价（注意：目录价可能滞后，如 TINY 标 $10.90，
    官网现价 $11.90，已核实过的 4 款用 DMIT_KNOWN 的现价覆盖）。
    """
    out = []
    for row in re.findall(r'<tr data-plan-id="\d+">(.*?)</tr>', html, re.S):
        m = re.search(r'class="plan-name"[^>]*>([^<]+)</a>', row)
        if not m:
            continue
        name = m.group(1).strip()
        num = re.search(r'DMIT · #(\d+)', row)
        pid = int(num.group(1)) if num else None
        text = re.sub(r'\s+', ' ', re.sub(r'<[^>]+>', ' ', row)).lower()
        if 'sold out' in text:
            status = 'sold_out'
        elif 'available' in text or 'in stock' in text:
            status = 'available'
        else:
            status = 'unknown'
        cpu = re.search(r'(\d+)\s*vCPU', row)
        ram = re.search(r'([\d.]+)\s*GB RAM', row)
        disk = re.search(r'(\d+)\s*GB\s*(SSD|NVMe|HDD)', row)
        traf = re.search(r'([\d,]+)\s*GB / month', row)
        spec = None
        if cpu or ram or disk or traf:
            spec = {
                'cpu': int(cpu.group(1)) if cpu else None,
                'ram_mb': int(float(ram.group(1)) * 1024) if ram else None,
                'disk_gb': int(disk.group(1)) if disk else None,
                'disk_type': disk.group(2) if disk else None,
                'port_mbps': None,
                'traffic_gb': (int(traf.group(1).replace(',', ''))
                               if traf else None),
                'traffic_unlimited': False,
            }
        price_m = re.search(r'\$([\d.]+)\s*<small>/ month</small>', row)
        price = float(price_m.group(1)) if price_m else None
        out.append({'name': name, 'pid': pid, 'status': status,
                    'spec': spec, 'price': price})
    return out


def parse_zgo_group(html):
    """ZgoCloud 产品组页：{pid: (套餐名, 状态, 年付价)}。"""
    out = {}
    for f in re.findall(r'<form[^>]*>(.*?)</form>', html, re.S):
        idm = re.search(r'name="id"[^>]*value="(\d+)"', f)
        if not idm:
            continue
        pid = int(idm.group(1))
        name_m = re.search(r'<strong[^>]*>([^<]+)</strong>', f)
        name = name_m.group(1).strip() if name_m else f'pid-{pid}'
        btn_m = re.search(r'<button[^>]*>([^<]*)</button>', f)
        btn = btn_m.group(1).strip() if btn_m else ''
        if 'disabled' in f or 'out of stock' in btn.lower():
            status = 'sold_out'
        elif btn.lower() == 'continue':
            status = 'available'
        else:
            status = 'unknown'
        annual = None
        for opt in re.findall(r'<option[^>]*>([^<]+)</option>', f):
            am = re.search(r'\$([\d.]+)\s*USD\s*Annually', opt)
            if am:
                annual = float(am.group(1))
        out[pid] = (name, status, annual)
    return out


# ---------------- 抓取：归一化成 StockPing 形状的产品 ----------------

def spec_text_of(spec):
    """规格字典 -> '1C2G20GB 2Gbps@1.5TB/月' 这样的文本（缺字段就跳过）。"""
    if not spec:
        return None
    cpu = spec.get('cpu')
    ram_mb = spec.get('ram_mb')
    disk_gb = spec.get('disk_gb')
    dtype = spec.get('disk_type') or ''
    port = spec.get('port_mbps')
    traf = spec.get('traffic_gb')
    parts = []
    if cpu:
        parts.append(f'{cpu}C')
    if isinstance(ram_mb, int):
        parts.append(f'{ram_mb // 1024}G' if ram_mb >= 1024 else f'{ram_mb}MB')
    if disk_gb:
        parts.append(f'{disk_gb}GB {dtype}'.strip())
    head = ''.join(parts)
    tail = []
    if isinstance(port, int):
        tail.append(f'{port // 1000}Gbps' if port >= 1000 else f'{port}Mbps')
    if spec.get('traffic_unlimited'):
        tail.append('流量不限')
    elif isinstance(traf, int):
        tb = round(traf / 1024, 2)
        tail.append(f'{tb:g}TB/月' if traf >= 1024 else f'{traf}GB/月')
    if head and tail:
        return f'{head} {"@".join(tail)}'
    return head or None


def fetch_dmit_vpsmap_products():
    """VPSMap -> DMIT 产品列表（备用源），失败返回 None。"""
    rows = []
    for url in DMIT_URLS:
        html = fetch(url)
        if html is None:
            return None
        rows.extend(parse_vpsmap(html))
    products = []
    seen = set()
    for r in rows:
        name = r['name']
        if name in seen:
            continue
        seen.add(name)
        pid = r['pid']
        if pid in DMIT_KNOWN:
            kname, line, monthly, spec, stext = DMIT_KNOWN[pid]
            price = {'amount': monthly, 'currency': 'USD',
                     'cycle': 'month', 'text': f'${monthly:g}/月'}
            spec, spec_text = spec, stext
            url = dmit_buy_url(pid)
            pid_out = pid
        else:
            line, price = None, None
            if r['price'] is not None:
                price = {'amount': r['price'], 'currency': 'USD',
                         'cycle': 'month', 'text': f"${r['price']:g}/月"}
            spec = r['spec']
            spec_text = spec_text_of(spec)
            url = dmit_buy_url(pid) if pid else None
            pid_out = pid if pid else name.lower().replace('.', '-')
        products.append({
            'id': f'dmit:{pid_out}', 'merchant': 'dmit',
            'merchant_name': 'DMIT', 'line': line, 'name': name,
            'status': r['status'],
            'in_stock': True if r['status'] == 'available' else
                        (False if r['status'] == 'sold_out' else None),
            'stock_qty': None, 'spec': spec, 'spec_text': spec_text,
            'price': price, 'url': url, '_source': 'vpsmap'})
    return products


def fetch_zgo_products():
    """ZgoCloud 官网 -> 产品列表（StockPing 形状），失败返回 None。"""
    found = {}
    for url, line in ZGO_GROUP_URLS:
        html = fetch(url)
        if html is None:
            return None
        for pid, (name, status, annual) in parse_zgo_group(html).items():
            found[pid] = (name, status, annual, line)
    html = fetch(ZGO_SPECIALS_URL)
    if html is None:
        return None
    for pid, (name, status, annual) in parse_zgo_group(html).items():
        found[pid] = (name, status, annual, 'special-offer')
    products = []
    for pid, (name, status, annual, line) in sorted(found.items()):
        if pid in ZGO_KNOWN:
            kname, kline, quarterly, yearly, spec, stext = ZGO_KNOWN[pid]
            if quarterly is not None:
                price = {'amount': quarterly, 'currency': 'USD',
                         'cycle': 'quarter', 'text': f'${quarterly:g}/季'}
            else:
                price = {'amount': yearly, 'currency': 'USD',
                         'cycle': 'year', 'text': f'${yearly:g}/年'}
            spec, spec_text = spec, stext
            name = kname
        else:
            price = None
            if annual is not None:
                price = {'amount': annual, 'currency': 'USD',
                         'cycle': 'year', 'text': f'${annual:g}/年'}
            spec, spec_text = None, None
        products.append({
            'id': f'zgovps:{pid}', 'merchant': 'zgovps',
            'merchant_name': 'ZgoCloud', 'line': line, 'name': name,
            'status': status,
            'in_stock': True if status == 'available' else
                        (False if status == 'sold_out' else None),
            'stock_qty': None, 'spec': spec, 'spec_text': spec_text,
            'price': price,
            'url': zgo_buy_url(line)})
    return products


# ---- WHMCS 商店直读（DediOne / FireVPS / SmartHost）----
WHMCS_STORES = {
    'dedione': ('DediOne', 'https://dedione.com', '740'),
    'firevps': ('FireVPS', 'https://clients.firevps.net', '120'),
    'smarthost': ('SmartHost', 'https://www.smarthost.net', '395'),
}


def _strip_tags(html):
    text = re.sub(r'<[^>]+>', ' ', html)
    return re.sub(r'\s+', ' ', text).strip()


def parse_whmcs_group(html, mid, mname, base, aff, line):
    """WHMCS 产品组页 -> 产品列表；产品框 id=productNNN。"""
    products = []
    parts = re.split(r'id="product(\d+)"', html)
    # parts: [前置, pid, 内容, pid, 内容, ...]
    for i in range(1, len(parts) - 1, 2):
        pid, chunk = parts[i], parts[i + 1][:6000]
        name_m = (re.search(r'<h3[^>]*>(.*?)</h3>', chunk, re.S)
                  or re.search(r'id="product\d+-name"[^>]*>(.*?)</span>',
                               chunk, re.S))
        if not name_m:
            continue
        name = _strip_tags(name_m.group(1))
        if not name:
            continue
        price = None
        price_m = re.search(r'\$([\d,]+(?:\.\d{2})?)', chunk)
        if price_m:
            amount = float(price_m.group(1).replace(',', ''))
            tail = _strip_tags(chunk[price_m.end():price_m.end() + 300]).lower()
            if 'annually' in tail or '/year' in tail or 'per year' in tail:
                cycle, cyc_text = 'year', '年'
            elif 'quarterly' in tail:
                cycle, cyc_text = 'quarter', '季'
            elif 'semi-annually' in tail or 'semiannually' in tail:
                cycle, cyc_text = 'half_year', '半年'
            elif 'biennially' in tail:
                cycle, cyc_text = 'two_year', '两年'
            elif 'triennially' in tail:
                cycle, cyc_text = 'three_year', '三年'
            else:
                cycle, cyc_text = 'month', '月'
            price = {'amount': amount, 'currency': 'USD', 'cycle': cycle,
                     'text': f'${amount:g}/{cyc_text}'}
        sold_out = bool(re.search(r'out of stock|sold out', chunk, re.I))
        products.append({
            'id': f'{mid}:{pid}', 'merchant': mid,
            'merchant_name': mname, 'line': line, 'name': name,
            'status': 'sold_out' if sold_out else 'available',
            'in_stock': not sold_out,
            'stock_qty': None, 'spec': None, 'spec_text': None,
            'price': price,
            'url': f'{base}/cart.php?a=add&pid={pid}&aff={aff}'})
    return products


def fetch_curl(url):
    """curl 拉取：SmartHost 对 urllib 的 TLS 指纹挂连接，curl 正常。"""
    try:
        r = subprocess.run(['curl', '-sL', '--max-time', '20', '-A',
                            UA['User-Agent'], url],
                           capture_output=True, timeout=30)
        text = r.stdout.decode('utf-8', 'ignore')
        return text or None
    except Exception as e:
        log(f'curl {url} 失败: {e}')
        return None


def fetch_whmcs_products(mid):
    """官网 WHMCS 商店 -> 产品列表，失败返回 None（保留旧数据）。"""
    mname, base, aff = WHMCS_STORES[mid]
    # SmartHost 的 /store 重写坏了（Apache 404），走 index.php?rp=/store
    html = fetch_curl(f'{base}/store')
    rp = ''
    if html is None or 'Critical Error' in html or 'store/' not in html:
        html = fetch_curl(f'{base}/index.php?rp=/store')
        rp = '/index.php?rp='
    if html is None or 'Critical Error' in html:
        return None
    groups = []
    for slug in re.findall(r'store/([a-z0-9][a-z0-9-]*)', html):
        if slug not in groups:
            groups.append(slug)
    if not groups:
        return None
    found = {}
    for slug in groups[:20]:
        page = fetch_curl(f'{base}{rp}/store/{slug}')
        if page is None or 'Critical Error' in page:
            continue
        for p in parse_whmcs_group(page, mid, mname, base, aff, slug):
            found[p['id']] = p
    return list(found.values()) or None


FETCHERS = {'dmit': fetch_dmit_vpsmap_products,
            'zgovps': fetch_zgo_products,
            'dedione': lambda: fetch_whmcs_products('dedione'),
            'firevps': lambda: fetch_whmcs_products('firevps'),
            'smarthost': lambda: fetch_whmcs_products('smarthost')}


def fetch_stockping_products(mid):
    """公开 StockPing 上游 -> 该商家的产品列表，原样透传；失败返回 None。"""
    text = fetch(f'{SP_UPSTREAM}/v1/products?merchant={mid}')
    if text is None:
        return None
    try:
        data = json.loads(text)
    except Exception as e:
        log(f'{mid} 上游 JSON 解析失败: {e}')
        return None
    out = []
    for p in data.get('products', []):
        url = p.get('url')
        aff = AFF_PARAMS.get(p['merchant'])
        if aff and url:
            sep = '&' if '?' in url else '?'
            url = f'{url}{sep}{aff}'
        out.append({
            'id': p['id'], 'merchant': p['merchant'],
            'merchant_name': p.get('merchant_name') or p['merchant'],
            'line': p.get('line'), 'name': p['name'],
            'status': p.get('status', 'unknown'),
            'in_stock': p.get('in_stock'),
            'stock_qty': p.get('stock_qty'),
            'spec': p.get('spec'), 'spec_text': p.get('spec_text'),
            'price': p.get('price'), 'url': url})
    return out


for _mid, _name in SP_MERCHANTS:
    FETCHERS[_mid] = (lambda m: (lambda: fetch_stockping_products(m)))(_mid)


def normalize_dmit_upstream(products):
    """校验并归一化上游 DMIT 数据；重点款对不上就返回 None 走备用源。"""
    if not products:
        return None
    by_id = {p.get('id'): p for p in products}
    for pid, (kname, _line, monthly, _spec, _stext) in DMIT_KNOWN.items():
        p = by_id.get(f'dmit:{pid}')
        price = (p or {}).get('price') or {}
        if (not p or p.get('name') != kname
                or p.get('status') not in ('sold_out', 'in_stock',
                                           'available', 'preorder',
                                           'unknown')
                or price.get('amount') != monthly
                or price.get('currency') != 'USD'
                or price.get('cycle') != 'month'):
            log(f'dmit 上游重点款 dmit:{pid} 核对失败，切 VPSMap 备用')
            return None
    out = []
    for p in products:
        try:
            pid = int(str(p['id']).split(':', 1)[1])
        except Exception:
            log(f"dmit 上游产品编号异常 {p.get('id')}，切 VPSMap 备用")
            return None
        q = dict(p)
        q['merchant'] = 'dmit'
        q['merchant_name'] = 'DMIT'
        q['url'] = dmit_buy_url(pid)
        q['_source'] = 'upstream'
        if pid in DMIT_KNOWN:
            kname, line, monthly, spec, stext = DMIT_KNOWN[pid]
            q['name'] = kname
            q['line'] = line
            q['price'] = {'amount': monthly, 'currency': 'USD',
                          'cycle': 'month', 'text': f'${monthly:g}/月'}
            q['spec'] = spec
            q['spec_text'] = stext
        out.append(q)
    return out


def fetch_dmit_products():
    """DMIT 上游优先；上游不可用或重点款核对失败时切 VPSMap 备用。"""
    upstream = normalize_dmit_upstream(fetch_stockping_products('dmit'))
    if upstream:
        return upstream
    log('dmit 上游不可用，本轮使用 VPSMap 备用源')
    return fetch_dmit_vpsmap_products()


FETCHERS['dmit'] = fetch_dmit_products


# ---------------- SQLite：产品表 + 事件表 ----------------

DB_LOCK = threading.Lock()
_conn = None


def db():
    global _conn
    if _conn is None:
        BASE.mkdir(parents=True, exist_ok=True)
        _conn = sqlite3.connect(DB_PATH, check_same_thread=False)
        _conn.row_factory = sqlite3.Row
        _conn.execute('''CREATE TABLE IF NOT EXISTS products(
            id TEXT PRIMARY KEY, merchant TEXT, merchant_name TEXT,
            line TEXT, name TEXT, status TEXT, in_stock INTEGER,
            stock_qty INTEGER, spec TEXT, spec_text TEXT, price TEXT,
            price_text TEXT, url TEXT, last_change TEXT, last_checked TEXT)''')
        _conn.execute('''CREATE TABLE IF NOT EXISTS events(
            seq INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT,
            type TEXT, product_id TEXT)''')
        _conn.execute('''CREATE TABLE IF NOT EXISTS meta(
            key TEXT PRIMARY KEY, value TEXT)''')
        _conn.commit()
    return _conn


def product_to_row(p, last_change, last_checked):
    return {
        'id': p['id'], 'merchant': p['merchant'],
        'merchant_name': p['merchant_name'], 'line': p.get('line'),
        'name': p['name'], 'status': p['status'],
        'in_stock': p['in_stock'],
        'stock_qty': p.get('stock_qty'),
        'spec': json.dumps(p['spec'], ensure_ascii=False)
                if p.get('spec') else None,
        'spec_text': p.get('spec_text'),
        'price': json.dumps(p['price'], ensure_ascii=False)
                 if p.get('price') else None,
        'price_text': (p['price'] or {}).get('text') if p.get('price') else None,
        'url': p.get('url'), 'last_change': last_change,
        'last_checked': last_checked,
    }


def row_to_product(row):
    return {
        'id': row['id'], 'merchant': row['merchant'],
        'merchant_name': row['merchant_name'], 'line': row['line'],
        'name': row['name'], 'status': row['status'],
        'in_stock': (None if row['in_stock'] is None
                     else bool(row['in_stock'])),
        'stock_qty': row['stock_qty'],
        'spec': json.loads(row['spec']) if row['spec'] else None,
        'spec_text': row['spec_text'],
        'price': json.loads(row['price']) if row['price'] else None,
        'url': row['url'], 'last_change': row['last_change'],
        'last_checked': row['last_checked'],
    }


def upsert_products(products, now):
    """写入一轮抓取结果；状态变化记事件。返回 (新增数, 事件数)。"""
    conn = db()
    added, events = 0, 0
    with DB_LOCK:
        for p in products:
            cur = conn.execute('SELECT status FROM products WHERE id=?',
                               (p['id'],)).fetchone()
            if cur is None:
                row = product_to_row(p, None, now)
                conn.execute('''INSERT INTO products VALUES
                    (:id, :merchant, :merchant_name, :line, :name, :status,
                     :in_stock, :stock_qty, :spec, :spec_text, :price,
                     :price_text, :url, :last_change, :last_checked)''', row)
                added += 1
                continue
            old = cur['status']
            new = p['status']
            # VPSMap 是延迟备用源：它说售罄、而当前状态有货时，多半是
            # 旧数据。保留有货状态，避免上游恢复后同一补货重复提醒。
            if (p.get('merchant') == 'dmit'
                    and p.get('_source') == 'vpsmap'
                    and old in ('available', 'in_stock')
                    and new == 'sold_out'):
                p = dict(p)
                p['status'] = old
                p['in_stock'] = True
                new = old
            last_change = None
            cur2 = conn.execute(
                'SELECT last_change FROM products WHERE id=?',
                (p['id'],)).fetchone()
            if cur2:
                last_change = cur2['last_change']
            # 原生抓取（DMIT/Zgo）有货写 available，上游透传写 in_stock，
            # 两者都算有货；只认 available 会漏掉上游 37 家的全部补货事件
            in_stock_states = ('available', 'in_stock')
            if ((old == 'sold_out' and new in in_stock_states)
                    or (old in in_stock_states and new == 'sold_out')):
                etype = 'restock' if new in in_stock_states else 'sold_out'
                conn.execute(
                    'INSERT INTO events (ts, type, product_id) VALUES (?, ?, ?)',
                    (now, etype, p['id']))
                last_change = now
                events += 1
            row = product_to_row(p, last_change, now)
            conn.execute('''UPDATE products SET merchant=:merchant,
                merchant_name=:merchant_name, line=:line, name=:name,
                status=:status, in_stock=:in_stock, stock_qty=:stock_qty,
                spec=:spec, spec_text=:spec_text, price=:price,
                price_text=:price_text, url=:url,
                last_change=:last_change, last_checked=:last_checked
                WHERE id=:id''', row)
        conn.commit()
    return added, events


def set_meta(key, value):
    with DB_LOCK:
        db().execute('INSERT OR REPLACE INTO meta VALUES (?, ?)',
                     (key, value))
        db().commit()


def get_meta(key):
    with DB_LOCK:
        row = db().execute('SELECT value FROM meta WHERE key=?',
                           (key,)).fetchone()
    return row['value'] if row else None


def list_products(filters):
    """按过滤条件查产品：merchant/line/status/in_stock/q。"""
    sql = 'SELECT * FROM products WHERE 1=1'
    args = []
    if filters.get('merchant'):
        ms = [m.strip() for m in filters['merchant'].split(',') if m.strip()]
        sql += ' AND merchant IN (%s)' % ','.join('?' * len(ms))
        args.extend(ms)
    if filters.get('line'):
        sql += ' AND line=?'
        args.append(filters['line'])
    if filters.get('status'):
        sql += ' AND status=?'
        args.append(filters['status'])
    if filters.get('in_stock') == '1':
        sql += ' AND in_stock=1'
    if filters.get('q'):
        q = '%' + filters['q'].lower() + '%'
        sql += (' AND (LOWER(merchant_name) LIKE ? OR LOWER(name) LIKE ?'
                ' OR LOWER(COALESCE(line, "")) LIKE ?'
                ' OR LOWER(COALESCE(spec_text, "")) LIKE ?)')
        args.extend([q, q, q, q])
    sql += ' ORDER BY merchant, name'
    with DB_LOCK:
        rows = db().execute(sql, args).fetchall()
    return [row_to_product(r) for r in rows]


def get_product(pid):
    with DB_LOCK:
        row = db().execute('SELECT * FROM products WHERE id=?',
                           (pid,)).fetchone()
    return row_to_product(row) if row else None


def get_events(since):
    with DB_LOCK:
        rows = db().execute(
            'SELECT seq, ts, type, product_id FROM events'
            ' WHERE seq > ? ORDER BY seq ASC LIMIT 100',
            (since,)).fetchall()
        max_row = db().execute('SELECT MAX(seq) AS m FROM events').fetchone()
    events = []
    for r in rows:
        p = get_product(r['product_id'])
        events.append({'seq': r['seq'], 'ts': r['ts'], 'type': r['type'],
                       'id': r['product_id'],
                       'merchant': p['merchant'] if p else None,
                       'product': p})
    nxt = max_row['m'] if max_row and max_row['m'] is not None else since
    return events, nxt


# ---------------- 轮询 + 上游事件触发 ----------------

# 同一商家串行刷新：事件触发和 60 秒轮询不能并发抓同一家，
# 否则慢的那轮旧数据可能覆盖新状态，制造假售罄/重复补货。
MERCHANT_LOCKS = {m['id']: threading.Lock() for m in MERCHANTS}


def refresh_merchant(mid, reason='poll'):
    """抓一家并写入；成功返回 True。reason 只用于日志。"""
    with MERCHANT_LOCKS[mid]:
        now = cst_iso()
        try:
            products = FETCHERS[mid]()
        except Exception as e:
            log(f'{mid} 抓取异常: {e}')
            products = None
        if products is None:
            log(f'{mid} 本轮抓取失败，保留旧数据')
            return False
        added, events = upsert_products(products, now)
        set_meta(f'last_checked:{mid}', now)
        set_meta(f'last_poll_ok:{mid}', now)
        source = products[0].get('_source') if products else None
        if source:
            set_meta(f'source:{mid}', source)
        log(f'{mid}: {len(products)} 款，新增 {added}，事件 {events}'
            + (f'，源 {source}' if source else '')
            + ('（上游事件触发）' if reason == 'upstream-event' else ''))
        return True


def poll_once():
    for m in MERCHANTS:
        refresh_merchant(m['id'])


def poll_loop():
    while True:
        try:
            poll_once()
        except Exception as e:
            log(f'轮询异常: {e}')
        time.sleep(POLL_INTERVAL)


def upstream_event_merchants(data):
    """一批上游事件 -> 需要刷新的商家集合（只认已接入的上游商家）。"""
    allowed = set(UPSTREAM_EVENT_MERCHANTS)
    out = set()
    for ev in (data or {}).get('events') or []:
        mid = ev.get('merchant')
        if not mid and isinstance(ev.get('product'), dict):
            mid = ev['product'].get('merchant')
        if not mid and ev.get('id'):
            mid = str(ev['id']).split(':', 1)[0]
        if mid in allowed:
            out.add(mid)
    return out


def upstream_event_loop():
    """长轮询上游事件，触发对应商家立即刷新；60 秒轮询仍作兜底。

    游标存 meta：首次运行取上游最新 seq（不重推历史）；之后先刷新、
    再落盘游标，崩溃重放只会多刷一次，状态机去重不会重复提醒。
    同一家 5 秒内多次事件合并成一次刷新，避免抖动商家刷爆上游。
    """
    merchant_filter = ','.join(UPSTREAM_EVENT_MERCHANTS)
    cursor = None
    saved_cursor = None
    pending = set()
    last_refresh = {}
    while True:
        try:
            if cursor is None:
                raw = get_meta('upstream_event_cursor')
                if raw is not None:
                    cursor = int(raw)
                else:
                    data = fetch_json(f'{SP_UPSTREAM}/v1/events?limit=1',
                                      timeout=30)
                    if not data or data.get('next') is None:
                        time.sleep(5)
                        continue
                    cursor = int(data['next'])
                    set_meta('upstream_event_cursor', str(cursor))
                saved_cursor = cursor
                log(f'上游事件长轮询启动，cursor={cursor}')
            now = time.monotonic()
            due = {mid for mid in pending
                   if now - last_refresh.get(mid, 0)
                   >= UPSTREAM_EVENT_MIN_REFRESH_S}
            for mid in sorted(due):
                refresh_merchant(mid, reason='upstream-event')
                last_refresh[mid] = time.monotonic()
                pending.discard(mid)
            if not pending and cursor != saved_cursor:
                set_meta('upstream_event_cursor', str(cursor))
                saved_cursor = cursor
            if pending:
                wait = max(1, min(30, int(min(
                    last_refresh.get(mid, 0)
                    + UPSTREAM_EVENT_MIN_REFRESH_S - time.monotonic()
                    for mid in pending)) + 1))
            else:
                wait = 30
            url = (f'{SP_UPSTREAM}/v1/events?since={cursor}&wait={wait}'
                   f'&limit=1000&merchant={merchant_filter}')
            data = fetch_json(url, timeout=wait + 15)
            if data is None:
                time.sleep(3)
                continue
            if data.get('next') is not None:
                cursor = max(cursor, int(data['next']))
            pending |= upstream_event_merchants(data)
        except Exception as e:
            log(f'上游事件长轮询异常: {e}')
            time.sleep(3)


# ---------------- HTTP API ----------------

USAGE = """StockPing 最小版 —— 42 家商家库存 API（自建）
免费，无需 key，全部是 GET，返回 JSON（UTF-8）；时间是北京时间（+08:00）

  GET /v1/merchants
      商家、产品线、刷新频率
  GET /v1/products?merchant=dmit&in_stock=1
  GET /v1/products?merchant=dmit,zgovps&status=sold_out
  GET /v1/products?q=LAX&format=text
      参数（都可选，可组合）：merchant（逗号分隔）、line、in_stock=1、
      status=in_stock|preorder|sold_out|unknown、q=关键词、
      format=text（一行一条纯文本）
  GET /v1/products/dmit:253
      单个产品
  GET /v1/events?since=0
      补货/售罄事件，返回 next
  GET /v1/events?since=<next>&wait=30
      长轮询，有事件立即返回
  GET /v1/stream
      SSE 实时推送

数据源：DMIT 走公开 StockPing API 上游优先、VPSMap 备用，ZgoCloud 官网直读，
其余 37 家走公开 StockPing API 做上游。DMIT 与上游商家另有上游事件
长轮询触发立即刷新，60 秒轮询作兜底对账。
返回的购买链接：DMIT/ZgoCloud/GreenCloud/NovixLink 带用户自己的 AFF，其余用原链接。
"""


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, *args):  # 不打访问日志
        pass

    def send_json(self, obj, status=200):
        body = json.dumps(obj, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def send_text(self, text, status=200):
        body = text.encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'text/plain; charset=utf-8')
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        # 浏览器跨域预取：监控空间页从别的域名直接读这个 API
        self.send_response(204)
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Methods', 'GET, OPTIONS')
        self.send_header('Access-Control-Allow-Headers', '*')
        self.send_header('Content-Length', '0')
        self.end_headers()

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        qs = {k: v[0] for k, v in
              urllib.parse.parse_qs(parsed.query).items()}
        try:
            if path == '/':
                self.send_text(USAGE)
            elif path == '/v1/merchants':
                self.handle_merchants()
            elif path == '/v1/products':
                self.handle_products(qs)
            elif path.startswith('/v1/products/'):
                pid = urllib.parse.unquote(path[len('/v1/products/'):])
                p = get_product(pid)
                if p is None:
                    self.send_json({'error': 'product not found'}, 404)
                else:
                    self.send_json(p)
            elif path == '/v1/events':
                self.handle_events(qs)
            elif path == '/v1/stream':
                self.handle_stream(qs)
            else:
                self.send_json({'error': 'not found'}, 404)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as e:
            log(f'HTTP 错误 {path}: {e}')
            try:
                self.send_json({'error': str(e)}, 500)
            except Exception:
                pass

    def handle_merchants(self):
        out = []
        for m in MERCHANTS:
            mid = m['id']
            products = list_products({'merchant': mid})
            last = get_meta(f'last_checked:{mid}')
            ok_at = get_meta(f'last_poll_ok:{mid}')
            online = False
            if ok_at:
                try:
                    # ok_at 是北京时间墙钟：先按 UTC 解，再减 8 小时得到 epoch
                    t = calendar.timegm(time.strptime(
                        ok_at, '%Y-%m-%dT%H:%M:%S+08:00')) - 8 * 3600
                    online = (time.time() - t) < 600
                except Exception:
                    online = False
            lines = {}
            for p in products:
                ln = p.get('line') or ''
                d = lines.setdefault(ln, {'id': ln, 'products': 0,
                                          'in_stock': 0})
                d['products'] += 1
                if p.get('in_stock'):
                    d['in_stock'] += 1
            source = m['source']
            source_delay_s = m['source_delay_s']
            if mid == 'dmit' and get_meta('source:dmit') == 'vpsmap':
                source = 'VPSMap（备用）'
                source_delay_s = 600
            out.append({
                'id': mid, 'name': m['name'],
                'products': len(products),
                'in_stock': sum(1 for p in products if p.get('in_stock')),
                'poll_interval_s': m['poll_interval_s'],
                'source_delay_s': source_delay_s,
                'source': source,
                'last_checked': last, 'online': online,
                'lines': list(lines.values()),
            })
        self.send_json({'merchants': out})

    def handle_products(self, qs):
        products = list_products(qs)
        if qs.get('format') == 'text':
            lines = []
            for p in products:
                price = (p.get('price') or {}).get('text') or ''
                lines.append(
                    f"{p['id']} | {p['name']} | {p['status']} | "
                    f"{price} | {p.get('spec_text') or ''} | "
                    f"{p.get('url') or ''}")
            self.send_text('\n'.join(lines) + ('\n' if lines else ''))
        else:
            self.send_json({'count': len(products), 'products': products})

    def handle_events(self, qs):
        try:
            since = int(qs.get('since', '0'))
        except ValueError:
            since = 0
        try:
            wait = min(int(qs.get('wait', '0')), 30)
        except ValueError:
            wait = 0
        deadline = time.time() + wait
        while True:
            events, nxt = get_events(since)
            if events or time.time() >= deadline:
                self.send_json({'count': len(events), 'next': nxt,
                                'events': events})
                return
            time.sleep(0.5)

    def handle_stream(self, qs):
        try:
            since = int(qs.get('since', '0'))
        except ValueError:
            since = 0
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.send_header('Cache-Control', 'no-cache')
        self.end_headers()
        self.wfile.write(f': StockPing minimal stream, since={since}\n\n'
                         .encode())
        self.wfile.flush()
        last = since
        last_beat = time.time()
        while True:
            events, nxt = get_events(last)
            for ev in events:
                data = json.dumps(ev, ensure_ascii=False)
                self.wfile.write(
                    f"id: {ev['seq']}\ndata: {data}\n\n".encode())
                self.wfile.flush()
                last = ev['seq']
            if time.time() - last_beat >= 15:
                self.wfile.write(b': ping\n\n')
                self.wfile.flush()
                last_beat = time.time()
            time.sleep(1)


def main():
    BASE.mkdir(parents=True, exist_ok=True)
    db()
    log(f'StockPing 最小版启动：{HOST}:{PORT}，轮询 {POLL_INTERVAL} 秒，'
        f'数据 {DB_PATH}')
    poll_once()  # 启动先抓一轮，API 立刻有数据
    threading.Thread(target=poll_loop, daemon=True).start()
    threading.Thread(target=upstream_event_loop, daemon=True).start()
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    log('API 就绪')
    server.serve_forever()


if __name__ == '__main__':
    main()
