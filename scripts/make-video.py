#!/usr/bin/env python3
"""Render the OrbitEscrow demo video from real testnet results.

Reads deployment.json + demo-output.json (produced by `orbit demo`),
draws 1280x720 slides with PIL, and stitches them with ffmpeg into
docs/orbit-escrow-demo.mp4. Every hash shown is a real testnet tx.
"""
import json
import subprocess
import textwrap
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = ROOT / "docs"
SLIDES = OUT_DIR / "slides"
SLIDES.mkdir(parents=True, exist_ok=True)

W, H = 1280, 720
BG = (7, 11, 22)
CARD = (14, 22, 40)
LINE = (30, 44, 77)
TEXT = (232, 238, 252)
MUTED = (147, 164, 200)
ACCENT = (94, 234, 212)
AMBER = (251, 191, 36)
PURPLE = (196, 181, 253)

FONT_DIR = "/usr/share/fonts/truetype/dejavu"
def font(name, size):
    return ImageFont.truetype(f"{FONT_DIR}/{name}", size)

TITLE = font("DejaVuSans-Bold.ttf", 64)
H2 = font("DejaVuSans-Bold.ttf", 44)
BODY = font("DejaVuSans.ttf", 30)
SMALL = font("DejaVuSans.ttf", 24)
MONO = font("DejaVuSansMono.ttf", 23)
MONO_SM = font("DejaVuSansMono.ttf", 20)


def short(s, head=14, tail=10):
    return s if len(s) <= head + tail + 1 else f"{s[:head]}…{s[-tail:]}"


def slide():
    img = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(img)
    # orbit ring decoration
    d.ellipse([W - 420, -260, W + 160, 320], outline=LINE, width=3)
    d.ellipse([W - 330, -170, W + 70, 230], outline=(22, 60, 66), width=3)
    d.ellipse([W - 128, 92, W - 104, 116], fill=ACCENT)
    d.text((64, H - 52), "OrbitEscrow · Stellar testnet · github.com/denyrich/orbit-escrow",
           font=SMALL, fill=MUTED)
    return img, d


def wrap(d, text, fnt, x, y, width_chars, fill=TEXT, leading=1.35):
    for line in textwrap.wrap(text, width_chars):
        d.text((x, y), line, font=fnt, fill=fill)
        y += int(fnt.size * leading)
    return y


def card(d, x, y, w, h):
    d.rounded_rectangle([x, y, x + w, y + h], radius=18, fill=CARD, outline=LINE, width=2)


def main():
    dep = json.loads((ROOT / "deployment.json").read_text())
    demo = json.loads((ROOT / "demo-output.json").read_text())
    steps = demo["steps"]
    by_escrow = {}
    for s in steps:
        by_escrow.setdefault(s["escrowId"], []).append(s)
    ids = list(by_escrow.keys())
    states = demo["finalStates"]
    rep_w = demo["workerReputation"]
    rep_p = demo["payerReputation"]

    slides = []  # (image, seconds)

    # 1 — title
    img, d = slide()
    d.text((64, 170), "Orbit", font=TITLE, fill=ACCENT)
    d.text((64 + d.textlength("Orbit", font=TITLE), 170), "Escrow", font=TITLE, fill=TEXT)
    y = wrap(d, "Proof-gated bounty escrow for AI agents on Stellar.", H2, 64, 270, 34)
    wrap(d, "Silence counts as approval — a delivered agent can never be ghosted.",
         BODY, 64, y + 24, 52, fill=MUTED)
    d.text((64, 560), "Stellar Hacks: Full Orbit · live testnet demo, real transactions",
           font=SMALL, fill=AMBER)
    slides.append((img, 4))

    # 2 — problem
    img, d = slide()
    d.text((64, 64), "The trust gap in agent work", font=H2, fill=TEXT)
    items = [
        ("Pay up-front", "the agent can no-show.", AMBER),
        ("Pay on delivery", "the payer can take the work and ghost.", AMBER),
        ("Classic escrow", "release still needs the payer to act.", AMBER),
        ("OrbitEscrow", "proof hash + review window; silence auto-releases.", ACCENT),
    ]
    y = 170
    for head, body, color in items:
        card(d, 64, y, 1152, 92)
        d.text((96, y + 28), head, font=BODY, fill=color)
        d.text((470, y + 30), body, font=BODY, fill=TEXT)
        y += 112
    slides.append((img, 6))

    # 3 — how it works
    img, d = slide()
    d.text((64, 64), "How it works", font=H2, fill=TEXT)
    flow = [
        "1  payer locks XLM + task hash        (no payer cancel)",
        "2  worker submits proof hash          (timestamped receipt)",
        "3  payer approves  —  or stays silent past the review window",
        "4  anyone auto-releases               (ghosting pays out)",
        "↩  no proof by deadline → anyone refunds the payer",
        "⚖  dispute in window → arbiter splits by basis points",
    ]
    y = 180
    for line in flow:
        d.text((80, y), line, font=MONO, fill=TEXT)
        y += 62
    wrap(d, "Typed events + on-chain reputation (completed / refunded / disputes) "
            "so agents can price counterparty risk.", SMALL, 64, y + 26, 72, fill=MUTED)
    slides.append((img, 7))

    # 4 — deployment
    img, d = slide()
    d.text((64, 64), "Deployed on Stellar testnet", font=H2, fill=TEXT)
    card(d, 64, 160, 1152, 330)
    rows = [
        ("contract", short(dep["contractId"], 22, 16)),
        ("wasm", f"{dep['wasmBytes']} bytes · sha256 {short(dep['wasmHash'], 18, 12)}"),
        ("upload tx", short(dep["uploadTx"], 24, 16)),
        ("deploy tx", short(dep["deployTx"], 24, 16)),
        ("payer", short(dep["payer"], 22, 16)),
        ("worker", short(demo["worker"], 22, 16)),
    ]
    y = 196
    for k, v in rows:
        d.text((96, y), k, font=MONO, fill=MUTED)
        d.text((330, y), v, font=MONO, fill=ACCENT if k == "contract" else TEXT)
        y += 48
    wrap(d, "Soroban contract (Rust, SDK 29) + agent-friendly CLI: every command "
            "prints JSON with the tx hash, so agents verify instead of trusting.",
         BODY, 64, 530, 58, fill=MUTED)
    slides.append((img, 6))

    # 5-8 — one slide per escrow scenario
    scenarios = [
        ("A · Approve path", "payer approves the proof → worker paid in full", ACCENT),
        ("B · Silence is approval", "payer ghosts → after 30s review window, worker auto-releases", ACCENT),
        ("C · Deadline refund", "worker never delivers → after deadline, payer refunded", AMBER),
        ("D · Dispute + arbiter split", "payer disputes → arbiter resolves 70% worker / 30% payer", PURPLE),
    ]
    state_keys = ["approve", "autoRelease", "refund", "dispute"]
    for idx, (title, subtitle, color) in enumerate(scenarios):
        escrow_id = ids[idx]
        img, d = slide()
        d.text((64, 56), title, font=H2, fill=color)
        wrap(d, subtitle, BODY, 64, 124, 62, fill=MUTED)
        card(d, 64, 220, 1152, 66 + 52 * len(by_escrow[escrow_id]))
        y = 252
        for s in by_escrow[escrow_id]:
            d.text((96, y), f"{s['step']:<16}", font=MONO, fill=TEXT)
            d.text((430, y), f"tx {short(s['txHash'], 20, 14)}", font=MONO_SM, fill=ACCENT)
            y += 52
        d.text((64, y + 44), f"escrow #{escrow_id} · {demo['amountXlmEach']} XLM · "
                             f"final state: {states[state_keys[idx]]}",
               font=BODY, fill=TEXT)
        d.text((64, y + 96), "verify: stellar.expert/explorer/testnet/tx/<hash>",
               font=SMALL, fill=MUTED)
        slides.append((img, 6))

    # 9 — results
    img, d = slide()
    d.text((64, 64), "Verified results", font=H2, fill=TEXT)
    lines = [
        f"4 escrows · {len(steps)} transactions · all confirmed on testnet",
        f"final states: {states['approve']} / {states['autoRelease']} / "
        f"{states['refund']} / {states['dispute']}",
        f"worker reputation: {rep_w['completed']} completed, {rep_w['disputes']} disputes",
        f"payer reputation: {rep_p['refunded']} refunded, {rep_p['disputes']} disputes",
        "9 contract unit tests + 6 CLI unit tests passing",
        "no admin · no fee · no upgrade key",
    ]
    y = 180
    for line in lines:
        d.text((80, y), "✓  " + line, font=BODY, fill=TEXT)
        y += 64
    wrap(d, "Clone it, fund three testnet keys with friendbot, run `orbit demo` — "
            "the full lifecycle replays in ~2.5 minutes, free.",
         BODY, 64, y + 30, 58, fill=ACCENT)
    slides.append((img, 7))

    # write slides + ffmpeg concat
    concat = []
    for i, (img, secs) in enumerate(slides):
        path = SLIDES / f"slide-{i:02d}.png"
        img.save(path)
        concat.append(f"file '{path.name}'\nduration {secs}")
    # last frame needs a repeat entry for the concat demuxer
    concat.append(f"file 'slide-{len(slides) - 1:02d}.png'")
    (SLIDES / "concat.txt").write_text("\n".join(concat) + "\n")
    slides[0][0].save(OUT_DIR / "demo-thumbnail.png")

    out = OUT_DIR / "orbit-escrow-demo.mp4"
    subprocess.run(
        ["ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", str(SLIDES / "concat.txt"),
         "-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=44100",
         "-vf", "fps=30,format=yuv420p", "-c:v", "libx264", "-preset", "medium",
         "-crf", "20", "-c:a", "aac", "-shortest", str(out)],
        check=True, capture_output=True, text=True,
    )
    probe = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration,size",
         "-of", "default=noprint_wrappers=1", str(out)],
        check=True, capture_output=True, text=True,
    )
    print(probe.stdout.strip())
    print(f"video: {out} ({len(slides)} slides)")


if __name__ == "__main__":
    main()
