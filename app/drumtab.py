"""
drumtab.py — turn a song's drum stem into a time-stamped drum tab.

Every hit keeps its real time in the song (seconds), so the studio can scroll the
tab under the playhead and stay locked to the audio even when the beat grid is
wrong or the drummer pushes and pulls.

Two stages:

  1. drum pieces   Deep projects already have kick / snare / toms / hi-hat / ride /
     crash stems. Quick and Standard projects only have one `drums` stem, so it is
     split on demand with the same DrumSep model Deep uses. Those pieces are
     temporary: the project's own stems are never changed.
  2. hit detection  spectral-flux onsets inside each piece's own frequency band,
     then every hit is checked against the un-split drums. A snare leaking into
     the toms stem, or a cymbal the model imagined, has no matching attack there
     and is dropped.

The result is cached as drumtab.json in the project folder and rebuilt when the
drum stems change.

Honest limitations (surfaced in the UI): this is an automatic transcription. Kick
and snare are the most dependable; toms share one lane, and ghost notes, busy
cymbals and open/closed hi-hat are not fully resolved.
"""
from __future__ import annotations

import json
import re
import shutil
import threading
import traceback
from dataclasses import dataclass
from pathlib import Path

from . import projects

VERSION = 1                      # bump to rebuild cached tabs after detector changes
CACHE_NAME = "drumtab.json"
DRUMSEP_MODEL = "MDX23C-DrumSep-aufr33-jarredou.ckpt"


@dataclass(frozen=True)
class Piece:
    id: str
    name: str
    short: str                   # row label, as written in ordinary drum tab
    sources: tuple               # stem ids / DrumSep output labels for this piece
    band: tuple                  # Hz range its attack is judged in
    gap: float                   # shortest believable time between two hits (s)
    floor_db: float              # ignore hits this far below the piece's loud hits
    share_db: float              # least it must contribute to the whole kit in its band


# Top row to bottom row, the usual drum-tab order.
PIECES = (
    Piece("crash", "Crash",  "CC", ("crash", "cymbals"), (3000, 16000), 0.180, -14.0, -7.0),
    Piece("ride",  "Ride",   "RD", ("ride",),            (3000, 16000), 0.075, -16.0, -12.0),
    Piece("hihat", "Hi-hat", "HH", ("hihat", "hh"),      (5000, 16000), 0.055, -22.0, -12.0),
    Piece("toms",  "Toms",   "TT", ("toms",),            (60, 1500),    0.065, -16.0, -7.0),
    Piece("snare", "Snare",  "SD", ("snare",),           (150, 9000),   0.055, -22.0, -12.0),
    Piece("kick",  "Kick",   "BD", ("kick",),            (35, 4000),    0.065, -16.0, -8.0),
)
MIN_RISE = 1.5                   # how much the whole kit must jump at a real hit
MIN_LEVEL_DB = -32.0             # quieter than this below the kit's loud hits is residue


class DrumTabError(Exception):
    """A problem worth showing to the user as-is."""


# ---- hit detection --------------------------------------------------------
HOP = 220                        # ~5 ms at 44.1 kHz
N_FFT = 1024


def _load_mono(path):
    import soundfile as sf
    audio, sr = sf.read(str(path), dtype="float32", always_2d=True)
    return audio.mean(axis=1), sr


def _bandpass(y, sr, band):
    from scipy.signal import butter, sosfiltfilt
    hi = min(band[1], sr * 0.49)
    return sosfiltfilt(butter(2, (band[0], hi), "bandpass", fs=sr, output="sos"), y)


def _envelope(y, sr, band):
    """Peak level of one frequency band in ~1 ms steps: (envelope, seconds per step)."""
    import numpy as np
    step = max(1, sr // 1000)
    x = np.abs(_bandpass(y, sr, band))
    return x[: len(x) // step * step].reshape(-1, step).max(axis=1), step / sr


def _evidence(times, levels, env, ms):
    """How each hit shows up in the un-split drums.

    Returns (share, rise): the hit's level relative to the whole kit in its band
    (dB), and how sharply the kit itself jumps at that moment (ratio). A real hit
    has both; a splitting artefact has a weak share or no jump behind it.
    """
    import numpy as np
    share, rise = [], []
    for t, lv in zip(times, levels):
        i = int(round(t / ms))
        peak = float(env[max(0, i - 3): i + 25].max(initial=1e-7))
        before = env[max(0, i - 30): max(1, i - 3)]
        share.append(lv - float(_db(np.array(peak))))
        rise.append(peak / (float(before.mean()) + 1e-6))
    return np.array(share), np.array(rise)


def _db(x):
    import numpy as np
    return 20.0 * np.log10(np.maximum(x, 1e-7))


def detect_hits(y, sr, piece: Piece):
    """Return (times, levels_db) of the hits in one isolated drum piece."""
    import librosa
    import numpy as np
    from scipy.ndimage import maximum_filter1d, median_filter

    empty = (np.zeros(0), np.zeros(0))
    if len(y) < N_FFT or float(np.abs(y).max()) < 1e-4:
        return empty

    # --- onset strength: rise in log energy across the piece's band ---
    mel = librosa.feature.melspectrogram(
        y=y, sr=sr, n_fft=N_FFT, hop_length=HOP, n_mels=24,
        fmin=piece.band[0], fmax=min(piece.band[1], sr / 2), power=1.0)
    ref = float(np.percentile(mel.max(axis=0), 99.5)) or 1.0
    log = np.log1p(100.0 * mel / ref)
    lag = 2
    flux = np.zeros(log.shape[1])
    flux[lag:] = np.maximum(0.0, log[:, lag:] - log[:, :-lag]).mean(axis=0)

    fps = sr / HOP
    width = max(3, int(round(piece.gap * fps)) | 1)
    local = median_filter(flux, size=int(0.5 * fps) | 1)
    peaks = np.flatnonzero((flux == maximum_filter1d(flux, size=width))
                           & (flux > local + 0.10 * np.percentile(flux, 99.5) + 0.02))
    if not len(peaks):
        return empty

    # --- pin each hit to the start of its attack, on a 1 ms envelope ---
    env, ms = _envelope(y, sr, piece.band)
    times, levels, rises = [], [], []
    for frame in peaks:
        c = int(frame * HOP / sr / ms)
        a, b = max(0, c - 15), min(len(env), c + 35)
        if b - a < 5:
            continue
        top = a + int(np.argmax(env[a:b]))
        peak = env[top]
        i = top
        while i > max(0, top - 40) and env[i - 1] > 0.2 * peak:
            i -= 1
        before = env[max(0, i - 30): max(1, i - 4)]
        times.append(i * ms)
        levels.append(peak)
        rises.append(peak / (float(before.mean()) + 1e-6) if len(before) else 99.0)
    if not times:
        return empty
    times, levels = np.array(times), _db(np.array(levels))
    loud = np.percentile(levels, 90)
    keep = (levels > loud + piece.floor_db) & (np.array(rises) > 1.8)
    times, levels = times[keep], levels[keep]

    # --- one hit per gap, keeping the louder of any double trigger ---
    out = []
    for t, lv in sorted(zip(times, levels)):
        if out and t - out[-1][0] < piece.gap:
            if lv > out[-1][1] + 6.0:
                out[-1] = (t, lv)
            continue
        out.append((t, lv))
    if not out:
        return empty
    return np.array([o[0] for o in out]), np.array([o[1] for o in out])


def _one_hand_cymbal(found, window=0.025):
    """Hi-hat and ride share a hand, and the splitter often puts one stroke in
    both stems. Where they coincide, keep only the louder."""
    import numpy as np
    if not all(len(found.get(p, ((),))[0]) for p in ("hihat", "ride")):
        return
    (ht, hl), (rt, rl) = found["hihat"], found["ride"]
    keep_h, keep_r = np.ones(len(ht), bool), np.ones(len(rt), bool)
    for r, t in enumerate(rt):
        h = int(np.argmin(np.abs(ht - t)))
        if abs(ht[h] - t) <= window:
            if rl[r] > hl[h]:
                keep_h[h] = False
            else:
                keep_r[r] = False
    found["hihat"], found["ride"] = (ht[keep_h], hl[keep_h]), (rt[keep_r], rl[keep_r])


def _align(found, window=0.022):
    """Give hits struck together one shared time so they line up as a column."""
    import numpy as np
    flat = sorted((float(t), pid, k) for pid, (ts, _) in found.items()
                  for k, t in enumerate(ts))
    new = {pid: np.array(ts, dtype=float) for pid, (ts, _) in found.items()}
    i = 0
    while i < len(flat):
        j, seen = i, set()
        while j < len(flat) and flat[j][0] - flat[i][0] <= window and flat[j][1] not in seen:
            seen.add(flat[j][1])
            j += 1
        mid = float(np.median([f[0] for f in flat[i:j]]))
        for _, pid, k in flat[i:j]:
            new[pid][k] = mid
        i = j
    return {pid: (new[pid], found[pid][1]) for pid in found}


def transcribe(paths: dict, kit_path) -> dict:
    """{piece id: wav path} -> {"duration", "pieces": [{id, name, short, hits}]}.

    `kit_path` is the un-split drums the pieces came from. Each hit is
    [time in seconds, strength 0..1].
    """
    import numpy as np

    kit, kit_sr = _load_mono(kit_path)
    duration = len(kit) / kit_sr
    found = {}
    for piece in PIECES:
        if piece.id not in paths:
            continue
        y, sr = _load_mono(paths[piece.id])
        times, levels = detect_hits(y, sr, piece)
        if len(times):
            env, ms = _envelope(kit, kit_sr, piece.band)
            share, rise = _evidence(times, levels, env, ms)
            audible = float(_db(np.percentile(env, 99.5))) + MIN_LEVEL_DB
            real = (share >= piece.share_db) & (rise >= MIN_RISE) & (levels >= audible)
            times, levels = times[real], levels[real]
        found[piece.id] = (times, levels)
    _one_hand_cymbal(found)
    found = _align(found)

    rows = []
    for piece in PIECES:
        times, levels = found.get(piece.id, ((), ()))
        if not len(times):
            continue
        loud = float(np.percentile(levels, 90))
        strength = np.clip(1.0 + (levels - loud) / 24.0, 0.05, 1.0)
        rows.append({"id": piece.id, "name": piece.name, "short": piece.short,
                     "hits": [[round(float(t), 3), round(float(s), 2)]
                              for t, s in zip(times, strength)]})
    return {"duration": round(duration, 3), "pieces": rows}


def steady_grid(pieces, bpm):
    """Fit one constant tempo to the hits: {"bpm", "period", "first"} or None.

    The studio's tracked beats wobble by tens of ms, which would put correctly
    timed notes in the wrong place in the bar. Most recorded music follows a
    click, so look for a tempo near `bpm` whose 16th notes the hits really sit
    on. If nothing fits well (live or drifting tempo) return None: no bar lines
    are better than misleading ones. `first` is a likely beat 1; the studio's
    "Beat 1" buttons shift it.
    """
    import numpy as np

    rows = {p["id"]: np.array(p["hits"], dtype=float) for p in pieces}
    used = [rows[k] for k in ("kick", "snare", "hihat") if k in rows]
    if not bpm or not used:
        return None
    t, w = np.concatenate(used).T
    if len(t) < 40:
        return None
    tempos = np.arange(bpm * 0.95, bpm * 1.05, 0.002)
    fit = np.concatenate([
        np.exp(2j * np.pi * t * (tempos[i:i + 250, None] * 4 / 60)) @ w
        for i in range(0, len(tempos), 250)]) / w.sum()
    best = int(np.argmax(np.abs(fit)))
    strength = abs(fit[best])
    chance = np.sqrt(np.log(len(tempos)) / len(t))     # what scattered hits would reach
    if strength < 0.35 or strength < 2.5 * chance:
        return None
    sixteenth = 15.0 / float(tempos[best])
    phase = (float(np.angle(fit[best])) / (2 * np.pi)) % 1.0 * sixteenth

    # beat 1: the 16th where kicks fall on 1 (and 3) and snares on 2 and 4
    def by_slot(pid):
        out = np.zeros(16)
        for time, level in rows.get(pid, ()):
            out[int(round((time - phase) / sixteenth)) % 16] += level
        return out / max(out.sum(), 1e-9)
    kick, snare = by_slot("kick"), by_slot("snare")
    score = [kick[k] + 0.5 * kick[(k + 8) % 16] + snare[(k + 4) % 16] + snare[(k + 12) % 16]
             for k in range(16)]
    return {"bpm": round(float(tempos[best]), 2), "period": round(4 * sixteenth, 6),
            "first": round(phase + int(np.argmax(score)) * sixteenth, 4)}


# ---- project plumbing -----------------------------------------------------
def _stem_path(proj, stem) -> Path:
    base = projects.project_dir(proj["id"]).resolve()
    path = (base / (stem.get("_rel") or f"stems/{stem['id']}.wav")).resolve()
    return path if base in path.parents and path.exists() else None


def _drum_sources(proj):
    """(paths by piece, drums.wav path) for whatever this project has on disk."""
    stems = {s["id"]: s for s in proj.get("stems", [])}
    pieces = {}
    for piece in PIECES:
        for sid in piece.sources:
            path = _stem_path(proj, stems[sid]) if sid in stems else None
            if path:
                pieces[piece.id] = path
                break
    drums = _stem_path(proj, stems["drums"]) if "drums" in stems else None
    if not (drums and "kick" in pieces and "snare" in pieces):
        pieces = {}                      # not a complete drum breakdown
    return pieces, drums


def _signature(proj) -> str:
    pieces, drums = _drum_sources(proj)
    files = sorted(pieces.values()) + ([drums] if drums else [])
    return "|".join(f"{p.name}:{p.stat().st_size}:{int(p.stat().st_mtime)}" for p in files)


def cached(proj):
    path = projects.project_dir(proj["id"]) / CACHE_NAME
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if data.get("version") != VERSION or data.get("signature") != _signature(proj):
        return None
    return data


def _split_drums(drums: Path, work: Path, model_dir: str) -> dict:
    from .pipeline import ModelUnavailable, Pipeline
    try:
        # A fresh Pipeline each time: audio-separator keeps the output folder it
        # was first given, so a shared one would write into another song's folder.
        files = Pipeline(model_dir)._separate(DRUMSEP_MODEL, str(drums), str(work))
    except ModelUnavailable as e:
        raise DrumTabError(f"The drum splitting model could not be loaded: {e}")
    finally:
        try:
            import gc
            import torch
            gc.collect()
            torch.cuda.empty_cache()
        except Exception:
            pass
    by_label = {}
    for f in files:
        m = re.search(r"\(([^()]+)\)_", Path(f).name)
        if m:
            by_label[m.group(1).lower()] = Path(f)
    return {p.id: by_label[s] for p in PIECES for s in p.sources if s in by_label}


def build(proj, model_dir: str, report=lambda message: None) -> dict:
    pieces, drums = _drum_sources(proj)
    if not drums:
        raise DrumTabError("This song has no separated drums yet. Run a separation first.")
    signature = _signature(proj)
    pdir = projects.project_dir(proj["id"])
    work = pdir / ".drumtab-work"
    try:
        if not pieces:
            report("Splitting the drums into kick, snare, hi-hat, toms and cymbals…")
            shutil.rmtree(work, ignore_errors=True)
            work.mkdir(parents=True)
            pieces = _split_drums(drums, work, model_dir)
            if not pieces:
                raise DrumTabError("The drum splitting model produced no drum pieces.")
        report("Finding the hits…")
        data = transcribe(pieces, drums)
    finally:
        shutil.rmtree(work, ignore_errors=True)
    data["grid"] = steady_grid(data["pieces"], (proj.get("analysis") or {}).get("bpm"))
    data.update(version=VERSION, signature=signature)
    tmp = pdir / (CACHE_NAME + ".tmp")
    tmp.write_text(json.dumps(data, separators=(",", ":")), encoding="utf-8")
    tmp.replace(pdir / CACHE_NAME)
    return data


# ---- background jobs ------------------------------------------------------
_JOBS: dict = {}                 # pid -> {"state": "working"|"error", "message"}
_LOCK = threading.Lock()
_ONE_AT_A_TIME = threading.Lock()   # the splitting model needs the GPU to itself


def status(proj) -> dict:
    with _LOCK:
        job = _JOBS.get(proj["id"])
        if job:
            return dict(job)
    data = cached(proj)
    if data:
        return {"state": "ready", "duration": data["duration"],
                "grid": data["grid"], "pieces": data["pieces"]}
    return {"state": "none"}


def start(proj, model_dir: str) -> dict:
    pid = proj["id"]
    with _LOCK:
        if _JOBS.get(pid, {}).get("state") == "working":
            return dict(_JOBS[pid])
        _JOBS.pop(pid, None)         # a retry clears the last error
    if cached(proj):
        return status(proj)
    with _LOCK:
        _JOBS[pid] = {"state": "working", "message": "Waiting for the GPU…"}

    def report(message):
        with _LOCK:
            _JOBS[pid] = {"state": "working", "message": message}

    def work():
        try:
            with _ONE_AT_A_TIME:
                build(proj, model_dir, report)
            with _LOCK:
                _JOBS.pop(pid, None)
        except Exception as e:
            if not isinstance(e, DrumTabError):
                traceback.print_exc()
            first = (str(e).splitlines() or [type(e).__name__])[0]
            with _LOCK:
                _JOBS[pid] = {"state": "error", "message": first[:200]}

    threading.Thread(target=work, daemon=True).start()
    return status(proj)
