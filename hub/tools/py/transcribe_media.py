import argparse
import json
import sys


def fmt_srt_ts(seconds: float) -> str:
    ms = int(round(max(0.0, seconds) * 1000))
    h, rem = divmod(ms, 3600000)
    m, rem = divmod(rem, 60000)
    s, ms = divmod(rem, 1000)
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def main() -> int:
    parser = argparse.ArgumentParser(description="Local faster-whisper transcription helper")
    parser.add_argument("--input", required=True)
    parser.add_argument("--model", default="base")
    parser.add_argument("--language", default="")
    parser.add_argument("--format", choices=["text", "srt", "json"], default="text")
    parser.add_argument("--vad", action="store_true")
    args = parser.parse_args()

    try:
        from faster_whisper import WhisperModel
    except Exception as exc:
        print(json.dumps({"ok": False, "error": f"faster-whisper not installed: {exc}", "installHint": "pip install faster-whisper"}, ensure_ascii=False))
        return 2

    device = "cpu"
    compute_type = "int8"
    try:
        import ctranslate2
        if ctranslate2.get_cuda_device_count() > 0:
            device = "cuda"
            compute_type = "float16"
    except Exception:
        pass

    model = WhisperModel(args.model, device=device, compute_type=compute_type)
    segments_iter, info = model.transcribe(
        args.input,
        language=args.language or None,
        vad_filter=bool(args.vad),
        beam_size=5,
    )
    segments = [
        {"id": i + 1, "start": round(seg.start, 2), "end": round(seg.end, 2), "text": seg.text.strip()}
        for i, seg in enumerate(segments_iter)
        if seg.text.strip()
    ]

    if args.format == "srt":
        lines = []
        for s in segments:
            lines.append(f"{s['id']}\n{fmt_srt_ts(s['start'])} --> {fmt_srt_ts(s['end'])}\n{s['text']}\n")
        print("\n".join(lines))
    elif args.format == "json":
        print(json.dumps({
            "ok": True,
            "device": device,
            "computeType": compute_type,
            "language": getattr(info, "language", args.language or ""),
            "durationSec": round(float(getattr(info, "duration", 0.0) or 0.0), 2),
            "segmentCount": len(segments),
            "segments": segments,
        }, ensure_ascii=False, indent=2))
    else:
        full_text = "\n".join(s["text"] for s in segments)
        print(json.dumps({
            "ok": True,
            "device": device,
            "language": getattr(info, "language", args.language or ""),
            "durationSec": round(float(getattr(info, "duration", 0.0) or 0.0), 2),
            "text": full_text,
        }, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
