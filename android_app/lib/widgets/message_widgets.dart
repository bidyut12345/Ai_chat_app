import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'package:audioplayers/audioplayers.dart';
import 'package:flutter/services.dart';
import 'package:flutter_markdown_plus/flutter_markdown_plus.dart';
import 'package:markdown/markdown.dart' as md;
import 'package:material_ui/material_ui.dart';
import 'package:path_provider/path_provider.dart';
import 'package:provider/provider.dart';
import 'package:share_plus/share_plus.dart';
import 'package:url_launcher/url_launcher.dart';
import '../core/theme.dart';
import '../models/conversation_models.dart';
import '../models/tool_models.dart';
import '../screens/diff_viewer_screen.dart';
import '../screens/media_viewer_screen.dart';
import '../screens/tool_terminal_screen.dart';
import '../screens/youtube_upload_screen.dart';
import '../state/app_controller.dart';
import '../state/chat_controller.dart';

/// Represents a top-level rendered item in the chat transcript:
/// either a single message turn or a collapsible multi-step agent drawer.
sealed class TranscriptItem {
  const TranscriptItem();
}

class SingleMessageItem extends TranscriptItem {
  final ChatMessage message;
  final List<ChatMessage> toolResults;
  final List<FileChangeSummary> fileChanges;
  final bool isLast;
  final bool isStep;

  const SingleMessageItem({
    required this.message,
    this.toolResults = const [],
    this.fileChanges = const [],
    required this.isLast,
    this.isStep = false,
  });
}

class AgentStepsGroupItem extends TranscriptItem {
  final List<SingleMessageItem> steps;
  final int toolCount;
  final int fileCount;
  final bool initiallyOpen;

  const AgentStepsGroupItem({
    required this.steps,
    required this.toolCount,
    required this.fileCount,
    required this.initiallyOpen,
  });
}

/// Groups raw persisted messages exactly like RiSriGPT's `appendMessagesGrouped()`:
/// - `role == 'tool'` rows merge into their calling assistant turn.
/// - 2+ consecutive intermediate tool-call assistant turns collapse into an `AgentStepsGroupItem`.
/// - File changes attach once cleanly at the final assistant message of each turn.
List<TranscriptItem> buildTranscriptItems(
  List<ChatMessage> raw,
  List<FileChangeSummary> allChanges, {
  required bool isStreaming,
}) {
  // First attach tool results to their calling assistant row
  final paired = <(ChatMessage, List<ChatMessage>)>[];
  for (final m in raw) {
    if (m.role == 'tool') {
      if (paired.isNotEmpty && paired.last.$1.role == 'assistant') {
        paired.last.$2.add(m);
      }
    } else {
      paired.add((m, []));
    }
  }

  // Map changes by user message id, and find the last assistant message per user turn
  final changesByMsgId = <int, List<FileChangeSummary>>{};
  for (final ch in allChanges) {
    changesByMsgId.putIfAbsent(ch.messageId, () => []).add(ch);
  }

  final finalAssistantForUser = <int, int>{};
  int? currentUserId;
  for (final (m, _) in paired) {
    if (m.role == 'user') {
      currentUserId = m.id;
    } else if (m.role == 'assistant' && currentUserId != null) {
      finalAssistantForUser[currentUserId] = m.id;
    }
  }
  final changesForAssistantId = <int, List<FileChangeSummary>>{};
  finalAssistantForUser.forEach((uid, aid) {
    final list = changesByMsgId[uid];
    if (list != null && list.isNotEmpty) {
      changesForAssistantId[aid] = list;
    }
  });

  final out = <TranscriptItem>[];
  var i = 0;
  while (i < paired.length) {
    final (m, tr) = paired[i];
    if (!m.isIntermediateToolTurn) {
      out.add(SingleMessageItem(
        message: m,
        toolResults: tr,
        fileChanges: m.role == 'assistant'
            ? (changesForAssistantId[m.id] ?? const [])
            : const [],
        isLast: i == paired.length - 1,
      ));
      i++;
      continue;
    }

    // Collect consecutive intermediate tool-call assistant turns
    final stepItems = <SingleMessageItem>[];
    var j = i;
    while (j < paired.length && paired[j].$1.isIntermediateToolTurn) {
      final (sm, str) = paired[j];
      stepItems.add(SingleMessageItem(
        message: sm,
        toolResults: str,
        fileChanges: changesForAssistantId[sm.id] ?? const [],
        isLast: j == paired.length - 1,
        isStep: true,
      ));
      j++;
    }

    if (stepItems.length >= 2) {
      final toolCount = stepItems.fold<int>(0, (acc, s) => acc + s.message.toolCalls.length);
      final fileCount = stepItems.fold<int>(0, (acc, s) => acc + s.message.files.length);
      final hasLaterReply = paired.sublist(j).any((p) => p.$1.role == 'assistant');
      out.add(AgentStepsGroupItem(
        steps: stepItems,
        toolCount: toolCount,
        fileCount: fileCount,
        initiallyOpen: isStreaming || !hasLaterReply,
      ));
    } else {
      out.addAll(stepItems);
    }
    i = j;
  }
  return out;
}

class AgentStepsGroupWidget extends StatefulWidget {
  final AgentStepsGroupItem group;
  final bool isStreaming;
  final VoidCallback? onContinue;

  const AgentStepsGroupWidget({
    super.key,
    required this.group,
    required this.isStreaming,
    this.onContinue,
  });

  @override
  State<AgentStepsGroupWidget> createState() => _AgentStepsGroupWidgetState();
}

class _AgentStepsGroupWidgetState extends State<AgentStepsGroupWidget> {
  late bool _open;

  @override
  void initState() {
    super.initState();
    _open = widget.group.initiallyOpen;
  }

  @override
  Widget build(BuildContext context) {
    final c = context.rc;
    final g = widget.group;
    final label =
        '${g.steps.length} steps · ${g.toolCount} tool call${g.toolCount == 1 ? '' : 's'}'
        '${g.fileCount > 0 ? ' · ${g.fileCount} file${g.fileCount == 1 ? '' : 's'}' : ''}';

    return Container(
      margin: const EdgeInsets.only(bottom: 10),
      decoration: BoxDecoration(
        color: c.surfaceAlt.withValues(alpha: 0.55),
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: c.border),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          InkWell(
            borderRadius: BorderRadius.circular(12),
            onTap: () => setState(() => _open = !_open),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
              child: Row(
                children: [
                  Icon(Icons.bolt, size: 15, color: c.accent),
                  const SizedBox(width: 6),
                  Expanded(
                    child: Text(
                      label,
                      style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: c.text),
                    ),
                  ),
                  Icon(_open ? Icons.expand_less : Icons.expand_more, size: 18, color: c.muted),
                ],
              ),
            ),
          ),
          if (_open)
            Padding(
              padding: const EdgeInsets.fromLTRB(10, 2, 10, 8),
              child: Column(
                children: [
                  for (final s in g.steps)
                    MessageBubble(
                      message: s.message,
                      toolResults: s.toolResults,
                      fileChanges: s.fileChanges,
                      isLast: s.isLast,
                      isStreaming: widget.isStreaming,
                      compactStep: true,
                      onContinue: s.isLast ? widget.onContinue : null,
                    ),
                ],
              ),
            ),
        ],
      ),
    );
  }
}

class MessageBubble extends StatelessWidget {
  final ChatMessage message;
  final List<ChatMessage> toolResults;
  final List<FileChangeSummary> fileChanges;
  final bool isLast;
  final bool isStreaming;
  final bool compactStep;
  final VoidCallback? onEdit;
  final VoidCallback? onRegenerate;
  final VoidCallback? onDelete;
  final VoidCallback? onContinue;

  const MessageBubble({
    super.key,
    required this.message,
    this.toolResults = const [],
    this.fileChanges = const [],
    required this.isLast,
    required this.isStreaming,
    this.compactStep = false,
    this.onEdit,
    this.onRegenerate,
    this.onDelete,
    this.onContinue,
  });

  @override
  Widget build(BuildContext context) {
    if (message.role == 'user') {
      return _UserMessageTile(
        message: message,
        isStreaming: isStreaming,
        onEdit: onEdit,
        onRegenerate: onRegenerate,
        onDelete: onDelete,
      );
    }
    return _AssistantMessageTile(
      message: message,
      toolResults: toolResults,
      fileChanges: fileChanges,
      isLast: isLast,
      isStreaming: isStreaming,
      compactStep: compactStep,
      onContinue: onContinue,
    );
  }
}

class _UserMessageTile extends StatelessWidget {
  final ChatMessage message;
  final bool isStreaming;
  final VoidCallback? onEdit;
  final VoidCallback? onRegenerate;
  final VoidCallback? onDelete;

  const _UserMessageTile({
    required this.message,
    required this.isStreaming,
    this.onEdit,
    this.onRegenerate,
    this.onDelete,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.rc;
    final api = context.read<AppController>().api;
    final stamp = _formatStamp(message.createdAt);

    return Padding(
      padding: const EdgeInsets.only(bottom: 10),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.end,
        children: [
          Padding(
            padding: const EdgeInsets.only(bottom: 3, right: 2),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                if (stamp.local.isNotEmpty)
                  GestureDetector(
                    onTap: () => ScaffoldMessenger.of(context).showSnackBar(
                      SnackBar(content: Text('UTC: ${stamp.utc}'), duration: const Duration(seconds: 2)),
                    ),
                    child: Text(stamp.local, style: TextStyle(fontSize: 10.5, color: c.muted)),
                  ),
                const SizedBox(width: 6),
                Text('You', style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w600, color: c.muted)),
              ],
            ),
          ),
          Container(
            constraints: BoxConstraints(maxWidth: MediaQuery.of(context).size.width * 0.88),
            padding: const EdgeInsets.symmetric(horizontal: 13, vertical: 8),
            decoration: BoxDecoration(
              color: c.userBubble,
              borderRadius: BorderRadius.circular(14),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                if (message.imageUrl != null && message.imageUrl!.isNotEmpty)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 6),
                    child: ClipRRect(
                      borderRadius: BorderRadius.circular(8),
                      child: Image.network(
                        api.absoluteUrl(message.imageUrl!),
                        headers: api.authHeaders,
                        height: 170,
                        fit: BoxFit.cover,
                        errorBuilder: (_, _, _) => const Icon(Icons.broken_image_outlined),
                      ),
                    ),
                  ),
                if (message.content.isNotEmpty)
                  SelectableText(
                    message.content,
                    style: TextStyle(color: c.text, fontSize: 14.5, height: 1.45),
                  ),
                if (message.files.isNotEmpty) ...[
                  const SizedBox(height: 6),
                  _MediaFilesGallery(
                    conversationId: message.conversationId,
                    files: message.files,
                    compact: true,
                  ),
                ],
              ],
            ),
          ),

          // User-only message actions (Copy, Edit, Regenerate, Delete)
          Padding(
            padding: const EdgeInsets.only(top: 2),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                if (message.content.trim().isNotEmpty)
                  _MiniAction(
                    icon: Icons.copy,
                    label: 'Copy',
                    onTap: () {
                      Clipboard.setData(ClipboardData(text: message.content));
                      ScaffoldMessenger.of(context).showSnackBar(
                        const SnackBar(content: Text('Copied'), duration: Duration(seconds: 1)),
                      );
                    },
                  ),
                if (!isStreaming && onEdit != null)
                  _MiniAction(icon: Icons.edit_outlined, label: 'Edit', onTap: onEdit!),
                if (!isStreaming && onRegenerate != null)
                  _MiniAction(icon: Icons.refresh, label: 'Regenerate', onTap: onRegenerate!),
                if (!isStreaming && onDelete != null)
                  _MiniAction(
                    icon: Icons.delete_outline,
                    label: 'Delete',
                    color: c.danger,
                    onTap: onDelete!,
                  ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

class _AssistantMessageTile extends StatelessWidget {
  final ChatMessage message;
  final List<ChatMessage> toolResults;
  final List<FileChangeSummary> fileChanges;
  final bool isLast;
  final bool isStreaming;
  final bool compactStep;
  final VoidCallback? onContinue;

  const _AssistantMessageTile({
    required this.message,
    required this.toolResults,
    required this.fileChanges,
    required this.isLast,
    required this.isStreaming,
    required this.compactStep,
    this.onContinue,
  });

  List<Widget> _buildOrderedBody(BuildContext context, Map<String, ChatMessage> resultsById) {
    final widgets = <Widget>[];
    final callsById = {for (final tc in message.toolCalls) tc.id: tc};

    if (message.segments.isNotEmpty) {
      var thinkDone = false;
      var textDone = false;
      final renderedCalls = <String>{};
      final renderedFiles = <int>{};

      void addThinking() {
        if (thinkDone || message.reasoning == null || message.reasoning!.trim().isEmpty) return;
        thinkDone = true;
        widgets.add(Padding(
          padding: const EdgeInsets.only(top: 4, bottom: 4),
          child: _ThinkingBox(text: message.reasoning!, live: false),
        ));
      }

      void addText() {
        if (textDone || message.content.isEmpty) return;
        textDone = true;
        widgets.add(Padding(
          padding: const EdgeInsets.only(top: 2, bottom: 4),
          child: _MarkdownContent(text: message.content, conversationId: message.conversationId),
        ));
      }

      for (final seg in message.segments) {
        if (seg.type == 'r') {
          addThinking();
        } else if (seg.type == 't') {
          addText();
        } else if (seg.type == 'tc' && seg.id != null) {
          final tc = callsById[seg.id];
          if (tc != null && renderedCalls.add(tc.id)) {
            widgets.add(_PersistedToolChip(spec: tc, resultMsg: resultsById[tc.id]));
          }
        } else if (seg.type == 'f' && seg.fileIndex != null) {
          final idx = seg.fileIndex!;
          if (idx >= 0 && idx < message.files.length && renderedFiles.add(idx)) {
            widgets.add(Padding(
              padding: const EdgeInsets.only(top: 4, bottom: 4),
              child: _MediaFilesGallery(
                conversationId: message.conversationId,
                files: [message.files[idx]],
                allTurnFiles: message.files,
              ),
            ));
          }
        }
      }

      // Defensive fallback for anything segments omitted
      addThinking();
      addText();
      for (final tc in message.toolCalls) {
        if (renderedCalls.add(tc.id)) {
          widgets.add(_PersistedToolChip(spec: tc, resultMsg: resultsById[tc.id]));
        }
      }
      final leftoverFiles = [
        for (var i = 0; i < message.files.length; i++)
          if (!renderedFiles.contains(i)) message.files[i],
      ];
      if (leftoverFiles.isNotEmpty) {
        widgets.add(Padding(
          padding: const EdgeInsets.only(top: 4, bottom: 4),
          child: _MediaFilesGallery(
            conversationId: message.conversationId,
            files: leftoverFiles,
            allTurnFiles: message.files,
          ),
        ));
      }
      return widgets;
    }

    // Legacy layout without stored segments
    if (message.reasoning != null && message.reasoning!.trim().isNotEmpty) {
      widgets.add(Padding(
        padding: const EdgeInsets.only(top: 4, bottom: 4),
        child: _ThinkingBox(text: message.reasoning!, live: false),
      ));
    }
    if (message.content.isNotEmpty) {
      widgets.add(Padding(
        padding: const EdgeInsets.only(top: 2, bottom: 4),
        child: _MarkdownContent(text: message.content, conversationId: message.conversationId),
      ));
    }
    if (message.files.isNotEmpty) {
      widgets.add(Padding(
        padding: const EdgeInsets.only(top: 4, bottom: 4),
        child: _MediaFilesGallery(conversationId: message.conversationId, files: message.files),
      ));
    }
    for (final tc in message.toolCalls) {
      widgets.add(_PersistedToolChip(spec: tc, resultMsg: resultsById[tc.id]));
    }
    return widgets;
  }

  @override
  Widget build(BuildContext context) {
    final c = context.rc;
    final hasError = message.error != null && message.error!.trim().isNotEmpty;
    final resultsById = <String, ChatMessage>{
      for (final tr in toolResults)
        if (tr.toolCallId != null) tr.toolCallId!: tr,
    };
    final stamp = _formatStamp(message.createdAt);

    return Padding(
      padding: EdgeInsets.only(bottom: compactStep ? 6 : 12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          // Header row with avatar, timestamp, Copy & Continue (no Regenerate/Delete on assistant!)
          Row(
            children: [
              if (!compactStep) ...[
                CircleAvatar(
                  radius: 10,
                  backgroundColor: c.accent.withValues(alpha: 0.18),
                  child: Icon(Icons.auto_awesome, size: 12, color: c.accent),
                ),
                const SizedBox(width: 6),
              ],
              Text(
                compactStep ? 'Step' : 'Assistant',
                style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w600, color: c.muted),
              ),
              if (stamp.local.isNotEmpty) ...[
                const SizedBox(width: 6),
                GestureDetector(
                  onTap: () => ScaffoldMessenger.of(context).showSnackBar(
                    SnackBar(content: Text('UTC: ${stamp.utc}'), duration: const Duration(seconds: 2)),
                  ),
                  child: Text(stamp.local, style: TextStyle(fontSize: 10.5, color: c.muted)),
                ),
              ],
              const Spacer(),
              if (message.content.trim().isNotEmpty)
                _MiniAction(
                  icon: Icons.copy,
                  label: 'Copy',
                  onTap: () {
                    Clipboard.setData(ClipboardData(text: message.content));
                    ScaffoldMessenger.of(context).showSnackBar(
                      const SnackBar(content: Text('Copied'), duration: Duration(seconds: 1)),
                    );
                  },
                ),
              if (isLast && !isStreaming && !hasError && onContinue != null)
                _MiniAction(icon: Icons.play_arrow_outlined, label: 'Continue', onTap: onContinue!),
            ],
          ),

          ..._buildOrderedBody(context, resultsById),

          // Persisted failure reason + Resume button when last assistant turn failed
          if (hasError)
            _ErrorResumeBox(
              errorText: message.error!,
              canResume: isLast && !isStreaming && onContinue != null,
              onResume: onContinue,
            ),

          // Stats + expandable Token Breakdown
          if (!compactStep && (message.promptTokens != null || message.completionTokens != null || message.durationMs != null))
            _TokenStatsFooter(message: message),

          // Per-turn tracked file changes with Compare + inline 2-step Revert
          if (fileChanges.isNotEmpty)
            Padding(
              padding: const EdgeInsets.only(top: 6),
              child: _FileChangesBox(
                conversationId: message.conversationId,
                changes: fileChanges,
              ),
            ),
        ],
      ),
    );
  }
}

class _ErrorResumeBox extends StatefulWidget {
  final String errorText;
  final bool canResume;
  final VoidCallback? onResume;

  const _ErrorResumeBox({
    required this.errorText,
    required this.canResume,
    this.onResume,
  });

  @override
  State<_ErrorResumeBox> createState() => _ErrorResumeBoxState();
}

class _ErrorResumeBoxState extends State<_ErrorResumeBox> {
  bool _resuming = false;

  @override
  Widget build(BuildContext context) {
    final c = context.rc;
    return Container(
      width: double.infinity,
      margin: const EdgeInsets.only(top: 8),
      padding: const EdgeInsets.all(10),
      decoration: BoxDecoration(
        color: c.danger.withValues(alpha: 0.12),
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: c.danger.withValues(alpha: 0.45)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Icon(Icons.error_outline, size: 16, color: c.danger),
              const SizedBox(width: 6),
              Expanded(
                child: SelectableText(
                  widget.errorText,
                  style: TextStyle(fontSize: 12.5, color: c.danger),
                ),
              ),
            ],
          ),
          if (widget.canResume) ...[
            const SizedBox(height: 8),
            FilledButton.icon(
              onPressed: _resuming
                  ? null
                  : () {
                      setState(() => _resuming = true);
                      widget.onResume?.call();
                    },
              style: FilledButton.styleFrom(
                backgroundColor: c.accent,
                visualDensity: VisualDensity.compact,
              ),
              icon: const Icon(Icons.play_arrow, size: 16),
              label: Text(_resuming ? 'Resuming…' : 'Resume'),
            ),
          ],
        ],
      ),
    );
  }
}

class _TokenStatsFooter extends StatefulWidget {
  final ChatMessage message;
  const _TokenStatsFooter({required this.message});

  @override
  State<_TokenStatsFooter> createState() => _TokenStatsFooterState();
}

class _TokenStatsFooterState extends State<_TokenStatsFooter> {
  bool _open = false;

  @override
  Widget build(BuildContext context) {
    final c = context.rc;
    final m = widget.message;
    final parts = <String>[];
    if (m.promptTokens != null && m.promptTokens! > 0) parts.add('in ${m.promptTokens}');
    if (m.completionTokens != null && m.completionTokens! > 0) parts.add('out ${m.completionTokens}');
    if (m.tgTokS != null && m.tgTokS! > 0) parts.add('${m.tgTokS!.toStringAsFixed(1)} tok/s');
    if (m.durationMs != null && m.durationMs! > 0) parts.add(_fmtDuration(m.durationMs!));
    if (parts.isEmpty) return const SizedBox.shrink();

    final hasDetail = m.tokenDetail.isNotEmpty || (m.promptTokens != null && m.completionTokens != null);

    return Padding(
      padding: const EdgeInsets.only(top: 4),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          InkWell(
            onTap: hasDetail ? () => setState(() => _open = !_open) : null,
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                Text(parts.join(' · '), style: TextStyle(fontSize: 10.5, color: c.muted)),
                if (hasDetail) ...[
                  const SizedBox(width: 4),
                  Icon(_open ? Icons.expand_less : Icons.expand_more, size: 14, color: c.muted),
                ],
              ],
            ),
          ),
          if (_open)
            Container(
              margin: const EdgeInsets.only(top: 4),
              padding: const EdgeInsets.all(8),
              decoration: BoxDecoration(
                color: c.surfaceAlt,
                borderRadius: BorderRadius.circular(8),
                border: Border.all(color: c.border),
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    'Prompt: ${m.promptTokens ?? 0} tok'
                    '${m.ppTokS != null && m.ppTokS! > 0 ? ' (${m.ppTokS!.toStringAsFixed(1)} tok/s)' : ''}'
                    ' · Generated: ${m.completionTokens ?? 0} tok'
                    '${m.tgTokS != null && m.tgTokS! > 0 ? ' (${m.tgTokS!.toStringAsFixed(1)} tok/s)' : ''}',
                    style: TextStyle(fontSize: 11, fontFamily: 'monospace', color: c.text),
                  ),
                  for (final r in m.tokenDetail)
                    Padding(
                      padding: const EdgeInsets.only(top: 2),
                      child: Text(
                        '• ${r.label}: in ${r.promptTokens} / out ${r.completionTokens}'
                        '${r.durationMs != null ? ' · ${_fmtDuration(r.durationMs!)}' : ''}',
                        style: TextStyle(fontSize: 10.5, fontFamily: 'monospace', color: c.muted),
                      ),
                    ),
                ],
              ),
            ),
        ],
      ),
    );
  }
}

class LiveStreamingTurnWidget extends StatelessWidget {
  final int conversationId;
  const LiveStreamingTurnWidget({super.key, required this.conversationId});

  @override
  Widget build(BuildContext context) {
    final chat = context.watch<ChatController>();
    final c = context.rc;
    if (!chat.isStreaming) return const SizedBox.shrink();

    final toolsById = {for (final t in chat.liveTools) t.id: t};
    final widgets = <Widget>[];
    var thinkDone = false;
    var textDone = false;
    final doneTools = <String>{};
    final doneFiles = <int>{};

    void addThinking() {
      if (thinkDone || chat.liveReasoning.isEmpty) return;
      thinkDone = true;
      widgets.add(Padding(
        padding: const EdgeInsets.only(top: 6),
        child: _ThinkingBox(text: chat.liveReasoning, live: true),
      ));
    }

    void addText() {
      if (textDone || chat.liveText.isEmpty) return;
      textDone = true;
      widgets.add(Padding(
        padding: const EdgeInsets.only(top: 6),
        child: _MarkdownContent(text: chat.liveText, conversationId: conversationId),
      ));
    }

    for (final seg in chat.liveSegments) {
      if (seg.type == 'r') {
        addThinking();
      } else if (seg.type == 't') {
        addText();
      } else if (seg.type == 'tc' && seg.id != null) {
        final t = toolsById[seg.id];
        if (t != null && doneTools.add(t.id)) {
          widgets.add(Padding(
            padding: const EdgeInsets.only(top: 4),
            child: _LiveToolChip(conversationId: conversationId, tool: t),
          ));
        }
      } else if (seg.type == 'f' && seg.fileIndex != null) {
        final idx = seg.fileIndex!;
        if (idx >= 0 && idx < chat.liveFiles.length && doneFiles.add(idx)) {
          widgets.add(Padding(
            padding: const EdgeInsets.only(top: 6),
            child: _MediaFilesGallery(
              conversationId: conversationId,
              files: [chat.liveFiles[idx]],
              allTurnFiles: chat.liveFiles,
            ),
          ));
        }
      }
    }

    addThinking();
    for (final t in chat.liveTools) {
      if (doneTools.add(t.id)) {
        widgets.add(Padding(
          padding: const EdgeInsets.only(top: 4),
          child: _LiveToolChip(conversationId: conversationId, tool: t),
        ));
      }
    }
    addText();
    final leftover = [
      for (var i = 0; i < chat.liveFiles.length; i++)
        if (!doneFiles.contains(i)) chat.liveFiles[i],
    ];
    if (leftover.isNotEmpty) {
      widgets.add(Padding(
        padding: const EdgeInsets.only(top: 6),
        child: _MediaFilesGallery(conversationId: conversationId, files: leftover, allTurnFiles: chat.liveFiles),
      ));
    }

    return Padding(
      padding: const EdgeInsets.only(bottom: 14),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              SizedBox(
                width: 12,
                height: 12,
                child: CircularProgressIndicator(strokeWidth: 2, color: c.accent),
              ),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  chat.liveNotice ?? 'Generating…',
                  style: TextStyle(fontSize: 11.5, color: c.accent, fontWeight: FontWeight.w600),
                ),
              ),
            ],
          ),
          ...widgets,
          if (chat.steeringQueue.isNotEmpty)
            Padding(
              padding: const EdgeInsets.only(top: 6),
              child: Wrap(
                spacing: 6,
                children: [
                  for (final s in chat.steeringQueue)
                    Chip(
                      avatar: Icon(Icons.alt_route, size: 14, color: c.info),
                      label: Text('Steer queued: $s', style: const TextStyle(fontSize: 11)),
                      visualDensity: VisualDensity.compact,
                    ),
                ],
              ),
            ),
          if (chat.liveError != null)
            Padding(
              padding: const EdgeInsets.only(top: 6),
              child: Text(chat.liveError!, style: TextStyle(fontSize: 12, color: c.danger)),
            ),
        ],
      ),
    );
  }
}

class _ThinkingBox extends StatefulWidget {
  final String text;
  final bool live;
  const _ThinkingBox({required this.text, required this.live});

  @override
  State<_ThinkingBox> createState() => _ThinkingBoxState();
}

class _ThinkingBoxState extends State<_ThinkingBox> {
  bool _expanded = false;

  @override
  Widget build(BuildContext context) {
    final c = context.rc;
    return Container(
      decoration: BoxDecoration(
        color: c.surfaceAlt,
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: c.border),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          InkWell(
            borderRadius: BorderRadius.circular(10),
            onTap: () => setState(() => _expanded = !_expanded),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Icon(_expanded ? Icons.expand_less : Icons.expand_more, size: 16, color: c.muted),
                  const SizedBox(width: 4),
                  Text(
                    widget.live
                        ? 'Thinking… (${widget.text.length} chars)'
                        : 'Thought (${widget.text.length} chars)',
                    style: TextStyle(fontSize: 11.5, color: c.muted, fontWeight: FontWeight.w500),
                  ),
                ],
              ),
            ),
          ),
          if (_expanded)
            Container(
              width: double.infinity,
              padding: const EdgeInsets.fromLTRB(10, 0, 10, 8),
              child: SelectableText(
                widget.text,
                style: TextStyle(fontSize: 12, color: c.muted, height: 1.4),
              ),
            ),
        ],
      ),
    );
  }
}

class _PersistedToolChip extends StatefulWidget {
  final ToolCallSpec spec;
  final ChatMessage? resultMsg;
  const _PersistedToolChip({required this.spec, this.resultMsg});

  @override
  State<_PersistedToolChip> createState() => _PersistedToolChipState();
}

class _PersistedToolChipState extends State<_PersistedToolChip> {
  bool _open = false;

  @override
  Widget build(BuildContext context) {
    final c = context.rc;
    final cancelled = widget.resultMsg?.toolCancelled == true;
    final denied = !cancelled &&
        RegExp(r'^Tool (call )?denied|denied by you', caseSensitive: false)
            .hasMatch(widget.resultMsg?.content ?? '');
    final ms = widget.resultMsg?.toolDurationMs;
    final durLabel = ms != null ? ' · ${_fmtDuration(ms)}' : '';
    final statusColor = cancelled ? c.warning : (denied ? c.danger : c.accent);

    return Container(
      margin: const EdgeInsets.only(bottom: 4),
      decoration: BoxDecoration(
        color: c.surfaceAlt,
        borderRadius: BorderRadius.circular(8),
        border: Border.all(color: (cancelled || denied) ? statusColor.withValues(alpha: 0.6) : c.border),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          InkWell(
            borderRadius: BorderRadius.circular(8),
            onTap: () => setState(() => _open = !_open),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
              child: Row(
                mainAxisSize: _open ? MainAxisSize.max : MainAxisSize.min,
                children: [
                  Icon(_open ? Icons.expand_more : Icons.chevron_right, size: 14, color: c.muted),
                  const SizedBox(width: 4),
                  Icon(
                    cancelled
                        ? Icons.cancel_outlined
                        : (denied ? Icons.block : Icons.build_outlined),
                    size: 13,
                    color: statusColor,
                  ),
                  const SizedBox(width: 5),
                  Flexible(
                    child: Text(
                      widget.spec.name,
                      style: TextStyle(fontFamily: 'monospace', fontSize: 11.5, color: c.text),
                      overflow: TextOverflow.ellipsis,
                    ),
                  ),
                  Text(
                    cancelled
                        ? ' · cancelled$durLabel'
                        : (denied ? ' · denied$durLabel' : durLabel),
                    style: TextStyle(fontSize: 10.5, color: (cancelled || denied) ? statusColor : c.muted),
                  ),
                ],
              ),
            ),
          ),
          if (_open)
            Padding(
              padding: const EdgeInsets.fromLTRB(8, 2, 8, 8),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text('Arguments', style: TextStyle(fontSize: 10.5, color: c.muted, fontWeight: FontWeight.w600)),
                  const SizedBox(height: 2),
                  _MonoBox(text: _prettyJson(widget.spec.rawArguments)),
                  if (widget.resultMsg != null) ...[
                    const SizedBox(height: 6),
                    Text('Result', style: TextStyle(fontSize: 10.5, color: c.muted, fontWeight: FontWeight.w600)),
                    const SizedBox(height: 2),
                    _MonoBox(text: widget.resultMsg!.content),
                  ],
                ],
              ),
            ),
        ],
      ),
    );
  }
}

class _LiveToolChip extends StatefulWidget {
  final int conversationId;
  final LiveToolCall tool;
  const _LiveToolChip({required this.conversationId, required this.tool});

  @override
  State<_LiveToolChip> createState() => _LiveToolChipState();
}

class _LiveToolChipState extends State<_LiveToolChip> {
  bool _open = false;
  Timer? _tick;

  @override
  void initState() {
    super.initState();
    _syncTimer();
  }

  @override
  void didUpdateWidget(covariant _LiveToolChip oldWidget) {
    super.didUpdateWidget(oldWidget);
    _syncTimer();
  }

  void _syncTimer() {
    final running = widget.tool.status == 'running' || widget.tool.status == 'generating';
    if (running && _tick == null) {
      _tick = Timer.periodic(const Duration(seconds: 1), (_) {
        if (mounted) setState(() {});
      });
    } else if (!running && _tick != null) {
      _tick?.cancel();
      _tick = null;
    }
  }

  @override
  void dispose() {
    _tick?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final c = context.rc;
    final t = widget.tool;
    final running = t.status == 'running' || t.status == 'generating';
    final isPaused = t.pauseState == 'paused' || t.pauseState == 'paused_llm_ready';
    final elapsedMs = t.durationMs ?? DateTime.now().difference(t.startedAt).inMilliseconds;
    final pct = t.progress != null ? ' · ${t.progress!.toStringAsFixed(0)}%' : '';

    return Container(
      margin: const EdgeInsets.only(bottom: 4),
      decoration: BoxDecoration(
        color: c.surfaceAlt,
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: running ? c.accent.withValues(alpha: 0.65) : c.border),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          InkWell(
            borderRadius: BorderRadius.circular(10),
            onTap: () => setState(() => _open = !_open),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 6),
              child: Row(
                children: [
                  if (running)
                    SizedBox(
                      width: 12,
                      height: 12,
                      child: CircularProgressIndicator(strokeWidth: 1.8, color: c.accent),
                    )
                  else
                    Icon(
                      t.status == 'done' ? Icons.check_circle_outline : Icons.error_outline,
                      size: 14,
                      color: t.status == 'done' ? c.success : c.warning,
                    ),
                  const SizedBox(width: 6),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          '${t.name}$pct · ${_fmtDuration(elapsedMs)}',
                          style: TextStyle(fontFamily: 'monospace', fontSize: 11.5, color: c.text),
                          overflow: TextOverflow.ellipsis,
                        ),
                        if (running && (t.statusText != null || t.stage != null))
                          Text(
                            t.statusText ?? t.stage ?? '',
                            style: TextStyle(fontSize: 10.5, color: c.muted),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                      ],
                    ),
                  ),
                  if (t.logs.isNotEmpty || t.isVideoGenTool || t.prompts.isNotEmpty)
                    TextButton.icon(
                      onPressed: () {
                        Navigator.push(
                          context,
                          MaterialPageRoute(
                            builder: (_) => ToolTerminalScreen(
                              initialToolId: t.id,
                              conversationId: widget.conversationId,
                            ),
                          ),
                        );
                      },
                      icon: const Icon(Icons.terminal, size: 13),
                      label: const Text('Terminal', style: TextStyle(fontSize: 11)),
                      style: TextButton.styleFrom(
                        padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                        minimumSize: Size.zero,
                        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                      ),
                    ),
                  if (running)
                    IconButton(
                      tooltip: 'Cancel tool call',
                      icon: Icon(Icons.close, size: 15, color: c.danger),
                      onPressed: () => context.read<ChatController>().cancelTool(t.id),
                      padding: EdgeInsets.zero,
                      constraints: const BoxConstraints(minWidth: 24, minHeight: 24),
                    ),
                ],
              ),
            ),
          ),
          if (running && (t.progress != null || t.isVideoGenTool))
            Padding(
              padding: const EdgeInsets.fromLTRB(8, 0, 8, 6),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  LinearProgressIndicator(
                    value: t.progress != null ? (t.progress! / 100).clamp(0.0, 1.0) : null,
                    minHeight: 3.5,
                    color: isPaused ? c.warning : c.accent,
                    backgroundColor: c.border,
                    borderRadius: BorderRadius.circular(2),
                  ),
                  if (t.isVideoGenTool) ...[
                    const SizedBox(height: 6),
                    Wrap(
                      spacing: 6,
                      runSpacing: 4,
                      children: [
                        if (isPaused)
                          FilledButton.icon(
                            onPressed: () => context.read<ChatController>().pauseVideoBatch('resume', callId: t.id),
                            style: FilledButton.styleFrom(
                              backgroundColor: c.accent,
                              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                              minimumSize: Size.zero,
                              tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                            ),
                            icon: const Icon(Icons.play_arrow, size: 14),
                            label: const Text('Resume', style: TextStyle(fontSize: 11)),
                          )
                        else ...[
                          OutlinedButton.icon(
                            onPressed: () => context.read<ChatController>().pauseVideoBatch('now', callId: t.id),
                            style: OutlinedButton.styleFrom(
                              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                              minimumSize: Size.zero,
                              tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                            ),
                            icon: const Icon(Icons.pause, size: 13),
                            label: const Text('Pause', style: TextStyle(fontSize: 11)),
                          ),
                          OutlinedButton.icon(
                            onPressed: () => context.read<ChatController>().pauseVideoBatch('after_current', callId: t.id),
                            style: OutlinedButton.styleFrom(
                              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                              minimumSize: Size.zero,
                              tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                            ),
                            icon: const Icon(Icons.skip_next, size: 13),
                            label: const Text('After current', style: TextStyle(fontSize: 11)),
                          ),
                        ],
                      ],
                    ),
                  ],
                ],
              ),
            ),
          if (_open)
            Padding(
              padding: const EdgeInsets.fromLTRB(8, 2, 8, 8),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  if (t.rawArguments.isNotEmpty) _MonoBox(text: _prettyJson(t.rawArguments)),
                  if (t.subagentThought.isNotEmpty) ...[
                    const SizedBox(height: 4),
                    _MonoBox(text: t.subagentThought),
                  ],
                  if (t.result != null) ...[
                    const SizedBox(height: 4),
                    _MonoBox(text: t.result!),
                  ],
                ],
              ),
            ),
        ],
      ),
    );
  }
}

class _MonoBox extends StatelessWidget {
  final String text;
  const _MonoBox({required this.text});

  @override
  Widget build(BuildContext context) {
    final c = context.rc;
    return Container(
      width: double.infinity,
      constraints: const BoxConstraints(maxHeight: 180),
      padding: const EdgeInsets.all(8),
      decoration: BoxDecoration(
        color: c.codeBg,
        borderRadius: BorderRadius.circular(6),
      ),
      child: SingleChildScrollView(
        child: SelectableText(
          text,
          style: TextStyle(fontFamily: 'monospace', fontSize: 11, color: c.text, height: 1.35),
        ),
      ),
    );
  }
}

class _CodeBlockBuilder extends MarkdownElementBuilder {
  final RiSriColors colors;
  final bool isDark;

  _CodeBlockBuilder(this.colors, this.isDark);

  @override
  Widget? visitElementAfterWithContext(
    BuildContext context,
    md.Element element,
    TextStyle? preferredStyle,
    TextStyle? parentStyle,
  ) {
    // Only decorate multi-line fenced code blocks (not inline `code`)
    final text = element.textContent;
    final className = element.attributes['class'] ?? '';
    final isBlock = className.startsWith('language-') || text.contains('\n');
    if (!isBlock) return null;

    final lang = className.startsWith('language-')
        ? className.substring('language-'.length).trim()
        : '';
    return _MarkdownCodeCard(
      code: text.endsWith('\n') ? text.substring(0, text.length - 1) : text,
      language: lang,
      colors: colors,
      isDark: isDark,
    );
  }
}

class _MarkdownCodeCard extends StatefulWidget {
  final String code;
  final String language;
  final RiSriColors colors;
  final bool isDark;

  const _MarkdownCodeCard({
    required this.code,
    required this.language,
    required this.colors,
    required this.isDark,
  });

  @override
  State<_MarkdownCodeCard> createState() => _MarkdownCodeCardState();
}

class _MarkdownCodeCardState extends State<_MarkdownCodeCard> {
  bool _copied = false;

  @override
  Widget build(BuildContext context) {
    final c = widget.colors;
    return Container(
      width: double.infinity,
      margin: const EdgeInsets.symmetric(vertical: 4),
      decoration: BoxDecoration(
        color: c.codeBg,
        borderRadius: BorderRadius.circular(9),
        border: Border.all(color: c.border),
      ),
      clipBehavior: Clip.antiAlias,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
            decoration: BoxDecoration(
              color: c.surfaceAlt,
              border: Border(bottom: BorderSide(color: c.border)),
            ),
            child: Row(
              children: [
                Text(
                  widget.language.isEmpty ? 'code' : widget.language,
                  style: TextStyle(fontSize: 11, fontFamily: 'monospace', color: c.muted, fontWeight: FontWeight.w600),
                ),
                const Spacer(),
                InkWell(
                  borderRadius: BorderRadius.circular(6),
                  onTap: () async {
                    await Clipboard.setData(ClipboardData(text: widget.code));
                    if (!mounted) return;
                    setState(() => _copied = true);
                    Future.delayed(const Duration(seconds: 2), () {
                      if (mounted) setState(() => _copied = false);
                    });
                  },
                  child: Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Icon(_copied ? Icons.check : Icons.copy, size: 13, color: _copied ? c.success : c.muted),
                        const SizedBox(width: 4),
                        Text(_copied ? 'Copied' : 'Copy', style: TextStyle(fontSize: 11, color: _copied ? c.success : c.muted)),
                      ],
                    ),
                  ),
                ),
              ],
            ),
          ),
          SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            padding: const EdgeInsets.all(10),
            child: SelectableText(
              widget.code,
              style: TextStyle(
                fontFamily: 'monospace',
                fontSize: 12,
                height: 1.42,
                color: c.text,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _MarkdownContent extends StatelessWidget {
  final String text;
  final int conversationId;
  const _MarkdownContent({required this.text, required this.conversationId});

  @override
  Widget build(BuildContext context) {
    final c = context.rc;
    final isDark = Theme.of(context).brightness == Brightness.dark;
    return MarkdownBody(
      data: text,
      selectable: true,
      builders: {'code': _CodeBlockBuilder(c, isDark)},
      onTapLink: (label, href, title) async {
        if (href == null || href.isEmpty) return;
        if (href.startsWith('http://') || href.startsWith('https://')) {
          await launchUrl(Uri.parse(href), mode: LaunchMode.externalApplication);
        } else {
          await _downloadWorkspaceFile(context, conversationId, href, href.split('/').last);
        }
      },
      styleSheet: MarkdownStyleSheet(
        p: TextStyle(color: c.text, fontSize: 14.5, height: 1.5),
        h1: TextStyle(color: c.text, fontSize: 19, fontWeight: FontWeight.w700),
        h2: TextStyle(color: c.text, fontSize: 17, fontWeight: FontWeight.w700),
        h3: TextStyle(color: c.text, fontSize: 15, fontWeight: FontWeight.w600),
        code: TextStyle(
          fontFamily: 'monospace',
          fontSize: 12.5,
          color: c.accent,
          backgroundColor: c.codeBg,
        ),
        codeblockDecoration: const BoxDecoration(color: Colors.transparent),
        codeblockPadding: EdgeInsets.zero,
        blockquoteDecoration: BoxDecoration(
          border: Border(left: BorderSide(color: c.accent, width: 3)),
          color: c.surfaceAlt,
        ),
        tableBorder: TableBorder.all(color: c.border),
        listBullet: TextStyle(color: c.text),
      ),
    );
  }
}

class _MediaFilesGallery extends StatelessWidget {
  final int conversationId;
  final List<MessageFile> files;
  final List<MessageFile>? allTurnFiles;
  final bool compact;

  const _MediaFilesGallery({
    required this.conversationId,
    required this.files,
    this.allTurnFiles,
    this.compact = false,
  });

  @override
  Widget build(BuildContext context) {
    final api = context.read<AppController>().api;
    final app = context.watch<AppController>();
    final c = context.rc;
    final images = files.where((f) => f.isImage).toList();
    final videos = files.where((f) => f.isVideo).toList();
    final audios = files.where((f) => f.isAudio).toList();
    final others = files.where((f) => !f.isImage && !f.isVideo && !f.isAudio).toList();

    final allImages = (allTurnFiles ?? files).where((f) => f.isImage).toList();
    final allVideos = (allTurnFiles ?? files).where((f) => f.isVideo).toList();

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        if (images.isNotEmpty)
          Wrap(
            spacing: 8,
            runSpacing: 8,
            children: [
              for (final img in images)
                _InlineImageCard(
                  conversationId: conversationId,
                  file: img,
                  gallery: allImages,
                  url: api.convFileRawUrl(conversationId, img.path),
                  headers: api.authHeaders,
                  compact: compact,
                ),
            ],
          ),
        for (final vid in videos)
          _InlineVideoCard(
            conversationId: conversationId,
            file: vid,
            gallery: allVideos,
            isAdmin: app.isAdmin,
          ),
        for (final aud in audios)
          _InlineAudioCard(conversationId: conversationId, file: aud),
        if (others.isNotEmpty) ...[
          if (images.isNotEmpty || videos.isNotEmpty || audios.isNotEmpty) const SizedBox(height: 6),
          Wrap(
            spacing: 6,
            runSpacing: 6,
            children: [
              for (final f in others)
                ActionChip(
                  avatar: Icon(Icons.download_outlined, size: 16, color: c.accent),
                  label: Text(
                    f.size != null ? '${f.name} (${_fmtBytes(f.size!)})' : f.name,
                    style: const TextStyle(fontSize: 12),
                    overflow: TextOverflow.ellipsis,
                  ),
                  onPressed: () => _downloadWorkspaceFile(context, conversationId, f.path, f.name),
                ),
            ],
          ),
        ],
      ],
    );
  }
}

class _InlineImageCard extends StatelessWidget {
  final int conversationId;
  final MessageFile file;
  final List<MessageFile> gallery;
  final String url;
  final Map<String, String> headers;
  final bool compact;

  const _InlineImageCard({
    required this.conversationId,
    required this.file,
    required this.gallery,
    required this.url,
    required this.headers,
    required this.compact,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.rc;
    final idx = gallery.indexWhere((g) => g.path == file.path);
    return Container(
      width: compact ? 140 : 210,
      decoration: BoxDecoration(
        color: c.surfaceAlt,
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: c.border),
      ),
      clipBehavior: Clip.antiAlias,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          GestureDetector(
            onTap: () {
              Navigator.push(
                context,
                MaterialPageRoute(
                  builder: (_) => MediaViewerScreen(
                    conversationId: conversationId,
                    filePath: file.path,
                    fileName: file.name,
                    kind: 'image',
                    gallery: gallery,
                    initialIndex: idx < 0 ? 0 : idx,
                  ),
                ),
              );
            },
            child: Image.network(
              url,
              headers: headers,
              height: compact ? 115 : 165,
              fit: BoxFit.cover,
              errorBuilder: (_, _, _) => Container(
                height: 110,
                color: c.surfaceAlt,
                alignment: Alignment.center,
                child: Text(file.name, style: TextStyle(fontSize: 11, color: c.muted)),
              ),
            ),
          ),
          if (!compact)
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
              child: Row(
                children: [
                  Expanded(
                    child: Text(
                      file.name,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(fontSize: 11, color: c.muted),
                    ),
                  ),
                  IconButton(
                    tooltip: 'Download',
                    icon: Icon(Icons.download_outlined, size: 15, color: c.muted),
                    padding: EdgeInsets.zero,
                    constraints: const BoxConstraints(minWidth: 26, minHeight: 26),
                    onPressed: () => _downloadWorkspaceFile(context, conversationId, file.path, file.name),
                  ),
                ],
              ),
            ),
        ],
      ),
    );
  }
}

class _InlineVideoCard extends StatelessWidget {
  final int conversationId;
  final MessageFile file;
  final List<MessageFile> gallery;
  final bool isAdmin;

  const _InlineVideoCard({
    required this.conversationId,
    required this.file,
    required this.gallery,
    required this.isAdmin,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.rc;
    final idx = gallery.indexWhere((g) => g.path == file.path);

    void openPlayer() {
      Navigator.push(
        context,
        MaterialPageRoute(
          builder: (_) => MediaViewerScreen(
            conversationId: conversationId,
            filePath: file.path,
            fileName: file.name,
            kind: 'video',
            gallery: gallery,
            initialIndex: idx < 0 ? 0 : idx,
          ),
        ),
      );
    }

    return Container(
      margin: const EdgeInsets.only(top: 6),
      padding: const EdgeInsets.all(10),
      decoration: BoxDecoration(
        color: c.surfaceAlt,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: c.border),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          InkWell(
            onTap: openPlayer,
            child: Row(
              children: [
                Container(
                  width: 44,
                  height: 44,
                  decoration: BoxDecoration(
                    color: c.accent.withValues(alpha: 0.18),
                    borderRadius: BorderRadius.circular(10),
                  ),
                  child: Icon(Icons.play_arrow_rounded, size: 28, color: c.accent),
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        file.name,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: c.text),
                      ),
                      Text(
                        file.size != null ? 'Video · ${_fmtBytes(file.size!)}' : 'Video',
                        style: TextStyle(fontSize: 11, color: c.muted),
                      ),
                    ],
                  ),
                ),
              ],
            ),
          ),
          const SizedBox(height: 8),
          Wrap(
            spacing: 6,
            runSpacing: 4,
            children: [
              FilledButton.icon(
                onPressed: openPlayer,
                style: FilledButton.styleFrom(
                  backgroundColor: c.accent,
                  padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                  minimumSize: Size.zero,
                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                ),
                icon: const Icon(Icons.play_arrow, size: 15),
                label: const Text('Play', style: TextStyle(fontSize: 11.5)),
              ),
              OutlinedButton.icon(
                onPressed: openPlayer,
                style: OutlinedButton.styleFrom(
                  padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                  minimumSize: Size.zero,
                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                ),
                icon: const Icon(Icons.auto_fix_high, size: 14),
                label: const Text('Upscale', style: TextStyle(fontSize: 11.5)),
              ),
              if (isAdmin)
                OutlinedButton.icon(
                  onPressed: () {
                    Navigator.push(
                      context,
                      MaterialPageRoute(
                        builder: (_) => YoutubeUploadScreen(
                          conversationId: conversationId,
                          videoPath: file.path,
                          videoName: file.name,
                        ),
                      ),
                    );
                  },
                  style: OutlinedButton.styleFrom(
                    padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                    minimumSize: Size.zero,
                    tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                  ),
                  icon: const Icon(Icons.upload_outlined, size: 14),
                  label: const Text('YouTube', style: TextStyle(fontSize: 11.5)),
                ),
              OutlinedButton.icon(
                onPressed: () => _downloadWorkspaceFile(context, conversationId, file.path, file.name),
                style: OutlinedButton.styleFrom(
                  padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                  minimumSize: Size.zero,
                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                ),
                icon: const Icon(Icons.download_outlined, size: 14),
                label: const Text('Save', style: TextStyle(fontSize: 11.5)),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

class _InlineAudioCard extends StatefulWidget {
  final int conversationId;
  final MessageFile file;

  const _InlineAudioCard({required this.conversationId, required this.file});

  @override
  State<_InlineAudioCard> createState() => _InlineAudioCardState();
}

class _InlineAudioCardState extends State<_InlineAudioCard> {
  AudioPlayer? _player;
  PlayerState _state = PlayerState.stopped;
  Duration _pos = Duration.zero;
  Duration _dur = Duration.zero;
  bool _loading = false;

  @override
  void dispose() {
    _player?.dispose();
    super.dispose();
  }

  Future<void> _togglePlay() async {
    if (_state == PlayerState.playing) {
      await _player?.pause();
      return;
    }
    if (_player != null) {
      await _player!.resume();
      return;
    }
    setState(() => _loading = true);
    try {
      final api = context.read<AppController>().api;
      final bytes = await api.downloadConvFileBytes(widget.conversationId, widget.file.path);
      final dir = await getTemporaryDirectory();
      final safe = widget.file.name.replaceAll(RegExp(r'[^a-zA-Z0-9._-]'), '_');
      final f = File('${dir.path}/inline_${widget.conversationId}_$safe');
      await f.writeAsBytes(bytes, flush: true);
      final p = AudioPlayer();
      p.onPlayerStateChanged.listen((s) {
        if (mounted) setState(() => _state = s);
      });
      p.onPositionChanged.listen((d) {
        if (mounted) setState(() => _pos = d);
      });
      p.onDurationChanged.listen((d) {
        if (mounted) setState(() => _dur = d);
      });
      await p.setSourceDeviceFile(f.path);
      if (!mounted) {
        await p.dispose();
        return;
      }
      _player = p;
      setState(() => _loading = false);
      await p.resume();
    } catch (e) {
      if (mounted) {
        setState(() => _loading = false);
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('Audio error: $e')));
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = context.rc;
    final playing = _state == PlayerState.playing;
    final maxMs = _dur.inMilliseconds > 0 ? _dur.inMilliseconds.toDouble() : 1.0;

    return Container(
      margin: const EdgeInsets.only(top: 6),
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
      decoration: BoxDecoration(
        color: c.surfaceAlt,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: c.border),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              IconButton.filled(
                style: IconButton.styleFrom(
                  backgroundColor: c.accent,
                  minimumSize: const Size(34, 34),
                  padding: EdgeInsets.zero,
                ),
                icon: _loading
                    ? const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white))
                    : Icon(playing ? Icons.pause : Icons.play_arrow, color: Colors.white, size: 20),
                onPressed: _loading ? null : _togglePlay,
              ),
              const SizedBox(width: 8),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      widget.file.name,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600, color: c.text),
                    ),
                    Text(
                      _dur.inMilliseconds > 0
                          ? '${_fmtMmSs(_pos)} / ${_fmtMmSs(_dur)}'
                          : (widget.file.size != null ? 'Audio · ${_fmtBytes(widget.file.size!)}' : 'Audio'),
                      style: TextStyle(fontSize: 11, color: c.muted),
                    ),
                  ],
                ),
              ),
              IconButton(
                tooltip: 'Download',
                icon: Icon(Icons.download_outlined, size: 18, color: c.muted),
                onPressed: () => _downloadWorkspaceFile(context, widget.conversationId, widget.file.path, widget.file.name),
              ),
            ],
          ),
          if (_player != null)
            SliderTheme(
              data: SliderTheme.of(context).copyWith(
                trackHeight: 2.5,
                thumbShape: const RoundSliderThumbShape(enabledThumbRadius: 6),
                overlayShape: const RoundSliderOverlayShape(overlayRadius: 12),
              ),
              child: Slider(
                value: _pos.inMilliseconds.toDouble().clamp(0, maxMs),
                max: maxMs,
                onChanged: (v) => _player?.seek(Duration(milliseconds: v.round())),
              ),
            ),
        ],
      ),
    );
  }
}

class _FileChangesBox extends StatefulWidget {
  final int conversationId;
  final List<FileChangeSummary> changes;
  const _FileChangesBox({required this.conversationId, required this.changes});

  @override
  State<_FileChangesBox> createState() => _FileChangesBoxState();
}

class _FileChangesBoxState extends State<_FileChangesBox> {
  final Set<int> _confirmRevertIds = {};
  final Set<int> _busyIds = {};

  Future<void> _onRevertTap(FileChangeSummary ch) async {
    if (!_confirmRevertIds.contains(ch.id)) {
      setState(() => _confirmRevertIds.add(ch.id));
      Future.delayed(const Duration(seconds: 4), () {
        if (mounted) setState(() => _confirmRevertIds.remove(ch.id));
      });
      return;
    }
    setState(() {
      _confirmRevertIds.remove(ch.id);
      _busyIds.add(ch.id);
    });
    try {
      await context.read<ChatController>().revertFileChange(ch.id);
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('Reverted ${ch.relPath}')));
      }
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
    } finally {
      if (mounted) setState(() => _busyIds.remove(ch.id));
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = context.rc;
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(8),
      decoration: BoxDecoration(
        color: c.surfaceAlt,
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: c.border),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            'Edited files (${widget.changes.length})',
            style: TextStyle(fontSize: 11, fontWeight: FontWeight.w600, color: c.muted),
          ),
          const SizedBox(height: 4),
          for (final ch in widget.changes)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 2),
              child: Row(
                children: [
                  Expanded(
                    child: Text(
                      ch.relPath,
                      style: TextStyle(fontFamily: 'monospace', fontSize: 11.5, color: c.text),
                      overflow: TextOverflow.ellipsis,
                    ),
                  ),
                  Text('+${ch.added}', style: TextStyle(fontSize: 11, color: c.diffAddText)),
                  const SizedBox(width: 4),
                  Text('−${ch.removed}', style: TextStyle(fontSize: 11, color: c.diffRemText)),
                  const SizedBox(width: 4),
                  TextButton(
                    onPressed: () {
                      Navigator.push(
                        context,
                        MaterialPageRoute(
                          builder: (_) => DiffViewerScreen(
                            conversationId: widget.conversationId,
                            changeId: ch.id,
                            title: ch.relPath,
                          ),
                        ),
                      );
                    },
                    style: TextButton.styleFrom(
                      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                      minimumSize: Size.zero,
                      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                    ),
                    child: const Text('Compare', style: TextStyle(fontSize: 11)),
                  ),
                  if (ch.revertedAt == null)
                    TextButton(
                      onPressed: _busyIds.contains(ch.id) ? null : () => _onRevertTap(ch),
                      style: TextButton.styleFrom(
                        foregroundColor: _confirmRevertIds.contains(ch.id) ? c.danger : c.warning,
                        padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                        minimumSize: Size.zero,
                        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                      ),
                      child: Text(
                        _busyIds.contains(ch.id)
                            ? '…'
                            : (_confirmRevertIds.contains(ch.id) ? 'Confirm?' : 'Revert'),
                        style: const TextStyle(fontSize: 11),
                      ),
                    )
                  else
                    Padding(
                      padding: const EdgeInsets.symmetric(horizontal: 4),
                      child: Text('reverted', style: TextStyle(fontSize: 10.5, color: c.muted)),
                    ),
                ],
              ),
            ),
        ],
      ),
    );
  }
}

class _MiniAction extends StatelessWidget {
  final IconData icon;
  final String label;
  final Color? color;
  final VoidCallback onTap;

  const _MiniAction({required this.icon, required this.label, this.color, required this.onTap});

  @override
  Widget build(BuildContext context) {
    final fg = color ?? context.rc.muted;
    return InkWell(
      borderRadius: BorderRadius.circular(6),
      onTap: onTap,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 3),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(icon, size: 13, color: fg),
            const SizedBox(width: 3),
            Text(label, style: TextStyle(fontSize: 11, color: fg)),
          ],
        ),
      ),
    );
  }
}

Future<void> _downloadWorkspaceFile(BuildContext context, int convId, String filePath, String name) async {
  try {
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('Downloading $name…')));
    final api = context.read<AppController>().api;
    final bytes = await api.downloadConvFileBytes(convId, filePath);
    final dir = await getTemporaryDirectory();
    final safeName = name.replaceAll(RegExp(r'[^a-zA-Z0-9._-]'), '_');
    final file = File('${dir.path}/$safeName');
    await file.writeAsBytes(bytes, flush: true);
    await SharePlus.instance.share(ShareParams(files: [XFile(file.path)], text: name));
  } catch (e) {
    if (context.mounted) {
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('Download failed: $e')));
    }
  }
}

String _prettyJson(String raw) {
  try {
    return const JsonEncoder.withIndent('  ').convert(jsonDecode(raw));
  } catch (_) {
    return raw;
  }
}

String _fmtBytes(int bytes) {
  if (bytes < 1024) return '$bytes B';
  if (bytes < 1024 * 1024) return '${(bytes / 1024).toStringAsFixed(1)} KB';
  return '${(bytes / (1024 * 1024)).toStringAsFixed(1)} MB';
}

String _fmtDuration(int ms) {
  final totalSec = ms / 1000.0;
  if (totalSec < 10) return '${totalSec.toStringAsFixed(1)}s';
  final h = (totalSec / 3600).floor();
  final m = ((totalSec % 3600) / 60).floor();
  final s = (totalSec % 60).floor();
  String p(int n) => n.toString().padLeft(2, '0');
  if (h > 0) return '${h}h ${p(m)}m ${p(s)}s';
  if (m > 0) return '${m}m ${p(s)}s';
  return '${s}s';
}

String _fmtMmSs(Duration d) {
  final m = d.inMinutes.remainder(60).toString().padLeft(2, '0');
  final s = d.inSeconds.remainder(60).toString().padLeft(2, '0');
  return '$m:$s';
}

({String local, String utc}) _formatStamp(String? raw) {
  if (raw == null || raw.trim().isEmpty) return (local: '', utc: '');
  final normalized = raw.contains('T') ? (raw.endsWith('Z') ? raw : '${raw}Z') : '${raw.replaceFirst(' ', 'T')}Z';
  final dt = DateTime.tryParse(normalized);
  if (dt == null) return (local: raw, utc: raw);
  final l = dt.toLocal();
  final now = DateTime.now();
  String p(int n) => n.toString().padLeft(2, '0');
  final hhmm = '${p(l.hour)}:${p(l.minute)}';
  final sameDay = l.year == now.year && l.month == now.month && l.day == now.day;
  final localStr = sameDay ? hhmm : '${l.month}/${l.day} $hhmm';
  return (local: localStr, utc: dt.toUtc().toIso8601String());
}
