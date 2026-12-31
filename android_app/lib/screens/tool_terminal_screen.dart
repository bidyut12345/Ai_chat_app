import 'dart:async';
import 'package:material_ui/material_ui.dart';
import 'package:flutter/services.dart';
import 'package:provider/provider.dart';
import '../core/api_client.dart';
import '../core/theme.dart';
import '../models/tool_models.dart';
import '../state/app_controller.dart';
import '../state/chat_controller.dart';

/// Fullscreen terminal for either:
/// 1) Live Tool Call / Video Generation Progress (+ Prompts tab + Pause/Resume)
/// 2) Integrated LLM Server Logs (`/api/settings/llm-logs/stream`)
class ToolTerminalScreen extends StatefulWidget {
  final bool llmMode;
  final String? initialToolId;
  final int? conversationId;

  const ToolTerminalScreen({
    super.key,
    this.llmMode = false,
    this.initialToolId,
    this.conversationId,
  });

  @override
  State<ToolTerminalScreen> createState() => _ToolTerminalScreenState();
}

class _ToolTerminalScreenState extends State<ToolTerminalScreen> with SingleTickerProviderStateMixin {
  late TabController _tabCtrl;
  final ScrollController _logScroll = ScrollController();

  // LLM mode state
  SseConnection? _llmSse;
  final List<String> _llmLogs = [];
  bool _llmRunning = false;
  bool _llmClearedLocally = false;

  // Fetched long-video prompts fallback
  List<PromptEntry> _fetchedPrompts = [];
  bool _loadingPrompts = false;

  @override
  void initState() {
    super.initState();
    _tabCtrl = TabController(length: widget.llmMode ? 1 : 2, vsync: this);
    if (widget.llmMode) {
      _connectLlmStream();
    } else {
      _loadLongVideoPromptsIfAny();
    }
  }

  @override
  void dispose() {
    _llmSse?.close();
    _tabCtrl.dispose();
    _logScroll.dispose();
    super.dispose();
  }

  Future<void> _connectLlmStream() async {
    final api = context.read<AppController>().api;
    try {
      _llmSse = await api.openSse(
        '/api/settings/llm-logs/stream',
        onEvent: (ev) {
          if (!mounted) return;
          final j = ev.json;
          if (ev.event == 'snapshot') {
            final lines = j['logs'] is List
                ? (j['logs'] as List).map((e) => e.toString()).toList()
                : <String>[];
            setState(() {
              _llmRunning = j['running'] == true;
              if (!_llmClearedLocally) {
                _llmLogs
                  ..clear()
                  ..addAll(lines);
              }
            });
            _scrollToBottom();
          } else if (ev.event == 'log') {
            final line = (j['line'] ?? '').toString();
            setState(() {
              _llmClearedLocally = false;
              _llmLogs.add(line);
              if (_llmLogs.length > 5000) _llmLogs.removeRange(0, _llmLogs.length - 5000);
            });
            _scrollToBottom();
          }
        },
      );
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('LLM log stream error: $e')));
      }
    }
  }

  Future<void> _loadLongVideoPromptsIfAny() async {
    final convId = widget.conversationId ?? context.read<ChatController>().activeConversation?.id;
    if (convId == null) return;
    setState(() => _loadingPrompts = true);
    try {
      final api = context.read<AppController>().api;
      final res = await api.getLongVideoStatus(convId);
      final raw = res['prompts'];
      if (raw is List && mounted) {
        setState(() {
          _fetchedPrompts = [
            for (var i = 0; i < raw.length; i++)
              if (raw[i] is Map) PromptEntry.fromJson(Map<String, dynamic>.from(raw[i] as Map), i),
          ];
        });
      }
    } catch (_) {
    } finally {
      if (mounted) setState(() => _loadingPrompts = false);
    }
  }

  void _scrollToBottom() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (_logScroll.hasClients) {
        _logScroll.jumpTo(_logScroll.position.maxScrollExtent);
      }
    });
  }

  Future<void> _clearLogs() async {
    if (widget.llmMode) {
      final app = context.read<AppController>();
      if (!app.isAdmin) {
        ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('Admin only')));
        return;
      }
      try {
        await app.api.clearLlmLogs();
        setState(() {
          _llmLogs.clear();
          _llmClearedLocally = true;
        });
      } catch (e) {
        if (mounted) {
          ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
        }
      }
    } else {
      context.read<ChatController>().clearSharedTerminalLogs();
    }
  }

  Future<void> _pauseVideo(String mode, LiveToolCall? tool) async {
    try {
      await context.read<ChatController>().pauseVideoBatch(mode, callId: tool?.id);
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('Sent "$mode" command')));
      }
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = context.rc;
    final app = context.watch<AppController>();
    final chat = context.watch<ChatController>();

    LiveToolCall? tool;
    if (!widget.llmMode) {
      if (widget.initialToolId != null) {
        for (final t in chat.liveTools) {
          if (t.id == widget.initialToolId) {
            tool = t;
            break;
          }
        }
      }
      tool ??= chat.activeTerminalTool;
    }

    final logs = widget.llmMode
        ? _llmLogs
        : (tool != null && tool.isVideoGenTool ? tool.logs : chat.sharedTerminalLogs);
    final prompts = (tool != null && tool.prompts.isNotEmpty) ? tool.prompts : _fetchedPrompts;

    return Scaffold(
      appBar: AppBar(
        title: Text(
          widget.llmMode
              ? 'LLM Server Terminal${_llmRunning ? " (Live)" : ""}'
              : (tool?.name ?? 'Tool Terminal'),
          overflow: TextOverflow.ellipsis,
        ),
        bottom: widget.llmMode
            ? null
            : TabBar(
                controller: _tabCtrl,
                tabs: [
                  Tab(text: 'Terminal (${logs.length})'),
                  Tab(text: 'Prompts (${prompts.length})'),
                ],
              ),
        actions: [
          IconButton(
            tooltip: 'Copy logs',
            icon: const Icon(Icons.copy, size: 19),
            onPressed: () async {
              if (logs.isEmpty) {
                ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('Terminal is empty')));
                return;
              }
              await Clipboard.setData(ClipboardData(text: logs.join('\n')));
              if (context.mounted) {
                ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('Copied logs')));
              }
            },
          ),
          IconButton(
            tooltip: widget.llmMode && !app.isAdmin ? 'Admin only' : 'Clear terminal',
            icon: const Icon(Icons.delete_sweep_outlined, size: 20),
            onPressed: (widget.llmMode && !app.isAdmin) ? null : _clearLogs,
          ),
        ],
      ),
      body: Column(
        children: [
          // Progress & Pause Controls for active tool
          if (!widget.llmMode && tool != null) _buildProgressHeader(context, tool),
          Expanded(
            child: widget.llmMode
                ? _buildLogPane(c, logs, isVideo: false)
                : TabBarView(
                    controller: _tabCtrl,
                    children: [
                      _buildLogPane(c, logs, isVideo: tool?.isVideoGenTool ?? false),
                      _buildPromptsPane(c, prompts),
                    ],
                  ),
          ),
        ],
      ),
    );
  }

  Widget _buildProgressHeader(BuildContext context, LiveToolCall tool) {
    final c = context.rc;
    final pct = tool.progress;
    final isRunning = tool.status == 'running';
    final isPaused = tool.pauseState == 'paused' || tool.pauseState == 'paused_llm_ready';

    return Container(
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: c.surfaceAlt,
        border: Border(bottom: BorderSide(color: c.border)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Expanded(
                child: Text(
                  tool.statusText ??
                      tool.stage ??
                      (tool.isVideoGenTool ? 'Waiting for gufo…' : tool.status),
                  style: TextStyle(fontSize: 13, fontWeight: FontWeight.w500, color: c.text),
                ),
              ),
              if (pct != null)
                Text(
                  '${pct.toStringAsFixed(0)}%',
                  style: TextStyle(fontSize: 13, fontWeight: FontWeight.w700, color: c.accent),
                ),
            ],
          ),
          const SizedBox(height: 6),
          LinearProgressIndicator(
            value: pct != null ? (pct / 100).clamp(0.0, 1.0) : (isRunning ? null : 1.0),
            backgroundColor: c.border,
            color: tool.status == 'cancelled' ? c.warning : c.accent,
            minHeight: 5,
            borderRadius: BorderRadius.circular(4),
          ),
          if (isRunning) ...[
            const SizedBox(height: 8),
            Wrap(
              spacing: 6,
              runSpacing: 6,
              children: [
                if (tool.isVideoGenTool) ...[
                  if (isPaused)
                    FilledButton.icon(
                      onPressed: () => _pauseVideo('resume', tool),
                      icon: const Icon(Icons.play_arrow, size: 16),
                      label: const Text('Resume'),
                      style: FilledButton.styleFrom(
                        backgroundColor: c.accent,
                        visualDensity: VisualDensity.compact,
                      ),
                    )
                  else ...[
                    OutlinedButton.icon(
                      onPressed: () => _pauseVideo('now', tool),
                      icon: const Icon(Icons.pause, size: 16),
                      label: const Text('Pause now'),
                      style: OutlinedButton.styleFrom(visualDensity: VisualDensity.compact),
                    ),
                    OutlinedButton.icon(
                      onPressed: () => _pauseVideo('after_current', tool),
                      icon: const Icon(Icons.pause_circle_outline, size: 16),
                      label: const Text('After current'),
                      style: OutlinedButton.styleFrom(visualDensity: VisualDensity.compact),
                    ),
                  ],
                ],
                TextButton.icon(
                  onPressed: () => context.read<ChatController>().cancelTool(tool.id),
                  icon: Icon(Icons.cancel_outlined, size: 16, color: c.danger),
                  label: Text('Cancel tool', style: TextStyle(color: c.danger)),
                  style: TextButton.styleFrom(visualDensity: VisualDensity.compact),
                ),
              ],
            ),
          ],
        ],
      ),
    );
  }

  Widget _buildLogPane(RiSriColors c, List<String> logs, {required bool isVideo}) {
    if (logs.isEmpty) {
      return Center(
        child: Text(
          isVideo ? 'Waiting for gufo output…' : 'No terminal output yet.',
          style: TextStyle(color: c.muted, fontSize: 13),
        ),
      );
    }
    return Container(
      color: c.codeBg,
      child: SelectionArea(
        child: ListView.builder(
          controller: _logScroll,
          padding: const EdgeInsets.all(10),
          itemCount: logs.length,
          itemBuilder: (context, idx) {
            return Text(
              logs[idx],
              style: TextStyle(
                fontFamily: 'monospace',
                fontSize: 11.5,
                height: 1.38,
                color: c.text,
              ),
            );
          },
        ),
      ),
    );
  }

  Widget _buildPromptsPane(RiSriColors c, List<PromptEntry> prompts) {
    if (_loadingPrompts && prompts.isEmpty) {
      return const Center(child: CircularProgressIndicator());
    }
    if (prompts.isEmpty) {
      return Center(
        child: Text('No prompts for this run.', style: TextStyle(color: c.muted)),
      );
    }
    return ListView.separated(
      padding: const EdgeInsets.all(12),
      itemCount: prompts.length,
      separatorBuilder: (_, _) => const SizedBox(height: 10),
      itemBuilder: (context, idx) {
        final p = prompts[idx];
        return Container(
          padding: const EdgeInsets.all(12),
          decoration: BoxDecoration(
            color: c.surfaceAlt,
            borderRadius: BorderRadius.circular(10),
            border: Border.all(color: c.border),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  Expanded(
                    child: Text(
                      p.label,
                      style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: c.accent),
                    ),
                  ),
                  if (p.seconds != null)
                    Text('${p.seconds}s', style: TextStyle(fontSize: 11.5, color: c.muted)),
                ],
              ),
              const SizedBox(height: 6),
              SelectableText(p.prompt, style: TextStyle(fontSize: 12.5, color: c.text, height: 1.4)),
              if (p.negativePrompt.isNotEmpty) ...[
                const SizedBox(height: 6),
                Text('Negative: ${p.negativePrompt}', style: TextStyle(fontSize: 11.5, color: c.muted)),
              ],
            ],
          ),
        );
      },
    );
  }
}
