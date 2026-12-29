"""Estimate the visible radial bundle count of a circular brush disk.

The input is one orthographic view (front-facing disk) with an observed center
and outer radius in original image pixels.  Brightness is sampled on multiple
concentric rings, detrended in the angular Fourier domain, and scored by
angular periodicity, radial phase coherence and angular coverage.  Only
deterministic OpenCV/NumPy math is used; no learned model or fixture-specific
constants are involved.
"""
from __future__ import annotations

import math
from typing import Dict, Optional, Tuple

import cv2
import numpy as np

MIN_COUNT = 6
MAX_COUNT = 48
MIN_RADIUS = 16.0
ANGULAR_SAMPLES = 512
QUICK_ANGULAR_SAMPLES = 256
LOW_HARMONIC_CUT = 5
RING_INNER = 0.33
RING_OUTER = 0.92

# Center search is bounded to a small fraction of radius; offsets larger than
# a few percent of the disk radius are either a different projection center or
# have no trustworthy radial phase.
CENTER_COARSE = 0.04
CENTER_FINE = (0.02, 0.01)
CENTER_OFFSET_LIMIT = 0.085

# Decision thresholds are relative quantities (normalized amplitude, coherence
# and coverage), so image brightness and contrast scale do not change them.
MIN_COHERENCE = 0.55
MIN_PROMINENCE = 4.0
MIN_MODULATION = 0.10
MIN_RING_SUPPORT = 0.45
MIN_PERIODICITY = 0.30
FUNDAMENTAL_FRACTION = 0.35
SECTOR_ACTIVE_FRACTION = 0.15

_BINS_FULL = np.arange(ANGULAR_SAMPLES // 2 + 1, dtype=np.float64)
_BINS_QUICK = np.arange(QUICK_ANGULAR_SAMPLES // 2 + 1, dtype=np.float64)
_PERIOD_COS_FULL = np.stack([
    np.cos(2.0 * math.pi * _BINS_FULL / k)
    for k in range(MIN_COUNT, MAX_COUNT + 1)
])
_PERIOD_COS_QUICK = np.stack([
    np.cos(2.0 * math.pi * _BINS_QUICK / k)
    for k in range(MIN_COUNT, MAX_COUNT + 1)
])


def _grayscale(view) -> Optional[np.ndarray]:
    rgb = getattr(view, "rgb", None)
    if rgb is None:
        return None
    arr = np.asarray(rgb)
    if arr.ndim == 2:
        gray = arr
    elif arr.ndim == 3 and arr.shape[2] >= 3:
        gray = cv2.cvtColor(np.ascontiguousarray(arr[:, :, :3]), cv2.COLOR_RGB2GRAY)
    else:
        return None
    if gray.dtype != np.uint8:
        gray = np.asarray(gray, dtype=np.float32)
        if float(gray.max(initial=0.0)) <= 1.5:
            gray = gray * 255.0
    else:
        gray = gray.astype(np.float32)
    if gray.ndim != 2 or gray.shape[0] < 8 or gray.shape[1] < 8:
        return None
    return gray


def _polar(gray: np.ndarray, cx: float, cy: float, radius: float,
           nth: int, nr: int) -> np.ndarray:
    theta = np.linspace(0.0, 2.0 * math.pi, nth, endpoint=False, dtype=np.float32)
    radii = np.linspace(RING_INNER * radius, RING_OUTER * radius, nr,
                        dtype=np.float32)
    map_x = cx + radii[:, None] * np.cos(theta)[None, :]
    map_y = cy + radii[:, None] * np.sin(theta)[None, :]
    return cv2.remap(gray, map_x.astype(np.float32), map_y.astype(np.float32),
                     cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)


def _inside_annulus(cx: float, cy: float, radius: float,
                    width: int, height: int) -> bool:
    margin = RING_OUTER * radius
    return (cx - margin >= 0.0 and cy - margin >= 0.0
            and cx + margin <= width - 1.0 and cy + margin <= height - 1.0)


def _quick_score(gray: np.ndarray, cx: float, cy: float,
                 radius: float) -> float:
    nr = int(np.clip(round(radius * 0.25), 6, 12))
    polar = _polar(gray, cx, cy, radius, QUICK_ANGULAR_SAMPLES, nr)
    spec = np.fft.rfft(polar, axis=1)
    spec[:, :LOW_HARMONIC_CUT] = 0.0
    coh_amp = np.abs(spec.mean(axis=0)) * (2.0 / QUICK_ANGULAR_SAMPLES)
    residual = np.fft.irfft(spec, n=QUICK_ANGULAR_SAMPLES, axis=1)
    rms = float(np.sqrt(np.mean(residual * residual))) + 1e-6
    coeffs = coh_amp[MIN_COUNT:MAX_COUNT + 1]
    if coeffs.size == 0:
        return 0.0
    power = np.sum(np.abs(spec) ** 2, axis=0)
    total = float(np.sum(power)) + 1e-9
    periodicity = np.maximum(_PERIOD_COS_QUICK @ power / total, 0.0)
    return float(np.max(coeffs * periodicity)) / rms


def _find_center(gray: np.ndarray, cx: float, cy: float,
                 radius: float) -> Tuple[float, float]:
    h, w = gray.shape[:2]
    best_x, best_y = cx, cy
    best = _quick_score(gray, cx, cy, radius)
    limit = CENTER_OFFSET_LIMIT * radius
    for dy in (-CENTER_COARSE, 0.0, CENTER_COARSE):
        for dx in (-CENTER_COARSE, 0.0, CENTER_COARSE):
            if dx == 0.0 and dy == 0.0:
                continue
            nx, ny = cx + dx * radius, cy + dy * radius
            if max(abs(nx - cx), abs(ny - cy)) > limit + 1e-6:
                continue
            if not _inside_annulus(nx, ny, radius, w, h):
                continue
            score = _quick_score(gray, nx, ny, radius)
            if score > best * 1.03:
                best, best_x, best_y = score, nx, ny
    for step in CENTER_FINE:
        base_x, base_y = best_x, best_y
        for dy in (-step, 0.0, step):
            for dx in (-step, 0.0, step):
                if dx == 0.0 and dy == 0.0:
                    continue
                nx, ny = base_x + dx * radius, base_y + dy * radius
                if max(abs(nx - cx), abs(ny - cy)) > limit + 1e-6:
                    continue
                if not _inside_annulus(nx, ny, radius, w, h):
                    continue
                score = _quick_score(gray, nx, ny, radius)
                if score > best * 1.01:
                    best, best_x, best_y = score, nx, ny
    return best_x, best_y


def _analyze(gray: np.ndarray, cx: float, cy: float,
             radius: float) -> Optional[Dict[str, object]]:
    nr = int(np.clip(round(radius * 0.55), 14, 40))
    polar = _polar(gray, cx, cy, radius, ANGULAR_SAMPLES, nr)
    spec = np.fft.rfft(polar, axis=1)
    spec[:, :LOW_HARMONIC_CUT] = 0.0
    residual = np.fft.irfft(spec, n=ANGULAR_SAMPLES, axis=1)
    ring_rms = np.sqrt(np.mean(residual * residual, axis=1))
    rms_median = float(np.median(ring_rms)) + 1e-6
    if rms_median < 0.25:
        return None

    amp_complex = spec * (2.0 / ANGULAR_SAMPLES)
    amp = np.abs(amp_complex)
    coherent = amp_complex.mean(axis=0)
    coherent_amp = np.abs(coherent)
    mean_amp = amp.mean(axis=0) + 1e-9
    coherence = coherent_amp / mean_amp
    spectrum_floor = float(np.median(
        coherent_amp[MIN_COUNT:MAX_COUNT + 1])) + 1e-9

    phases = amp_complex / (amp + 1e-12)
    coherent_phase = coherent / (coherent_amp + 1e-12)
    aligned = np.real(phases * np.conj(coherent_phase[None, :]))
    support = np.mean((aligned > 0.70) & (amp > 0.25 * mean_amp[None, :]),
                      axis=0)

    # Exact fractional period autocorrelation from the angular power spectrum:
    # corr(2*pi/k) = sum_b P[b]*cos(2*pi*b/k) / sum_b P[b].
    power = np.sum(np.abs(spec) ** 2, axis=0)
    total_power = float(np.sum(power)) + 1e-9
    periodicity = np.zeros(MAX_COUNT + 1, dtype=np.float64)
    periodicity[MIN_COUNT:MAX_COUNT + 1] = (
        _PERIOD_COS_FULL @ power / total_power)

    # Angular energy distribution verifies the pattern spans the whole disk,
    # rejecting truncated arcs or isolated occluder marks.
    theta_energy = np.mean(residual * residual, axis=0)
    active_by_m: Dict[int, int] = {}
    for sectors in (6, 7, 8):
        owner = (np.arange(ANGULAR_SAMPLES) * sectors) // ANGULAR_SAMPLES
        sums = np.bincount(owner, weights=theta_energy, minlength=sectors)
        counts = np.bincount(owner, minlength=sectors)
        sec_rms = np.sqrt(sums / np.maximum(counts, 1)) + 1e-12
        threshold = SECTOR_ACTIVE_FRACTION * float(sec_rms.max())
        active_by_m[sectors] = int(np.sum(sec_rms >= threshold))

    return {
        "A": coherent_amp,
        "Q": coherence,
        "support": support,
        "periodicity": periodicity,
        "floor": spectrum_floor,
        "rms": rms_median,
        "active": active_by_m,
    }


def _sector_requirement(k: int) -> Tuple[int, int]:
    sectors = min(k, 8)
    # A full periodic disk illuminates every sector; tolerate one weak sector
    # only for the 7/8-sector partitions, never a truncated 3/4 arc.
    needed = sectors
    return sectors, needed


def _select_count(metrics: Dict[str, object], radius: float) -> Optional[int]:
    max_by_resolution = min(MAX_COUNT, int(math.floor(radius)))
    if max_by_resolution < MIN_COUNT:
        return None
    amp: np.ndarray = metrics["A"]
    coherence: np.ndarray = metrics["Q"]
    support: np.ndarray = metrics["support"]
    periodicity: np.ndarray = metrics["periodicity"]
    floor = float(metrics["floor"])
    rms = float(metrics["rms"])
    active: Dict[int, int] = metrics["active"]

    best_global = int(np.argmax(amp[MIN_COUNT:MAX_COUNT + 1])) + MIN_COUNT
    allowed_peak = float(np.max(amp[MIN_COUNT:max_by_resolution + 1]))
    if best_global > max_by_resolution and float(amp[best_global]) > allowed_peak * 1.05:
        # The dominant period is finer than this pixel resolution can resolve.
        return None
    if allowed_peak <= 1e-6:
        return None

    valid = []
    for k in range(MIN_COUNT, max_by_resolution + 1):
        if not (amp[k] >= amp[k - 1] and amp[k] >= amp[k + 1]):
            continue
        if float(amp[k]) < FUNDAMENTAL_FRACTION * allowed_peak:
            continue
        if float(coherence[k]) < MIN_COHERENCE:
            continue
        if float(amp[k]) / floor < MIN_PROMINENCE:
            continue
        if float(amp[k]) / (math.sqrt(2.0) * rms) < MIN_MODULATION:
            continue
        if float(support[k]) < MIN_RING_SUPPORT:
            continue
        if float(periodicity[k]) < MIN_PERIODICITY:
            continue
        sectors, needed = _sector_requirement(k)
        if active[sectors] < needed:
            continue
        valid.append(k)
    if not valid:
        return None
    # A sharp pulse train also has peaks at 2k, 3k, ...; the lowest valid strong
    # peak is the fundamental visible bundle count, not a harmonic multiple.
    return int(min(valid))


def estimate_radial_count(view, u: float, v: float,
                          radius_px: float) -> Optional[int]:
    """Return the visible radial bundle count (6..48) or None if unsupported.

    The view exposes an RGB array as view.rgb; u, v and radius_px are the
    observed disk center and outer radius in that image's raw pixel
    coordinates.
    """
    try:
        cx = float(u)
        cy = float(v)
        radius = float(radius_px)
    except (TypeError, ValueError):
        return None
    if not (math.isfinite(cx) and math.isfinite(cy) and math.isfinite(radius)):
        return None
    if radius < MIN_RADIUS:
        return None
    gray = _grayscale(view)
    if gray is None:
        return None
    h, w = gray.shape[:2]
    if not _inside_annulus(cx, cy, radius, w, h):
        return None
    best_x, best_y = _find_center(gray, cx, cy, radius)
    metrics = _analyze(gray, best_x, best_y, radius)
    if metrics is None:
        return None
    return _select_count(metrics, radius)
