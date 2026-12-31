/**
 * Registry of the built-in MCP servers that ship with the app.
 *
 * They are ordinary MCP servers living in this process, so they appear in the
 * MCP settings list, can be switched off per chat, and their tools are
 * namespaced like any other server (`files__read_file`, `shell__run_command`,
 * `chrome__navigate`, `windows__list_windows`, ...).
 */
import { createBuiltinServer } from './factory.js';
import { fileTools } from './filesServer.js';
import { shellTools, stopAllJobs } from './shellServer.js';
import { pythonTools, stopAllPythonProcesses } from './pythonServer.js';
import { windowsTools } from './windowsServer.js';
import { browserTools } from './browserServer.js';
import { subagentTools } from './subagentServer.js';
import { backgroundTools } from './backgroundServer.js';
import { imageTools, stopImageServer } from './imageServer.js';
import { mingImageTools } from './mingImageServer.js';
import { videoTools } from './videoServer.js';
import { videoAgentTools } from './videoAgentServer.js';
import { ttsTools, stopTtsServer } from './ttsServer.js';
import { maya2TtsTools, stopMaya2TtsServer } from './maya2TtsServer.js';
import { aceMusicTools, stopAceMusicServer } from './aceMusicServer.js';
import { asrTools, stopAsrServer } from './asrServer.js';
import { memoryTools } from './memoryServer.js';
import { backgroundTasks } from '../backgroundTasks.js';
import { stopBrowsers } from './cdp.js';
import { stopGpuChild } from './gpuMedia.js';

export const BUILTIN_SERVERS = {
  files: {
    label: 'Built-in file tools',
    version: '1.0.0',
    description: 'Read, write, search and organise files. Honours the working folder and file access set for the chat.',
    tools: fileTools
  },
  shell: {
    label: 'Built-in shell tools',
    version: '1.0.0',
    description: 'Run shell commands in the foreground or background. Honours the working folder and shell access set for the chat.',
    tools: shellTools
  },
  python: {
    label: 'Built-in Python tools',
    version: '1.0.0',
    description: 'Run Python code, scripts, and pip packages in an isolated per-chat virtual environment (.venv) by default, or in the global Python interpreter when switched to Global.',
    tools: pythonTools
  },
  windows: {
    label: 'Built-in Windows automation',
    version: '1.0.0',
    description: 'Windows desktop automation: list and arrange windows, launch apps, type, click, read the clipboard and take screenshots.',
    tools: windowsTools
  },
  chrome: {
    label: 'Built-in Chrome automation',
    version: '1.0.0',
    description: 'Drive Google Chrome using the single shared profile C:\\AI\\ChromeProfile across every chat: upload videos to YouTube (Chrome-only), ask Gemini using its top available model, open pages, read text, click, fill forms, run JS, and take screenshots.',
    tools: browserTools('chrome')
  },
  edge: {
    label: 'Built-in Edge automation',
    version: '1.0.0',
    description: 'Drive Microsoft Edge using a single shared automation profile across every chat: open pages, read text, click, fill forms, run JS and take screenshots.',
    tools: browserTools('edge')
  },
  subagent: {
    label: 'Built-in sub-agent delegation',
    version: '1.0.0',
    description: 'Delegate tasks to autonomous sub-agents with scoped tools and workspaces. The main agent waits and receives a summary upon completion.',
    tools: subagentTools
  },
  background: {
    label: 'Built-in background tasks',
    version: '1.0.0',
    description: 'Run background tasks with tool calls, set timers to check back results, list running tasks, and terminate them.',
    tools: backgroundTools
  },
  qwen_image: {
    label: 'Built-in Qwen-Image-2.1 generation',
    version: '1.0.0',
    description: 'Generate and edit images with Qwen-Image-2.1. Starts the gufo image server one-shot (load model, generate, close) and saves the PNG into the chat folder.',
    tools: imageTools
  },
  ming_image: {
    label: 'Built-in Ming-Image-0.2-Design generation',
    version: '1.0.0',
    description: 'Generate visual-design images, UI mockups, posters, typography, and native RGBA transparent assets with Ming-Image-0.2-Design (natural-language or Figma-style JSON prompts, RGBA VAE img2img, plus LoRA listing/validation/loading from C:\\AI\\gufo-image-models-ming-02\\lora). Starts the gufo image server one-shot and saves PNGs into the chat folder.',
    tools: mingImageTools
  },
  minimax_video: {
    label: 'Built-in MiniMax H3 video generation',
    version: '1.0.0',
    description: 'Generate and edit MP4 videos (single, batch, or split multi-segment long videos up to 10 min with continuous audio / optional ACE-Music V1 lip-sync) using MiniMax H3 Ref2VA, and upscale videos with SeedVR2. Closes the LLM server during generation and restarts it afterwards.',
    tools: videoTools
  },
  video_agent: {
    label: 'Built-in Video Generation Agent',
    version: '1.0.0',
    description: 'End-to-end video production pipeline: 1280x960 character/object/location sheets, voice/SFX/BGM & reference audio, 5-words/sec shot planning, 8s MiniMax H3 shots, split multi-segment long videos (up to 10 min with continuous audio / optional ACE-Music V1), and final assembly.',
    tools: videoAgentTools
  },
  qwen3_tts: {
    label: 'Built-in Qwen3-TTS speech synthesis',
    version: '1.0.0',
    description: 'Generate speech with Qwen3-TTS (CustomVoice speakers with style instructions, VoiceDesign from natural-language descriptions, and Base voice cloning from reference audio). Runs alongside the LLM server.',
    tools: ttsTools
  },
  maya2_tts: {
    label: 'Built-in Maya2-Native multilingual TTS',
    version: '1.0.0',
    description: 'Generate speech in 12 languages (English + 11 Indian languages) with 20 built-in voices or zero-shot voice cloning using Maya2-Native. Closes the LLM server during generation and restarts it afterwards.',
    tools: maya2TtsTools
  },
  acemusic: {
    label: 'Built-in ACE-Music V1 music generation',
    version: '1.0.0',
    description: 'Generate full songs (with lyrics) and instrumental music tracks using ACE-Music V1 Flash via gufo. Closes the LLM server during generation and restarts it afterwards.',
    tools: aceMusicTools
  },
  qwen3_asr: {
    label: 'Built-in Qwen3-ASR speech-to-text',
    version: '1.0.0',
    description: 'Transcribe speech from audio files using Qwen3-ASR via gufo serve asr. Runs alongside the LLM server without stopping it.',
    tools: asrTools
  },
  memory: {
    label: 'Built-in persistent memory',
    version: '1.0.0',
    description: 'Remember facts and preferences across chats in separate Manual (user-requested) and Auto (automatically learned) memory stores, and forget or clear memories on demand.',
    tools: memoryTools
  }
};

export const BUILTIN_KEYS = Object.keys(BUILTIN_SERVERS);

export function isBuiltinKey(key) {
  return Object.prototype.hasOwnProperty.call(BUILTIN_SERVERS, key);
}

/** Create a linked MCP server for a built-in key; returns { transport, ready }. */
export function createBuiltinTransport(key) {
  const def = BUILTIN_SERVERS[key];
  if (!def) throw new Error(`Unknown built-in MCP server "${key}"`);
  return createBuiltinServer(`builtin-${key}`, def.version, def.tools);
}

export function stopAllBuiltin() {
  stopAllJobs();
  stopAllPythonProcesses();
  backgroundTasks.stopAllTasks();
  stopBrowsers();
  stopGpuChild();
  stopImageServer();
  stopTtsServer();
  stopMaya2TtsServer();
  stopAceMusicServer();
  stopAsrServer();
}
