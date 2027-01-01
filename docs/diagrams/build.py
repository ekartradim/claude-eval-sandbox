#!/usr/bin/env python3
"""Draws docs/diagrams/how-it-runs.svg. Standard library only: python3 docs/diagrams/build.py

GitHub loads the SVG as an image, so it cannot fetch fonts; the families fall back to the
system's serif and sans-serif."""

from html import escape
from pathlib import Path

OUTPUT = Path(__file__).with_name("how-it-runs.svg")
WIDTH, HEIGHT = 980, 560
GROUND, PANEL, BORDER = "#FBFBF6", "#FFFFFF", "#E6E8DF"
INK, SECONDARY, MUTED = "#20231D", "#4A4D45", "#6F7268"
ACCENT, OLIVE, ERROR = "#B0D96C", "#66803B", "#C4271F"
HEADING = "Newsreader, Georgia, serif"
TEXT = "Geist, system-ui, sans-serif"
LINE_HEIGHT = 21

parts = []


def text(x, y, content, size=14, fill=SECONDARY, family=TEXT, weight=400, anchor="start"):
    parts.append(
        f'<text x="{x}" y="{y}" font-family="{family}" font-size="{size}" font-weight="{weight}" '
        f'fill="{fill}" text-anchor="{anchor}">{escape(content)}</text>'
    )


def panel(x, y, width, height, title, lines, caption=None, border=BORDER, fill=PANEL):
    parts.append(
        f'<rect x="{x + 0.5}" y="{y + 0.5}" width="{width}" height="{height}" rx="12" fill="{fill}" stroke="{border}"/>'
    )
    top = y + 32
    text(x + 20, top, title, size=19, fill=INK, family=HEADING, weight=500)
    if caption:
        top += 20
        text(x + 20, top, caption, size=12.5, fill=INK if fill == ACCENT else MUTED)
    for index, line in enumerate(lines):
        text(x + 20, top + 28 + index * LINE_HEIGHT, line, fill=INK if fill == ACCENT else SECONDARY)


def arrow(points, colour=SECONDARY, marker="arrow", dashed=False):
    path = "M" + " L".join(f"{x} {y}" for x, y in points)
    dash = ' stroke-dasharray="5 4"' if dashed else ""
    parts.append(
        f'<path d="{path}" fill="none" stroke="{colour}" stroke-width="1.5"{dash} marker-end="url(#{marker})"/>'
    )


text(32, 50, "One run: a session in one sandbox, its judge in another", size=25, fill=INK, family=HEADING, weight=500)

panel(32, 84, 210, 222, "Case folder", ["prompt.md", "workspace/  the fixture", "bin/  fake CLIs", "data/  what they answer", "checks.mjs"], "written by you")
panel(326, 84, 300, 222, "Sandbox 1: the session", ["claude -p, all permissions granted", "the skill or plugin, read-only", "fake CLIs first on PATH", "empty home, a placeholder for the key", "no network device"], "bubblewrap", border=OLIVE)
panel(710, 84, 238, 222, "Sandbox 2: the checks", ["changed files and commits", "transcript and reply", "calls to the fake CLIs", "hosts it tried to reach"], "no network, no login")

arrow([(242, 180), (320, 180)])
text(284, 170, "without", size=12, fill=MUTED, anchor="middle")
text(284, 198, "the checks", size=12, fill=MUTED, anchor="middle")
arrow([(626, 180), (704, 180)])
text(668, 170, "what it", size=12, fill=MUTED, anchor="middle")
text(668, 198, "left behind", size=12, fill=MUTED, anchor="middle")

panel(326, 380, 300, 108, "Proxy on the host", ["adds the key, passes model calls on"], "the only way out, a unix socket")
arrow([(476, 306), (476, 374)])
text(488, 345, "every connection", size=12, fill=MUTED)

panel(32, 380, 210, 76, "Model API", [], "api.anthropic.com")
arrow([(326, 418), (248, 418)])
text(287, 408, "allowed", size=12, fill=MUTED, anchor="middle")
arrow([(326, 474), (236, 474), (236, 510)], colour=ERROR, marker="blocked", dashed=True)
text(236, 532, "any other host: refused, and recorded for the checks", size=13, fill=ERROR, anchor="middle")

panel(710, 380, 238, 128, "One row in results.tsv", ["pass, fail or inconclusive", "seconds, cost, skill commit"], "appended, never rewritten", border=ACCENT, fill=ACCENT)
arrow([(829, 306), (829, 374)])
text(841, 345, "verdict", size=12, fill=MUTED)


def marker(name, colour):
    return (
        f'<marker id="{name}" viewBox="0 0 8 8" refX="6" refY="4" markerWidth="7" markerHeight="7" orient="auto">'
        f'<path d="M0 0 L8 4 L0 8 Z" fill="{colour}"/></marker>'
    )


OUTPUT.write_text(
    f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {WIDTH} {HEIGHT}" width="{WIDTH}" height="{HEIGHT}" role="img" '
    f'aria-label="How one eval run works">\n<defs>{marker("arrow", SECONDARY)}{marker("blocked", ERROR)}</defs>\n'
    f'<rect width="{WIDTH}" height="{HEIGHT}" rx="12" fill="{GROUND}"/>\n' + "\n".join(parts) + "\n</svg>\n",
    encoding="utf-8",
)
