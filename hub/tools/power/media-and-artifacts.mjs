import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { findLocalBinary } from "../../lib/winget-bins.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TRANSCRIBE_PY = path.join(__dirname, "..", "py", "transcribe_media.py");

export const MEDIA_TRANSCRIBE_SCHEMA = {
  filePath: z.string().min(1).describe("Absolute path to local audio or video file (.mp3, .wav, .m4a, .mp4, .mkv, .webm)"),
  model: z.string().default("base").describe("Whisper model size: tiny, base, small, medium, large-v3"),
  language: z.string().optional().describe("Optional ISO language code (e.g. 'zh', 'en'); omit for auto-detect"),
  outputFormat: z.enum(["text", "srt", "json"]).default("text"),
  vadFilter: z.boolean().default(true)
};

export const RENDER_ARTIFACT_SCHEMA = {
  engine: z.enum(["typst", "mermaid"]).describe("Compiler engine: 'typst' (.typ -> pdf/png/svg) or 'mermaid' (diagram -> svg/png/pdf)"),
  sourcePath: z.string().optional().describe("Absolute path to input .typ or .mmd file (mutually exclusive with content)"),
  content: z.string().optional().describe("Inline Typst or Mermaid source text (mutually exclusive with sourcePath)"),
  outputPath: z.string().min(1).describe("Absolute path to output file (.pdf, .svg, or .png)")
};

export function registerMediaAndArtifactTools(server, { audit, getConfig, resolvePathSafe, execFileAsync }) {
  server.tool(
    "media_transcribe",
    "Offline local audio/video transcription powered by faster-whisper (CTranslate2, auto CUDA/CPU int8 + VAD) returning text, SRT, or timestamped JSON.",
    MEDIA_TRANSCRIBE_SCHEMA,
    async ({ filePath, model = "base", language = "", outputFormat = "text", vadFilter = true }, extra) => {
      audit("media_transcribe", { filePath, model, language, outputFormat });
      let resolved;
      try { resolved = resolvePathSafe(filePath); } catch (err) {
        return { content: [{ type: "text", text: `[media_transcribe security] ${err?.message || err}` }], isError: true };
      }
      if (!fs.existsSync(resolved)) {
        return { content: [{ type: "text", text: `Media file not found: ${resolved}` }], isError: true };
      }
      const cfg = getConfig ? getConfig() : {};
      const pyExe = (cfg.pythonPath && fs.existsSync(cfg.pythonPath)) ? cfg.pythonPath : "python";
      const args = [
        TRANSCRIBE_PY,
        "--input", resolved,
        "--model", model,
        "--format", outputFormat,
        ...(language ? ["--language", language] : []),
        ...(vadFilter ? ["--vad"] : [])
      ];
      try {
        const { stdout } = await execFileAsync(pyExe, args, {
          timeout: 180000,
          maxBuffer: 8 * 1024 * 1024,
          windowsHide: true,
          signal: extra?.signal
        });
        return { content: [{ type: "text", text: String(stdout || "").trim() }] };
      } catch (err) {
        const msg = String(err?.stderr || err?.stdout || err?.message || err);
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              ok: false,
              error: msg.slice(0, 600),
              installHint: "pip install faster-whisper"
            }, null, 2)
          }],
          isError: true
        };
      }
    }
  );

  server.tool(
    "render_artifact",
    "Compile local Typst (.typ -> PDF/PNG/SVG) or Mermaid diagrams (.mmd / inline -> SVG/PNG/PDF) into publication-grade local files.",
    RENDER_ARTIFACT_SCHEMA,
    async ({ engine, sourcePath, content, outputPath }, extra) => {
      audit("render_artifact", { engine, sourcePath: sourcePath || null, hasContent: Boolean(content), outputPath });
      if (!sourcePath && !content) {
        return { content: [{ type: "text", text: "Either sourcePath or content is required." }], isError: true };
      }
      let resolvedOut;
      try { resolvedOut = resolvePathSafe(outputPath); } catch (err) {
        return { content: [{ type: "text", text: `[render_artifact outputPath security] ${err?.message || err}` }], isError: true };
      }
      let resolvedIn = "";
      let tempFile = "";
      try {
        if (sourcePath) {
          resolvedIn = resolvePathSafe(sourcePath);
          if (!fs.existsSync(resolvedIn)) {
            return { content: [{ type: "text", text: `Source file not found: ${resolvedIn}` }], isError: true };
          }
        } else {
          tempFile = path.join(os.tmpdir(), `hub_artifact_${Date.now()}_${Math.random().toString(36).slice(2)}.${engine === "typst" ? "typ" : "mmd"}`);
          fs.writeFileSync(tempFile, String(content), "utf8");
          resolvedIn = tempFile;
        }
        fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });

        if (engine === "typst") {
          const typstBin = findLocalBinary(process.platform === "win32" ? ["typst.exe", "typst"] : ["typst"]) || "typst";
          await execFileAsync(typstBin, ["compile", resolvedIn, resolvedOut], {
            timeout: 45000,
            windowsHide: true,
            signal: extra?.signal
          });
        } else {
          const isWin = process.platform === "win32";
          const mmdcBin = findLocalBinary(isWin ? ["mmdc.cmd", "mmdc.exe"] : ["mmdc"]) || (isWin ? "mmdc.cmd" : "mmdc");
          try {
            await execFileAsync(mmdcBin, ["-i", resolvedIn, "-o", resolvedOut], {
              timeout: 45000,
              windowsHide: true,
              signal: extra?.signal
            });
          } catch {
            await execFileAsync(isWin ? "npx.cmd" : "npx", ["-y", "@mermaid-js/mermaid-cli", "-i", resolvedIn, "-o", resolvedOut], {
              timeout: 60000,
              windowsHide: true,
              signal: extra?.signal
            });
          }
        }

        const sizeBytes = fs.existsSync(resolvedOut) ? fs.statSync(resolvedOut).size : 0;
        return {
          content: [{
            type: "text",
            text: JSON.stringify({ ok: true, engine, outputPath: resolvedOut, sizeBytes }, null, 2)
          }]
        };
      } catch (err) {
        const installHint = engine === "typst" ? "winget install Typst.Typst" : "npm install -g @mermaid-js/mermaid-cli";
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              ok: false,
              engine,
              error: String(err?.stderr || err?.message || err).slice(0, 500),
              installHint
            }, null, 2)
          }],
          isError: true
        };
      } finally {
        if (tempFile) { try { fs.unlinkSync(tempFile); } catch {} }
      }
    }
  );
}
