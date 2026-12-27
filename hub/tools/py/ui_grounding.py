# Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
"""
Local Visual UI Grounding Engine (OmniParser v2 MIT icon_detect_v3 ONNX + OpenCV Multi-Scale Control Detector).
Converts DOM-less / UIA3-blind screenshots (DirectX/Unity/Godot games, custom Skia/Flutter/Canvas views)
into compact Set-of-Mark [ref, kind, cx, cy, w, h] interactive bounding boxes with idle GPU cache eviction.
"""
import json
import os
import sys
import time

# Warm-pool global ONNX session cache with 180s idle auto-unload to free GPU VRAM
_ONNX_CACHE = {"session": None, "model_path": "", "last_used": 0.0, "provider": "cpu"}
_IDLE_UNLOAD_SEC = 180.0


def _maybe_evict_idle_onnx(force=False):
    now = time.time()
    if _ONNX_CACHE["session"] is not None:
        if force or (now - _ONNX_CACHE["last_used"] > _IDLE_UNLOAD_SEC):
            _ONNX_CACHE["session"] = None
            _ONNX_CACHE["model_path"] = ""


def _iou(a, b):
    ax1, ay1, ax2, ay2 = a[0], a[1], a[0] + a[2], a[1] + a[3]
    bx1, by1, bx2, by2 = b[0], b[1], b[0] + b[2], b[1] + b[3]
    ix1, iy1 = max(ax1, bx1), max(ay1, by1)
    ix2, iy2 = min(ax2, bx2), min(ay2, by2)
    iw, ih = max(0, ix2 - ix1), max(0, iy2 - iy1)
    inter = iw * ih
    if inter <= 0:
        return 0.0
    union = (a[2] * a[3]) + (b[2] * b[3]) - inter
    return inter / max(1.0, float(union))


def _nms_boxes(candidates, iou_thresh=0.45, max_boxes=120):
    # candidates: list of dict {x, y, w, h, score, kind, label?}
    ordered = sorted(candidates, key=lambda c: c.get("score", 0.5), reverse=True)
    kept = []
    for cand in ordered:
        rect_c = (cand["x"], cand["y"], cand["w"], cand["h"])
        overlap = False
        for k in kept:
            rect_k = (k["x"], k["y"], k["w"], k["h"])
            if _iou(rect_c, rect_k) > iou_thresh:
                overlap = True
                break
        if not overlap:
            kept.append(cand)
            if len(kept) >= max_boxes:
                break
    # Sort in natural top-to-bottom, left-to-right reading order (row bands of 28px)
    kept.sort(key=lambda b: (b["y"] // 28, b["x"]))
    return kept


def _try_omniparser_onnx(img_bgr, model_path, max_boxes):
    import cv2
    import numpy as np
    import onnxruntime as ort

    _maybe_evict_idle_onnx(force=False)
    if _ONNX_CACHE["session"] is None or _ONNX_CACHE["model_path"] != model_path:
        avail = ort.get_available_providers()
        providers = [p for p in ["CUDAExecutionProvider", "DmlExecutionProvider", "CPUExecutionProvider"] if p in avail]
        sess = ort.InferenceSession(model_path, providers=providers or ["CPUExecutionProvider"])
        _ONNX_CACHE["session"] = sess
        _ONNX_CACHE["model_path"] = model_path
        _ONNX_CACHE["provider"] = sess.get_providers()[0]

    _ONNX_CACHE["last_used"] = time.time()
    sess = _ONNX_CACHE["session"]
    inp = sess.get_inputs()[0]
    ih, iw = img_bgr.shape[:2]
    target_sz = 640
    if isinstance(inp.shape, (list, tuple)) and len(inp.shape) == 4 and isinstance(inp.shape[2], int):
        target_sz = inp.shape[2]

    resized = cv2.resize(img_bgr, (target_sz, target_sz))
    rgb = cv2.cvtColor(resized, cv2.COLOR_BGR2RGB).astype(np.float32) / 255.0
    blob = np.transpose(rgb, (2, 0, 1))[None, ...]
    outputs = sess.run(None, {inp.name: blob})
    pred = np.squeeze(outputs[0])
    if pred.ndim == 2 and pred.shape[0] < pred.shape[1] and pred.shape[0] <= 84:
        pred = pred.T

    sx, sy = iw / float(target_sz), ih / float(target_sz)
    cands = []
    for row in pred:
        if len(row) < 5:
            continue
        conf = float(np.max(row[4:]))
        if conf < 0.25:
            continue
        cx, cy, bw, bh = float(row[0]) * sx, float(row[1]) * sy, float(row[2]) * sx, float(row[3]) * sy
        x = max(0, int(round(cx - bw / 2.0)))
        y = max(0, int(round(cy - bh / 2.0)))
        w = min(iw - x, max(8, int(round(bw))))
        h = min(ih - y, max(8, int(round(bh))))
        cands.append({"x": x, "y": y, "w": w, "h": h, "score": round(conf, 3), "kind": "ui_control"})

    return _nms_boxes(cands, iou_thresh=0.45, max_boxes=max_boxes), f"omniparser-onnx:{_ONNX_CACHE['provider']}"


def _detect_opencv_multiscale(img_bgr, max_boxes=100):
    import cv2
    import numpy as np

    ih, iw = img_bgr.shape[:2]
    screen_area = float(max(1, iw * ih))
    gray = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2GRAY)

    # Pass 1: Multi-scale Canny + morphological closing for buttons, inputs & icon frames
    blurred = cv2.GaussianBlur(gray, (3, 3), 0)
    edges = cv2.Canny(blurred, 45, 135)
    kernel_btn = cv2.getStructuringElement(cv2.MORPH_RECT, (5, 3))
    closed = cv2.morphologyEx(edges, cv2.MORPH_CLOSE, kernel_btn, iterations=1)

    # Pass 2: Adaptive threshold for flat-design cards, pills & dark/light theme icons
    adapt = cv2.adaptiveThreshold(
        blurred, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C, cv2.THRESH_BINARY_INV, 15, 4
    )
    combined = cv2.bitwise_or(closed, adapt)

    contours, _ = cv2.findContours(combined, cv2.RETR_TREE, cv2.CHAIN_APPROX_SIMPLE)
    cands = []

    for cnt in contours:
        x, y, w, h = cv2.boundingRect(cnt)
        if w < 14 or h < 14:
            continue
        area = float(w * h)
        if area > screen_area * 0.42 or area < 220:
            continue
        aspect = w / float(max(1, h))
        if aspect > 22.0 or aspect < 0.12:
            continue

        cnt_area = cv2.contourArea(cnt)
        rectangularity = cnt_area / max(1.0, area)

        # Classify control geometry
        if 0.72 <= aspect <= 1.38 and 14 <= w <= 96 and 14 <= h <= 96:
            kind = "icon"
            score = 0.72 + min(0.2, rectangularity * 0.2)
        elif aspect >= 2.6 and 22 <= h <= 76 and w >= 90:
            kind = "input_or_bar" if aspect >= 5.2 else "button"
            score = 0.78 + min(0.18, rectangularity * 0.2)
        elif 1.3 < aspect < 5.2 and 20 <= h <= 84:
            kind = "button"
            score = 0.74 + min(0.18, rectangularity * 0.18)
        elif area >= 3600 and rectangularity >= 0.45:
            kind = "card"
            score = 0.55 + min(0.15, rectangularity * 0.15)
        else:
            continue

        # Contrast check: discard near-uniform background noise boxes
        roi_patch = gray[y:y + h, x:x + w]
        if roi_patch.size == 0 or float(np.std(roi_patch)) < 9.5:
            continue

        cands.append({
            "x": int(x),
            "y": int(y),
            "w": int(w),
            "h": int(h),
            "score": round(float(score), 3),
            "kind": kind
        })

    return _nms_boxes(cands, iou_thresh=0.42, max_boxes=max_boxes), "opencv-multiscale-som"


def _render_som_overlay(img_bgr, elements, output_path):
    import cv2

    canvas = img_bgr.copy()
    ih, iw = canvas.shape[:2]
    for el in elements:
        x, y, w, h = el["x"], el["y"], el["w"], el["h"]
        tag = el["ref"]
        color = (34, 197, 94) if el.get("label") else (56, 189, 248)
        cv2.rectangle(canvas, (x, y), (x + w, y + h), color, 2)
        (tw, th), _ = cv2.getTextSize(tag, cv2.FONT_HERSHEY_SIMPLEX, 0.45, 1)
        ly = max(th + 4, y)
        lx = min(max(0, x), max(0, iw - tw - 6))
        cv2.rectangle(canvas, (lx, ly - th - 4), (lx + tw + 6, ly + 2), color, -1)
        cv2.putText(canvas, tag, (lx + 3, ly - 2), cv2.FONT_HERSHEY_SIMPLEX, 0.45, (15, 23, 42), 1, cv2.LINE_AA)
    cv2.imwrite(output_path, canvas)


def run_grounding(payload):
    t0 = time.time()
    if payload.get("action") == "unload_vram":
        _maybe_evict_idle_onnx(force=True)
        return {"ok": True, "unloaded": True}

    image_path = str(payload.get("imagePath") or "").strip()
    if not image_path or not os.path.exists(image_path):
        return {"ok": False, "error": f"Screenshot not found: {image_path}"}

    import cv2

    img_bgr = cv2.imread(image_path, cv2.IMREAD_COLOR)
    if img_bgr is None:
        return {"ok": False, "error": f"Failed to decode image: {image_path}"}

    ih, iw = img_bgr.shape[:2]
    max_boxes = max(10, min(250, int(payload.get("maxElements") or 90)))
    onnx_model = str(payload.get("onnxModelPath") or os.environ.get("ARKBRIDGE_OMNIPARSER_ONNX") or "").strip()
    ocr_boxes = payload.get("ocrBoxes") or []
    annotated_out = str(payload.get("annotatedOutputPath") or "").strip()

    if onnx_model and os.path.exists(onnx_model):
        try:
            boxes, backend = _try_omniparser_onnx(img_bgr, onnx_model, max_boxes)
        except Exception:
            boxes, backend = _detect_opencv_multiscale(img_bgr, max_boxes)
    else:
        boxes, backend = _detect_opencv_multiscale(img_bgr, max_boxes)

    # Fuse WinRT ZH/EN OCR boxes onto detected visual controls (and add standalone text chips)
    used_ocr = set()
    for b in boxes:
        best_idx = -1
        best_overlap = 0.0
        bx1, by1, bx2, by2 = b["x"], b["y"], b["x"] + b["w"], b["y"] + b["h"]
        for idx, ob in enumerate(ocr_boxes):
            ox = int(ob.get("x", 0))
            oy = int(ob.get("y", 0))
            ow = max(1, int(ob.get("width", ob.get("w", 0))))
            oh = max(1, int(ob.get("height", ob.get("h", 0))))
            ocx, ocy = ox + ow // 2, oy + oh // 2
            if bx1 - 6 <= ocx <= bx2 + 6 and by1 - 6 <= ocy <= by2 + 6:
                overlap = (ow * oh) / max(1.0, float(b["w"] * b["h"]))
                if overlap > best_overlap:
                    best_overlap = overlap
                    best_idx = idx
        if best_idx >= 0:
            used_ocr.add(best_idx)
            b["label"] = str(ocr_boxes[best_idx].get("text") or "").strip()[:80]

    for idx, ob in enumerate(ocr_boxes):
        if idx in used_ocr or len(boxes) >= max_boxes:
            continue
        txt = str(ob.get("text") or "").strip()
        if not txt:
            continue
        ox = max(0, int(ob.get("x", 0)))
        oy = max(0, int(ob.get("y", 0)))
        ow = max(8, int(ob.get("width", ob.get("w", 16))))
        oh = max(8, int(ob.get("height", ob.get("h", 16))))
        boxes.append({
            "x": ox, "y": oy, "w": ow, "h": oh,
            "score": 0.92,
            "kind": "text_chip",
            "label": txt[:80]
        })

    boxes.sort(key=lambda b: (b["y"] // 28, b["x"]))
    boxes = boxes[:max_boxes]

    elements = []
    for i, b in enumerate(boxes):
        ref = f"v{i + 1}"
        el = {
            "ref": ref,
            "kind": b["kind"],
            "center": [int(b["x"] + b["w"] // 2), int(b["y"] + b["h"] // 2)],
            "bounds": [int(b["x"]), int(b["y"]), int(b["w"]), int(b["h"])],
            "x": int(b["x"]),
            "y": int(b["y"]),
            "w": int(b["w"]),
            "h": int(b["h"]),
            "score": b["score"]
        }
        if b.get("label"):
            el["label"] = b["label"]
        elements.append(el)

    if annotated_out:
        try:
            _render_som_overlay(img_bgr, elements, annotated_out)
        except Exception:
            annotated_out = ""

    compact_elements = [
        {
            "ref": e["ref"],
            "kind": e["kind"],
            "center": e["center"],
            "bounds": e["bounds"],
            **({"label": e["label"]} if "label" in e else {})
        }
        for e in elements
    ]

    return {
        "ok": True,
        "backend": backend,
        "imageSize": [iw, ih],
        "durationMs": int(round((time.time() - t0) * 1000)),
        "count": len(compact_elements),
        "annotatedImagePath": annotated_out or None,
        "elements": compact_elements
    }


if __name__ == "__main__":
    import base64
    if len(sys.argv) > 1 and sys.argv[1].strip():
        req = json.loads(base64.b64decode(sys.argv[1]).decode("utf-8"))
    else:
        raw_in = sys.stdin.read()
        req = json.loads(raw_in) if raw_in.strip() else {}
    res = run_grounding(req)
    print("__HUB_JSON__:" + json.dumps(res, ensure_ascii=False), flush=True)
