"""【使わない：2026/12/7 オーナー判断でリールはやめた。SCHEDULING.md 7.5】
カルーセルの8枚（01〜08.jpg, 1080x1920）を、Instagramリール用の約22秒の動画にする。

使い方（オーナーPCの device_bash で動く。ffmpeg が必要）:
    python3 tools/tiktok/make_reel.py <01〜08.jpgのあるフォルダ> <出力.mp4>

- 表紙1.8秒、中の6枚は3.2秒ずつ、最後のCTAは2.8秒。切り替えは0.3秒のフェード、各スライドは少しだけ寄る。
- 音は無音（Instagramのウェブ予約では曲を付けられない）。
- Claude in Chrome の file_upload は1回3.8MBまでなので、ビットレートの上限を1.2Mbpsにして3.3MB前後に収めている。
- 入力に -framerate を付けないと、静止画が25fpsで読まれて動画が短くなる（17秒になった）。
"""
import os
import subprocess
import sys

src, out = sys.argv[1], sys.argv[2]
imgs = [os.path.join(src, f"{i:02d}.jpg") for i in range(1, 9)]
FPS = 30
FADE = 0.3
durs = [1.8] + [3.2] * 6 + [2.8]

args = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error"]
for p, d in zip(imgs, durs):
    args += ["-loop", "1", "-framerate", str(FPS), "-t", f"{d}", "-i", p]
args += ["-f", "lavfi", "-t", "30", "-i", "anullsrc=r=44100:cl=stereo"]

fc = []
for i, d in enumerate(durs):
    n = int(round(d * FPS))
    # 少しだけ寄る（1.00→1.035）
    fc.append(
        f"[{i}:v]scale=1188:2112,zoompan=z='1+0.035*on/{n}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'"
        f":d=1:s=1080x1920:fps={FPS},trim=duration={d},setpts=PTS-STARTPTS,format=yuv420p[v{i}]"
    )
prev = "v0"
t = durs[0]
for i in range(1, len(durs)):
    off = t - FADE
    fc.append(f"[{prev}][v{i}]xfade=transition=fade:duration={FADE}:offset={off:.3f}[x{i}]")
    prev = f"x{i}"
    t = off + durs[i]
total = t

args += [
    "-filter_complex", ";".join(fc), "-map", f"[{prev}]", "-map", f"{len(durs)}:a",
    "-t", f"{total:.3f}", "-c:v", "libx264", "-preset", "medium", "-crf", "23",
    "-maxrate", "1200k", "-bufsize", "2400k", "-pix_fmt", "yuv420p", "-r", str(FPS),
    "-c:a", "aac", "-b:a", "64k", "-movflags", "+faststart", out,
]
subprocess.run(args, check=True)
print(out, round(total, 2))
