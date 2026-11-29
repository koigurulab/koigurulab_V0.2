"""復縁シリーズ（fukuen_posts.py）を描く。type_posts と同じ見た目（写真背景＋白カード＋10秒診断の案内）。

  python3 tools/tiktok/render_fukuen.py <背景画像フォルダ> <出力フォルダ>

出力：<出力先>/<key>/01〜08.jpg、投稿文.txt、<key>_sheet.jpg（確認用の一覧）
"""
import os, sys
from PIL import Image
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
BG, OUT = sys.argv[1], sys.argv[2]
sys.argv = [sys.argv[0], BG, OUT]
import render_type_posts as rtp
from fukuen_posts import FUKUEN

for p in FUKUEN:
    rtp.OUT, rtp.BG_DIR = OUT, BG
    paths = rtp.render(p)
    folder = os.path.join(OUT, p["key"])
    for i, pth in enumerate(paths, 1):
        Image.open(pth).convert("RGB").save(os.path.join(folder, f"{i:02d}.jpg"), quality=90)
        os.remove(pth)
    with open(os.path.join(folder, "投稿文.txt"), "w", encoding="utf-8") as f:
        f.write(p["caption"] + "\n")
    print(p["key"], len(paths), "slides")
