"""type_posts と同じ見た目（写真背景＋白カード＋10秒診断の案内）で、任意の投稿リストを書き出す。

  python3 tools/tiktok/render_set.py <モジュール:リスト名> <背景画像フォルダ> <出力フォルダ>
  例）python3 tools/tiktok/render_set.py week2_posts:WEEK2 背景画像 out/2週目

出力：<出力先>/<key>/01〜08.jpg、投稿文.txt（説明文）、<key>_sheet.jpg（確認用の一覧）
"""
import importlib, os, sys
from PIL import Image
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
SPEC, BG, OUT = sys.argv[1], sys.argv[2], sys.argv[3]
sys.argv = [sys.argv[0], BG, OUT]
import render_type_posts as rtp
mod, var = SPEC.split(":")
POSTS = getattr(importlib.import_module(mod), var)

for p in POSTS:
    rtp.OUT, rtp.BG_DIR = OUT, BG
    paths = rtp.render(p)
    folder = os.path.join(OUT, p["key"])
    for i, pth in enumerate(paths, 1):
        Image.open(pth).convert("RGB").save(os.path.join(folder, f"{i:02d}.jpg"), quality=90)
        os.remove(pth)
    os.remove(os.path.join(folder, "caption.txt"))
    with open(os.path.join(folder, "投稿文.txt"), "w", encoding="utf-8") as f:
        if p.get("tiktok_title"):
            f.write("タイトル：" + p["tiktok_title"] + "\n")
        f.write(p["caption"] + "\n")
    print(p["key"], len(paths), "slides")
