#!/usr/bin/env python3
"""恋愛仙人のKPIレポートを kpi/ のCSVから作る（標準ライブラリだけ）。

使い方:
  python3 tools/kpi/kpi_report.py                 # 今日（JST）時点を表示
  python3 tools/kpi/kpi_report.py --date 2027-01-31 --write   # kpi/KPI.md に書き出す

数字は推測で埋めない。CSVが空の欄は「未記録」と出す。
"""
import argparse
import calendar
import csv
import datetime as dt
import os
import sys

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
KPI = os.path.join(ROOT, "kpi")
SUB_PRICE = 980
FREE_REPORT_PER_VISITOR = 0.35   # 目標の前提（12/5〜12/11 は 88/248）
WEEKLY_HOURS_BUDGET = 7           # 1日1時間
MIN_PAYWALL_FOR_JUDGE = 120       # 購入率の判定に要る購入画面の人数（CLAUDE.md 8章）


def read(name):
    path = os.path.join(KPI, name)
    if not os.path.exists(path):
        return []
    with open(path, newline="", encoding="utf-8") as f:
        return [r for r in csv.DictReader(f) if any((v or "").strip() for v in r.values())]


def num(v):
    try:
        return float(str(v).replace(",", "").strip())
    except (TypeError, ValueError):
        return None


def yen(v):
    return "未記録" if v is None else f"¥{round(v):,}"


def pct(v):
    return "未記録" if v is None else f"{v * 100:.1f}%"


def ratio(a, b):
    return None if a is None or not b else a / b


def diff_str(cur, prev, is_rate=False):
    if cur is None or prev is None:
        return "—"
    d = cur - prev
    if is_rate:
        return f"{d * 100:+.1f}pt"
    rel = f"（{d / prev * 100:+.0f}%）" if prev else ""
    return f"{d:+,.0f}{rel}"


def fmt(v, is_rate=False):
    if v is None:
        return "未記録"
    return pct(v) if is_rate else f"{v:,.0f}"


def month_section(day, daily, targets, monthly):
    m = day.strftime("%Y-%m")
    rows = [r for r in daily if r["date"].startswith(m) and r["date"] <= day.isoformat()]
    web = sum(num(r["web_revenue"]) or 0 for r in rows)
    purchases = sum(num(r["purchases"]) or 0 for r in rows)
    subs = None
    for r in rows:
        if num(r.get("subs_active")) is not None:
            subs = num(r["subs_active"])
    mrr = (subs or 0) * SUB_PRICE
    days = calendar.monthrange(day.year, day.month)[1]
    elapsed = day.day / days
    out = [f"## 今月（{m}、{day.isoformat()}まで）", ""]
    out.append(f"- Webの売上 {yen(web)}（{purchases:.0f}件）、LINE月額の会員 {subs or 0:.0f}人（MRR {yen(mrr)}）")
    t = {r["line"]: r for r in targets if r["month"] == m}
    if t:
        out += ["", "| 線 | 月の目標 | 日割りの目標 | 実績（Web＋MRR） | 進み具合 |", "|---|---|---|---|---|"]
        for line, label in (("plan", "30万ライン"), ("floor", "修正ライン")):
            if line in t:
                goal = num(t[line]["revenue"])
                pace_goal = goal * elapsed
                actual = web + mrr
                out.append(f"| {label} | {yen(goal)} | {yen(pace_goal)} | {yen(actual)} | {pct(ratio(actual, pace_goal))} |")
    else:
        out.append("- 今月の目標は kpi/targets.csv にない（2027-01〜06 だけ）")
    prev = (day.replace(day=1) - dt.timedelta(days=1)).strftime("%Y-%m")
    pm = [r for r in monthly if r["month"] == prev]
    if pm:
        out.append(f"- 前月（{prev}）の売上 {yen(num(pm[0]['revenue']))}、粗利 {yen(num(pm[0]['gross_profit']))}")
    return out


WEEK_METRICS = [
    ("tiktok_posts", "TikTok投稿数", False),
    ("tiktok_views", "TikTok再生", False),
    ("tiktok_profile_views", "TikTokプロフィール表示", False),
    ("ga4_users", "Web訪問者（GA4ユーザー）", False),
    ("view_start", "10秒診断", False),
    ("chat_view", "チャット表示", False),
    ("free_report_shown", "無料レポート到達", False),
    ("paywall_shown", "購入画面", False),
    ("click_buy", "購入ボタン", False),
    ("purchases", "購入", False),
    ("web_revenue", "Web売上", False),
    ("line_followers", "LINE友だち", False),
    ("line_trial_start", "LINEお試し開始", False),
    ("new_subs", "月額の新規", False),
    ("subs_active", "月額の会員", False),
    ("owner_hours", "オーナーの作業時間", False),
]

STAGES = [
    ("TikTok再生→プロフィール", "tiktok_profile_views", "tiktok_views"),
    ("プロフィール→10秒診断", "view_start", "tiktok_profile_views"),
    ("訪問→チャット表示", "chat_view", "ga4_users"),
    ("チャット→無料レポート", "free_report_shown", "chat_view"),
    ("無料レポート→購入画面", "paywall_shown", "free_report_shown"),
    ("購入画面→購入ボタン", "click_buy", "paywall_shown"),
    ("購入画面→購入", "purchases", "paywall_shown"),
]


def week_section(weekly, targets):
    out = ["## 週次（直近の週と前の週）", ""]
    if not weekly:
        return out + ["- kpi/weekly.csv がまだ空"]
    cur = weekly[-1]
    prev = weekly[-2] if len(weekly) > 1 else {}
    out.append(f"直近 {cur['week_start']}〜{cur['week_end']}、前 {prev.get('week_start', '—')}〜{prev.get('week_end', '—')}")
    out += ["", "| 指標 | 直近 | 前の週 | 差 |", "|---|---|---|---|"]
    for key, label, _ in WEEK_METRICS:
        c, p = num(cur.get(key)), num(prev.get(key))
        out.append(f"| {label} | {fmt(c)} | {fmt(p)} | {diff_str(c, p)} |")
    out += ["", "| 段 | 直近 | 前の週 | 差 |", "|---|---|---|---|"]
    for label, a, b in STAGES:
        c = ratio(num(cur.get(a)), num(cur.get(b)))
        p = ratio(num(prev.get(a)), num(prev.get(b))) if prev else None
        out.append(f"| {label} | {pct(c)} | {pct(p)} | {diff_str(c, p, True)} |")
    out += [""] + bottleneck(cur, targets)
    return out


def bottleneck(cur, targets):
    """週の実績を、その週が入る月の30万ラインの週あたり目標と比べ、足りない倍率が一番大きい段を出す。"""
    m = cur["week_end"][:7]
    t = next((r for r in targets if r["month"] == m and r["line"] == "plan"), None)
    if t is None:
        t = next((r for r in targets if r["line"] == "plan"), None)
        note = f"（{m}の目標がないので {t['month']} の目標で比べる）" if t else ""
    else:
        note = ""
    if t is None:
        return ["- ボトルネック：目標がないので判定しない"]
    wk = 7 / 30.4
    need_visitors = num(t["visitors_per_day"]) * 7
    need_reports = num(t["free_reports"]) * wk
    need_rate = num(t["paywall_to_purchase"])
    visitors = num(cur.get("ga4_users"))
    reports = num(cur.get("free_report_shown"))
    paywall = num(cur.get("paywall_shown"))
    buys = num(cur.get("purchases"))
    gaps = []
    if visitors:
        gaps.append(("集客（訪問者）", need_visitors / visitors, f"週{visitors:,.0f}人 → 目標 週{need_visitors:,.0f}人"))
    if visitors and reports is not None:
        need_r = FREE_REPORT_PER_VISITOR
        got = reports / visitors
        gaps.append(("訪問→無料レポート", need_r / got if got else float("inf"), f"{pct(got)} → 目標 {pct(need_r)}"))
    if paywall:
        got = (buys or 0) / paywall
        judged = paywall >= MIN_PAYWALL_FOR_JUDGE
        g = need_rate / got if got else float("inf")
        msg = f"{pct(got)}（購入画面{paywall:,.0f}人）→ 目標 {pct(need_rate)}"
        if not judged:
            msg += f"。{MIN_PAYWALL_FOR_JUDGE}人未満なので偶然と区別できない"
            g = min(g, 1.0)
        gaps.append(("購入画面→購入", g, msg))
    if not gaps:
        return ["- ボトルネック：数字が足りないので判定しない"]
    gaps.sort(key=lambda x: -x[1])
    out = [f"ボトルネック{note}（30万ラインに対して足りない倍率が大きい順）", ""]
    for name, g, msg in gaps:
        gs = "∞" if g == float("inf") else f"{g:.1f}倍"
        out.append(f"- {name}：{gs}足りない（{msg}）")
    if need_reports and reports is not None:
        out.append(f"- 参考：無料レポート 週{reports:,.0f}件 → 目標 週{need_reports:,.0f}件")
    last = [r for r in targets if r["line"] == "plan"]
    if last and visitors:
        goal = num(last[-1]["visitors_per_day"]) * 7
        out.append(f"- 参考：{last[-1]['month']}の30万ラインでは訪問 週{goal:,.0f}人（今の{goal / visitors:.1f}倍）")
    return out


def experiment_section(day, exps):
    out = ["## 施策の台帳（効果検証）", ""]
    live = [e for e in exps if e["status"] in ("running", "planned")]
    due = [e for e in live if e["check_date"] and e["check_date"] <= day.isoformat()]
    if due:
        out.append("検証の期限が来たもの（週次で結果を書き、続ける／やめるを決める）：")
        for e in due:
            out.append(f"- {e['id']} {e['action']}（{e['kpi']}）成功：{e['success']}。だめなら：{e['fail_next']}")
        out.append("")
    out += ["| ID | 状態 | 始めた日 | 施策 | 効くKPI | 成功の条件 | 判定日 |", "|---|---|---|---|---|---|---|"]
    for e in exps:
        out.append(f"| {e['id']} | {e['status']} | {e['start']} | {e['action']} | {e['kpi']} | {e['success']} | {e['check_date']} |")
    done = [e for e in exps if e["status"] not in ("running", "planned") and e.get("result")]
    if done:
        out += ["", "結果が出たもの："] + [f"- {e['id']}（{e['status']}）{e['result']}" for e in done[-5:]]
    return out


def hours_section(hours):
    out = ["## オーナーの作業時間（目安 週7時間）", ""]
    if not hours:
        return out + ["- 未記録（kpi/hours.csv）"]
    last = hours[-4:]
    total = sum(num(h["hours"]) or 0 for h in last)
    out.append(f"- 直近{len(last)}週で {total:.1f}時間（目安 {WEEKLY_HOURS_BUDGET * len(last)}時間）")
    for h in last:
        out.append(f"  - {h['week_start']}：{h['hours']}時間（{h['source']}）{h.get('note', '')}")
    return out


def build(day):
    daily, targets, monthly = read("daily.csv"), read("targets.csv"), read("monthly.csv")
    weekly, exps, hours = read("weekly.csv"), read("experiments.csv"), read("hours.csv")
    lines = [f"# 恋愛仙人 KPI（{day.isoformat()} 時点、tools/kpi/kpi_report.py が作成）", "",
             "目標は kpi/targets.csv（30万ライン＝計画、修正ライン＝これを割ったら戦略を見直す）。定義と運用は kpi/README.md。", ""]
    for sec in (month_section(day, daily, targets, monthly), week_section(weekly, targets),
                experiment_section(day, exps), hours_section(hours)):
        lines += sec + [""]
    return "\n".join(lines)


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--date", help="基準日 YYYY-MM-DD（既定：今日 JST）")
    ap.add_argument("--write", action="store_true", help="kpi/KPI.md に書き出す")
    a = ap.parse_args(argv)
    day = dt.date.fromisoformat(a.date) if a.date else (dt.datetime.utcnow() + dt.timedelta(hours=9)).date()
    text = build(day)
    if a.write:
        with open(os.path.join(KPI, "KPI.md"), "w", encoding="utf-8") as f:
            f.write(text)
    sys.stdout.write(text)


if __name__ == "__main__":
    main()
