"""Owner report: one HTML page with the oracle's pictures and checks, built from a finished data directory.

  python make_report.py --data DATA --out DATA/report [--sites alpine plateau lowland coast lakes]

Copies the review images (as JPEG) next to index.html and fills the tables from diagnostics.json / meta.json.
Nothing is computed here that the runs did not already save.
"""
from __future__ import annotations

import argparse
import html
import json
import os

from PIL import Image

NAMES = {"alpine": "Alpine massif", "plateau": "Highland plateau", "lowland": "Continental lowland",
         "coast": "Steep coast", "lakes": "Spawn lake district"}


def jpg(src, dst_dir, name, max_w=1600):
    if not os.path.exists(src):
        return None
    im = Image.open(src).convert("RGB")
    if im.width > max_w:
        im = im.resize((max_w, round(im.height * max_w / im.width)), Image.LANCZOS)
    os.makedirs(dst_dir, exist_ok=True)
    im.save(os.path.join(dst_dir, name), quality=86)
    return f"img/{name}"


def load(p):
    return json.load(open(p)) if os.path.exists(p) else None


def f(x, nd=1):
    return "–" if x is None else f"{x:,.{nd}f}"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--sites", nargs="*", default=["alpine", "plateau", "lowland", "coast", "lakes"])
    ap.add_argument("--notes", default=None, help="JSON with narrative sections (title, lede, sections)")
    args = ap.parse_args()
    D, O = args.data, args.out
    img = os.path.join(O, "img")
    os.makedirs(img, exist_ok=True)
    notes = load(args.notes) if args.notes else {}

    planet = []
    for L in (0, 1):
        d = os.path.join(D, f"l{L}")
        meta, dg = load(os.path.join(d, "meta.json")), load(os.path.join(d, "diagnostics.json"))
        if meta is None:
            continue
        planet.append({"L": L, "meta": meta, "dg": dg or {}, "img": jpg(os.path.join(d, "overview.png"), img,
                                                                       f"planet_l{L}.jpg", 1800)})
    sites = []
    for s in args.sites:
        sd = os.path.join(D, "sites", s)
        rv = os.path.join(D, "review", s)
        if not os.path.exists(os.path.join(sd, "L3", "meta.json")):
            continue
        rows = []
        for L in (2, 3):
            dg = load(os.path.join(sd, f"L{L}", "diagnostics.json")) or {}
            meta = load(os.path.join(sd, f"L{L}", "meta.json")) or {}
            rows.append({"L": L, "dg": dg, "seconds": meta.get("seconds")})
        m4 = load(os.path.join(sd, "L4", "meta.json")) or {}
        win = load(os.path.join(D, "windows", f"{s}-L2-windows.json"))
        pics = {
            "hierarchy": jpg(os.path.join(rv, "hierarchy.png"), img, f"{s}_hierarchy.jpg", 1800),
            "l2": jpg(os.path.join(sd, "L2", "review.png"), img, f"{s}_l2.jpg", 1000),
            "l3": jpg(os.path.join(sd, "L3", "review.png"), img, f"{s}_l3.jpg", 1200),
            "ground": [p for p in (jpg(os.path.join(rv, f"ground_{k}.png"), img, f"{s}_ground_{k}.jpg", 960)
                                   for k in range(3)) if p],
            "riverbed": [p for p in (jpg(os.path.join(rv, f"riverbed_{k}.png"), img, f"{s}_riverbed_{k}.jpg", 960)
                                     for k in range(3)) if p],
        }
        sites.append({"id": s, "name": NAMES.get(s, s), "rows": rows, "l4": m4.get("audit", {}), "win": win,
                      "pics": pics})

    e = html.escape
    out = []
    out.append(f"""<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>{e(notes.get('tab', 'Erosion oracle report'))}</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Hanken+Grotesk:wght@400;500;600&display=swap" rel="stylesheet">
<style>
/* VOICE: a field geologist's survey report: plain, exact, every number traceable to a run.
   IDEA: a survey monograph: one large section drawing (the same ground at four scales), then plates and tables.
   PICTURE: the hierarchy strip, full width, as the plate everything else refers to.
   COLOUR and TYPE: white and black, concrete planes, one safety-yellow marker; Hanken Grotesk throughout.
   LAYOUT: modest title in the corner, wide margins, plates full width, tables ruled, captions under plates. */
:root{{color-scheme:light dark;--bg:light-dark(#ffffff,#1a1a19);--ink:light-dark(#121212,#ecebe6);--mute:light-dark(#5b5b57,#a9a8a1);--plane:light-dark(#d8d8d4,#2b2b29);--rule:light-dark(#c9c9c4,#3a3a37);--mark:#ffe600}}
:root[data-theme=light]{{color-scheme:light}}:root[data-theme=dark]{{color-scheme:dark}}
*{{box-sizing:border-box;min-width:0}}
body{{margin:0;background:var(--bg);color:var(--ink);font:16.5px/1.6 'Hanken Grotesk',system-ui,sans-serif;overflow-x:clip}}
.band{{padding:clamp(28px,4vw,64px) max(5vw,16px)}}.wrap{{max-width:1240px;margin:0 auto}}
.plane{{background:var(--plane)}}
h1{{font-weight:500;font-size:clamp(30px,4.2vw,48px);line-height:1.08;margin:0 0 14px;text-wrap:balance;max-width:22ch}}
h2{{font-weight:600;font-size:clamp(22px,2.4vw,30px);line-height:1.15;margin:0 0 12px;text-wrap:balance}}
h3{{font-weight:600;font-size:18px;margin:26px 0 8px}}
p,li{{max-width:70ch}}.mute{{color:var(--mute)}}.small{{font-size:14px}}
.lede{{font-size:18.5px;max-width:62ch}}
.figs{{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:0;border-top:2px solid var(--ink);margin:26px 0 8px}}
.figs div{{padding:12px 14px 10px 0;border-bottom:1px solid var(--rule)}}
.figs b{{display:block;font-size:clamp(24px,2.6vw,32px);font-weight:500;line-height:1.1}}
.figs span{{font-size:14px;color:var(--mute)}}
.mark{{background:var(--mark);color:#121212;padding:0 .25em}}
figure{{margin:22px 0 6px}}figure img{{width:100%;height:auto;display:block;background:var(--plane)}}
figcaption{{font-size:14px;color:var(--mute);margin-top:8px;max-width:90ch}}
.row{{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr));gap:14px}}
.row figure{{margin:0}}
table{{border-collapse:collapse;width:100%;font-size:14.5px;margin:10px 0 4px;font-variant-numeric:tabular-nums}}
th,td{{text-align:right;padding:7px 10px;border-bottom:1px solid var(--rule);white-space:nowrap}}
th:first-child,td:first-child{{text-align:left}}thead th{{font-weight:600;border-bottom:2px solid var(--ink);vertical-align:bottom;white-space:normal}}
.scroll{{overflow-x:auto}}
nav.scroll{{display:flex;gap:18px;padding:10px max(5vw,16px);border-bottom:1px solid var(--rule);font-size:14.5px;white-space:nowrap}}
nav a{{color:var(--ink);text-decoration:none;flex:none}}nav a:hover{{text-decoration:underline}}
@media(min-width:900px){{nav.scroll{{position:sticky;top:0;background:var(--bg);z-index:2}}}}
html{{scroll-padding-top:72px}}
.two{{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:clamp(18px,3vw,48px)}}
@media(max-width:760px){{.two{{grid-template-columns:minmax(0,1fr)}}}}
code{{font-size:14px;overflow-wrap:anywhere;background:var(--plane);padding:1px 4px}}
pre{{overflow-x:auto;background:var(--plane);padding:14px;font-size:13.5px;line-height:1.5}}
</style></head><body>""")
    first = sites[0] if sites else None
    title = notes.get("title", "Erosion oracle")
    out.append(f"""<header class="band"><div class="wrap">
<p class="mute small">{e(notes.get('kicker', ''))}</p>
<h1>{e(title)}</h1><p class="lede">{notes.get('lede', '')}</p>""")
    for name, src in notes.get("extra_images", {}).items():   # images that the notes' sections refer to as img/NAME
        jpg(src, os.path.join(O, "img"), name)
    figs = notes.get("figures", [])
    if figs:
        out.append('<div class="figs">' + "".join(f"<div><b>{e(a)}</b><span>{e(b)}</span></div>" for a, b in figs)
                   + "</div>")
    hero = notes.get("hero_image")    # one of extra_images, in place of the first site's hierarchy strip
    if hero:
        out.append(f"""<figure><img src="img/{e(hero)}" alt="{e(notes.get('hero_alt', ''))}">
<figcaption>{e(notes.get('hero_caption', ''))}</figcaption></figure>""")
    elif first and first["pics"]["hierarchy"]:
        out.append(f"""<figure><img src="{first['pics']['hierarchy']}" alt="The same 6 km of {e(first['name'])} at 256, 64, 16 and 4 m">
<figcaption>{e(notes.get('hero_caption', ''))}</figcaption></figure>""")
    out.append("</div></header>")
    secs = notes.get("sections", [])
    lead = [x for x in secs if x.get("first")]     # sections that come before the checks
    secs = [x for x in secs if not x.get("first")]
    links = [(x["id"], x["nav"]) for x in lead] + [("checks", "Checks")] + [(s["id"], s["name"]) for s in sites] + \
        [("planet", "Planet")] + [(x["id"], x["nav"]) for x in secs]
    out.append('<nav class="scroll">' + "".join(f'<a href="#{a}">{e(b)}</a>' for a, b in links) + "</nav>")
    for k, x in enumerate(lead):
        cls = "band plane" if k % 2 == 0 else "band"
        out.append(f'<section class="{cls}" id="{x["id"]}"><div class="wrap"><h2>{e(x["title"])}</h2>{x["html"]}'
                   f"</div></section>")

    # checks table
    out.append('<section class="band" id="checks"><div class="wrap"><h2>' + e(notes.get("checks_title", "Checks"))
               + "</h2>" + notes.get("checks_intro", ""))
    out.append('<div class="scroll"><table><thead><tr><th>Site, level</th>'
               '<th>Off the parent over 4 parent cells, mean / p95 (m)</th><th>over 1 parent cell, mean (m)</th>'
               '<th>Own relief, RMS (m)</th><th>Grid pattern (m)</th><th>Sinks / dead ends</th><th>Lakes in core</th>'
               '<th>Deepest lake (m)</th><th>Parent rivers matched</th><th>Run (min)</th></tr></thead><tbody>')
    for s in sites:
        for r in s["rows"]:
            dg = r["dg"]
            w = dg.get("water", {})
            out.append(f"<tr><td>{e(s['name'])}, L{r['L']}</td>"
                       f"<td>{f(dg.get('hierarchy_4cell_mean_abs_mean_m'), 2)} / "
                       f"{f(dg.get('hierarchy_4cell_mean_abs_p95_m'), 1)}</td>"
                       f"<td>{f(dg.get('hierarchy_block_mean_abs_mean_m'), 1)}</td>"
                       f"<td>{f(dg.get('residual_rms_m'), 1)}</td>"
                       f"<td>{f(dg.get('block_pattern_rms_m'), 2)}</td>"
                       f"<td>{w.get('internal_sinks', '–')} / {w.get('dead_end_cells', '–')}</td>"
                       f"<td>{dg.get('lakes_in_core', 0)}</td><td>{f(dg.get('lake_depth_max_m'), 0)}</td>"
                       f"<td>{f(100 * dg['parent_rivers_matched'], 0) + ' %' if dg.get('parent_rivers_matched') is not None else '–'}</td>"
                       f"<td>{f((r['seconds'] or 0) / 60, 0)}</td></tr>")
    out.append("</tbody></table></div>")
    out.append('<div class="scroll"><table><thead><tr><th>Riverbeds (L4, 4 m)</th><th>Reaches</th><th>River km</th>'
               '<th>Channel cells</th><th>Deepest cut (m)</th><th>Window dependence, L2: height MAE (m)</th>'
               '<th>Rivers within 2 cells</th></tr></thead><tbody>')
    for s in sites:
        a, w = s["l4"], s["win"] or {}
        rw = w.get("rivers_Q0.5_within_2_cells")
        out.append(f"<tr><td>{e(s['name'])}</td><td>{a.get('reaches', '–')}</td><td>{f(a.get('river_length_km'), 1)}</td>"
                   f"<td>{a.get('channel_cells', '–')}</td><td>{f(a.get('max_cut_m'), 1)}</td>"
                   f"<td>{f(w.get('height_mae_m'), 2) if w else '–'}</td>"
                   f"<td>{(f(100 * min(rw), 0) + ' %') if rw else '–'}</td></tr>")
    out.append("</tbody></table></div>" + notes.get("checks_after", "") + "</div></section>")

    for k, s in enumerate(sites):
        cls = "band plane" if k % 2 == 0 else "band"
        out.append(f'<section class="{cls}" id="{s["id"]}"><div class="wrap"><h2>{e(s["name"])}</h2>'
                   f'{notes.get("site_notes", {}).get(s["id"], "")}')
        if k > 0 and s["pics"]["hierarchy"]:
            out.append(f'<figure><img loading="lazy" src="{s["pics"]["hierarchy"]}" alt="{e(s["name"])} at four levels">'
                       f'<figcaption>The same 6 km at L1 256 m, L2 64 m, L3 16 m and L4 4 m.</figcaption></figure>')
        if s["pics"]["l3"]:
            out.append(f'<figure><img loading="lazy" src="{s["pics"]["l3"]}" alt="{e(s["name"])} L3 review board">'
                       f'<figcaption>L3 window core (12.3 km): game terrain, parent L2 upsampled, L3 terrain, '
                       f'L3 with today\'s rivers and lakes.</figcaption></figure>')
        views = s["pics"]["ground"] + s["pics"]["riverbed"]
        if views:
            out.append('<div class="row">' + "".join(
                f'<figure><img loading="lazy" src="{p}" alt="Ground-level view"><figcaption>'
                f'{"Ground view, L3 16 m" if "ground" in p else "Riverbed view, L4 4 m, eye 3 m above the water, looking downstream"}'
                f'</figcaption></figure>' for p in views) + "</div>")
        out.append("</div></section>")

    out.append('<section class="band" id="planet"><div class="wrap"><h2>' + e(notes.get("planet_title", "Planet"))
               + "</h2>" + notes.get("planet_intro", ""))
    out.append('<div class="scroll"><table><thead><tr><th>Level</th><th>Cells</th><th>Simulated (Myr)</th>'
               '<th>Run (min)</th><th>Rivers (km)</th><th>Largest river (m³/s)</th><th>Lakes</th>'
               '<th>Deepest lake (m)</th><th>Sinks / dead ends</th>'
               '<th>Off the parent over 4 parent cells, mean / p95 (m)</th><th>Grid pattern (m)</th>'
               '</tr></thead><tbody>')
    for p in planet:
        m, dg = p["meta"], p["dg"]
        w = m.get("hydro", {})
        hist = m.get("history", [])
        tm = hist[-1]["t_myr"] if hist else None
        bm = dg.get("hierarchy_4cell_mean_abs_mean_m")
        out.append(f"<tr><td>L{p['L']}</td><td>{6 * m['N'] ** 2:,}</td><td>{f(tm, 1)}</td>"
                   f"<td>{f(m.get('seconds', 0) / 60, 0)}</td><td>{f(w.get('river_length_km'), 0)}</td>"
                   f"<td>{f(w.get('max_Q_m3s'), 0)}</td><td>{w.get('lakes', '–')}</td>"
                   f"<td>{f(dg.get('lake_depth_max_m'), 0)}</td>"
                   f"<td>{w.get('internal_sinks', '–')} / {w.get('dead_end_cells', '–')}</td>"
                   f"<td>{(f(bm, 2) + ' / ' + f(dg.get('hierarchy_4cell_mean_abs_p95_m'), 1)) if bm is not None else '–'}</td>"
                   f"<td>{f(dg.get('block_pattern_rms_m'), 2)}</td></tr>")
    out.append("</tbody></table></div>")
    for p in planet:
        if p["img"]:
            out.append(f'<figure><img loading="lazy" src="{p["img"]}" alt="Planet level {p["L"]}">'
                       f'<figcaption>{e(notes.get("planet_caption_l%d" % p["L"], ""))}</figcaption></figure>')
    out.append("</div></section>")
    for k, x in enumerate(secs):
        cls = "band plane" if k % 2 == 0 else "band"
        out.append(f'<section class="{cls}" id="{x["id"]}"><div class="wrap"><h2>{e(x["title"])}</h2>{x["html"]}'
                   f"</div></section>")
    out.append("</body></html>")
    with open(os.path.join(O, "index.html"), "w") as fh:
        fh.write("\n".join(out))
    print("wrote", os.path.join(O, "index.html"))


if __name__ == "__main__":
    main()
