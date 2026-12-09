"""Restore extracted video last-frame color balance and crisp micro-detail.

Usage:
    python frameRestore.py <target_png> <anchor_png> [chain|standalone]

Applies:
1. Float32 CIELab processing with edge-preserving 4:2:0 chroma bilateral smoothing
   to eliminate chroma blocking and 8-bit shadow posterization.
2. Adaptive dark/flat-region deblocking on L to smooth H.264 8x8 macroblocking in
   dark garments (e.g., black dresses) without blurring sharp edges or skin pores.
3. Clamped Reinhard LAB transfer against anchor_png (eliminates iterative
   magenta/blue cast and contrast collapse across chained generations).
   In `standalone` mode, color transfer is skipped if a hard scene cut is detected.
4. Halo-free midtone/highlight micro-detail recovery strictly clamped to the
   local 3x3 luminance neighborhood (never amplifies dark blocks or creates edge halos).
5. Subtle deterministic triangular-PDF dither before encoding lossless 8-bit PNG.
"""
import sys
import cv2
import numpy as np


def restore_frame(bgr: np.ndarray, anchor_bgr: np.ndarray, is_chain: bool = True) -> np.ndarray:
    if anchor_bgr.shape[:2] != bgr.shape[:2]:
        interp = cv2.INTER_AREA if (anchor_bgr.shape[0] > bgr.shape[0] or anchor_bgr.shape[1] > bgr.shape[1]) else cv2.INTER_CUBIC
        anchor_bgr = cv2.resize(anchor_bgr, (bgr.shape[1], bgr.shape[0]), interpolation=interp)

    # Work in float32 CIELab (L in [0, 100], a/b in [-127, 127]) so dark gradients
    # never suffer 8-bit integer rounding steps between passes.
    src_lab = cv2.cvtColor(bgr.astype(np.float32) / 255.0, cv2.COLOR_BGR2LAB)
    ref_lab = cv2.cvtColor(anchor_bgr.astype(np.float32) / 255.0, cv2.COLOR_BGR2LAB)

    # 1. Edge-preserving chroma cleanup removes 4:2:0 chroma block boundaries without color bleed
    src_lab[:, :, 1] = cv2.bilateralFilter(src_lab[:, :, 1], 7, 9.0, 5.0)
    src_lab[:, :, 2] = cv2.bilateralFilter(src_lab[:, :, 2], 7, 9.0, 5.0)

    # 2. Dark & flat-region deblocking smooths 8x8 DCT quantization steps while preserving crisp edges
    L0 = src_lab[:, :, 0]
    L_deb = cv2.bilateralFilter(L0, 11, 3.2, 5.0)
    hf0 = np.abs(L0 - cv2.GaussianBlur(L0, (0, 0), 1.0))
    local_act = cv2.GaussianBlur(hf0, (0, 0), 2.5)
    shadow_w = np.clip((42.0 - L0) / 26.0, 0.15, 1.0)
    flat_w = np.clip(1.0 - local_act / 2.2, 0.0, 0.92)
    deb_w = shadow_w * flat_w
    src_lab[:, :, 0] = L0 * (1.0 - deb_w) + L_deb * deb_w

    # 3. Scene-continuity safety guard when standalone get_last_frame compares frame N-1 to frame 0
    dL = abs(float(src_lab[:, :, 0].mean() - ref_lab[:, :, 0].mean()))
    dA = abs(float(src_lab[:, :, 1].mean() - ref_lab[:, :, 1].mean()))
    dB = abs(float(src_lab[:, :, 2].mean() - ref_lab[:, :, 2].mean()))
    apply_color = is_chain or (dL < 12.6 and dA < 14.0 and dB < 20.0)

    out_lab = src_lab.copy()
    if apply_color:
        # Blend strongly on a/b chroma (white balance) and conservatively on L (contrast/brightness)
        for ch, blend, lo, hi, bounds in (
            (0, 0.72, 0.80, 1.25, (0.0, 100.0)),
            (1, 0.90, 0.75, 1.35, (-127.0, 127.0)),
            (2, 0.90, 0.75, 1.35, (-127.0, 127.0)),
        ):
            sm = float(src_lab[:, :, ch].mean())
            ss = float(src_lab[:, :, ch].std())
            rm = float(ref_lab[:, :, ch].mean())
            rs = float(ref_lab[:, :, ch].std())
            if ss < 1e-3:
                matched = np.full_like(src_lab[:, :, ch], rm)
            else:
                gain = float(np.clip(rs / ss, lo, hi))
                matched = (src_lab[:, :, ch] - sm) * gain + rm
            out_lab[:, :, ch] = np.clip(
                src_lab[:, :, ch] * (1.0 - blend) + matched * blend,
                bounds[0],
                bounds[1],
            )

    # 4. Halo-free micro-detail recovery on midtones/highlights only (suppressed in dark shadows
    #    and steep edges, and strictly clamped inside [local_min_3x3, local_max_3x3]).
    L = out_lab[:, :, 0]
    k3 = np.ones((3, 3), np.uint8)
    l_min = cv2.erode(L, k3)
    l_max = cv2.dilate(L, k3)
    l_range = l_max - l_min

    ref_mask = (ref_lab[:, :, 0] > 24.0).astype(np.float32)
    cur_mask = (L > 24.0).astype(np.float32)
    ref_lap_map = cv2.Laplacian(ref_lab[:, :, 0], cv2.CV_32F) ** 2
    cur_lap_map = cv2.Laplacian(L, cv2.CV_32F) ** 2
    anchor_lap = float((ref_lap_map * ref_mask).sum() / max(1.0, ref_mask.sum()))
    cur_lap = float((cur_lap_map * cur_mask).sum() / max(1.0, cur_mask.sum()))

    if anchor_lap >= 1.0 and cur_lap >= 0.4:
        ratio = float(np.sqrt(anchor_lap / cur_lap))
        detail_strength = float(np.clip((ratio - 1.0) * 1.2 + 0.14, 0.12, 0.75))
        blur1 = cv2.GaussianBlur(L, (0, 0), 0.75)
        hf = L - blur1
        # Soft noise coring without wide bandpass halo lobes
        hf_clean = np.sign(hf) * np.maximum(0.0, np.abs(hf) - 0.14)
        shadow_cut = np.clip((L - 22.0) / 14.0, 0.0, 1.0)
        edge_safe = np.clip(1.0 - np.maximum(0.0, l_range - 14.0) / 16.0, 0.15, 1.0)
        delta = np.clip(hf_clean * shadow_cut * edge_safe * detail_strength, -5.5, 5.5)
        out_lab[:, :, 0] = np.clip(np.clip(L + delta, l_min, l_max), 0.0, 100.0)

    out_bgr = np.clip(cv2.cvtColor(out_lab, cv2.COLOR_LAB2BGR), 0.0, 1.0) * 255.0
    rng = np.random.default_rng(1337)
    dither = (rng.random(out_bgr.shape, dtype=np.float32) - rng.random(out_bgr.shape, dtype=np.float32)) * 0.55
    nz = (out_bgr > 0.5).astype(np.float32)
    return np.clip(np.round(out_bgr + dither * nz), 0, 255).astype(np.uint8)


def main() -> int:
    if len(sys.argv) < 3:
        sys.stderr.write("Usage: frameRestore.py <target_png> <anchor_png> [chain|standalone]\n")
        return 2
    target_path, anchor_path = sys.argv[1], sys.argv[2]
    mode = sys.argv[3].strip().lower() if len(sys.argv) > 3 else "chain"
    is_chain = mode != "standalone"

    bgr = cv2.imread(target_path, cv2.IMREAD_COLOR)
    anchor_bgr = cv2.imread(anchor_path, cv2.IMREAD_COLOR)
    if bgr is None or anchor_bgr is None:
        sys.stderr.write("Failed to load target or anchor image.\n")
        return 1

    restored = restore_frame(bgr, anchor_bgr, is_chain=is_chain)
    ok = cv2.imwrite(target_path, restored, [cv2.IMWRITE_PNG_COMPRESSION, 3])
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
