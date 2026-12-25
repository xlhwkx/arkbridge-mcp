#!/usr/bin/env node
// Single-process launcher wrapper for Gemini Local Master Hub v4.0.0.
// Runs server.mjs directly in-process with --with-tunnel (ZERO second Node process).

const isStdio = process.argv.includes("--stdio") || process.env.MCP_TRANSPORT === "stdio";

if (!isStdio && !process.argv.includes("--with-tunnel")) {
  process.argv.push("--with-tunnel");
}

await import("./server.mjs");
