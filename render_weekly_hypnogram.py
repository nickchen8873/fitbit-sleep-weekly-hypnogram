import json
from pathlib import Path
import matplotlib.pyplot as plt
import matplotlib.patches as mpatches
from datetime import datetime, timedelta
from matplotlib.backends.backend_pdf import PdfPages

IN_JSON = "sleep_timeline_23-12.json"
OUT_PNG = "weekly_hypnogram.png"
OUT_PDF = "weekly_hypnogram.pdf"

# 固定時間軸：23:00–12:00（你指定的刻度）
X_START = 0
X_END = 13

# 4 階段顯示順序（上→下）
ORDER = ["wake", "rem", "light", "deep"]

# 盡量避免中文字型問題：用英文 label
LABEL = {"wake": "Wake", "rem": "REM", "light": "Light", "deep": "Deep"}

# 你可自行調色（不影響資料）
COLOR = {"wake": "#F2C14E", "rem": "#7f7f7f", "light": "#B9A7FF", "deep": "#6D5BD0"}

def hhmm_to_rel_hours(hhmm: str, start_hour=23) -> float:
    h, m = hhmm.split(":")
    h = int(h)
    m = int(m)

    t = h + m / 60.0
    if t < start_hour:
        t += 24  # 跨午夜

    return t - start_hour

def main():
    p = Path(IN_JSON)
    if not p.exists():
        raise FileNotFoundError(f"Cannot find {IN_JSON}. Run the Node script first.")

    data = json.loads(p.read_text(encoding="utf-8"))
    days = data.get("days", [])
    if not days:
        raise ValueError("No days found in JSON. Check your API output / parsing.")

    # 只取有 segments 的天（你也可以改成全畫，沒資料就空白）
    days = [d for d in days if d.get("segments")]
    if not days:
        raise ValueError("All days have empty segments. Possibly no stages data returned.")

    weeks = {}
    for d in days:
        date = datetime.strptime(d["date"], "%Y-%m-%d").date()
        week_start = date - timedelta(days=date.weekday())  # 週一
        weeks.setdefault(week_start, []).append(d)

    fig_h = max(4, 1.2 + 0.7 * len(days))

    with PdfPages(OUT_PDF) as pdf:
        for week_start in sorted(weeks.keys()):
            week_days = weeks[week_start]

            fig_h = max(4, 1.2 + 0.7 * len(week_days))
            fig, ax = plt.subplots(figsize=(12, fig_h), constrained_layout=True)

            row_gap = 6
            bar_h = 4

            # 最新在上
            for i, d in enumerate(list(reversed(week_days))):
                y = i * row_gap
                date = d.get("date", "")
                segs = d.get("segments", [])

                for s in segs:
                    stage = s.get("stage")
                    if stage not in ORDER:
                        continue
                    x0 = hhmm_to_rel_hours(s["start"])
                    x1 = hhmm_to_rel_hours(s["end"])
                    x0 = max(X_START, min(X_END, x0))
                    x1 = max(X_START, min(X_END, x1))
                    if x1 <= x0:
                        continue
                    ax.broken_barh(
                        [(x0, x1 - x0)],
                        (y, bar_h),
                        facecolors=COLOR[stage],
                        edgecolors="none"
                    )

                ax.text(-0.2, y + bar_h / 2, date, va="center", ha="right", fontsize=10)

            ax.set_xlim(X_START, X_END)
            ax.set_xticks(range(0, 14))
            ax.set_xticklabels(
                ["23:00"] + [f"{h:02d}:00" for h in range(0, 13)],
                fontsize=9
            )
            ax.set_yticks([])

            week_end = week_start + timedelta(days=6)
            ax.set_title(
                f"Sleep Stages ({week_start} ~ {week_end})",
                fontsize=14
            )

            ax.grid(axis="x", linestyle="--", linewidth=0.5, alpha=0.4)

            handles = [mpatches.Patch(color=COLOR[s], label=LABEL[s]) for s in ORDER]
            ax.legend(handles=handles, loc="upper right", frameon=False)

            pdf.savefig(fig)
            plt.close(fig)

    print("Saved:", OUT_PDF)


if __name__ == "__main__":
    main()
