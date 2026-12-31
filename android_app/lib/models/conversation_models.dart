import 'dart:convert';

List<String> _parseStringList(dynamic raw) {
  if (raw == null) return const [];
  if (raw is List) {
    return raw.map((e) => e.toString().trim()).where((e) => e.isNotEmpty).toList();
  }
  if (raw is String && raw.trim().isNotEmpty) {
    try {
      final decoded = jsonDecode(raw);
      if (decoded is List) {
        return decoded
            .map((e) => e.toString().trim())
            .where((e) => e.isNotEmpty)
            .toList();
      }
    } catch (_) {}
  }
  return const [];
}

class Conversation {
  final int id;
  final int? parentId;
  final String title;
  final int? promptId;
  final String? promptName;
  final String? model;
  final String? imageUrl;
  final String workdir;
  final String approvalMode; // 'ask' | 'auto'
  final String fileAccess; // 'restricted' | 'full'
  final String shellAccess; // 'restricted' | 'full'
  final bool filesEnabled;
  final bool shellEnabled;
  final bool pythonEnabled;
  final String pythonEnvMode; // 'venv' | 'global'
  final List<String> mcpDisabled;
  final List<String> mcpEnabled;
  final String reasoningEffort;
  final bool pinned;
  final int messageCount;
  final String preview;
  final String? createdAt;
  final String? updatedAt;

  const Conversation({
    required this.id,
    this.parentId,
    required this.title,
    this.promptId,
    this.promptName,
    this.model,
    this.imageUrl,
    required this.workdir,
    this.approvalMode = 'ask',
    this.fileAccess = 'restricted',
    this.shellAccess = 'restricted',
    this.filesEnabled = true,
    this.shellEnabled = true,
    this.pythonEnabled = true,
    this.pythonEnvMode = 'venv',
    this.mcpDisabled = const [],
    this.mcpEnabled = const [],
    this.reasoningEffort = 'auto',
    this.pinned = false,
    this.messageCount = 0,
    this.preview = '',
    this.createdAt,
    this.updatedAt,
  });

  factory Conversation.fromJson(Map<String, dynamic> j) {
    return Conversation(
      id: (j['id'] as num?)?.toInt() ?? 0,
      parentId: (j['parent_id'] as num?)?.toInt(),
      title: (j['title'] ?? 'New chat').toString(),
      promptId: (j['prompt_id'] as num?)?.toInt(),
      promptName: j['prompt_name']?.toString(),
      model: j['model']?.toString(),
      imageUrl: j['image_url']?.toString(),
      workdir: (j['workdir'] ?? '').toString(),
      approvalMode: (j['approval_mode'] ?? 'ask').toString(),
      fileAccess: (j['file_access'] ?? 'restricted').toString(),
      shellAccess: (j['shell_access'] ?? 'restricted').toString(),
      filesEnabled: j['files_enabled'] == true || j['files_enabled'] == 1,
      shellEnabled: j['shell_enabled'] == true || j['shell_enabled'] == 1,
      pythonEnabled: j['python_enabled'] == true || j['python_enabled'] == 1,
      pythonEnvMode: (j['python_env_mode'] ?? 'venv').toString(),
      mcpDisabled: _parseStringList(j['mcp_disabled']),
      mcpEnabled: _parseStringList(j['mcp_enabled']),
      reasoningEffort: (j['reasoning_effort'] ?? 'auto').toString(),
      pinned: j['pinned'] == true || j['pinned'] == 1,
      messageCount: (j['message_count'] as num?)?.toInt() ?? 0,
      preview: (j['preview'] ?? '').toString(),
      createdAt: j['created_at']?.toString(),
      updatedAt: j['updated_at']?.toString(),
    );
  }

  Conversation copyWith({
    String? title,
    int? promptId,
    String? promptName,
    String? model,
    String? workdir,
    String? approvalMode,
    String? fileAccess,
    String? shellAccess,
    bool? filesEnabled,
    bool? shellEnabled,
    bool? pythonEnabled,
    String? pythonEnvMode,
    List<String>? mcpDisabled,
    List<String>? mcpEnabled,
    String? reasoningEffort,
    bool? pinned,
    int? messageCount,
    String? preview,
    String? updatedAt,
  }) {
    return Conversation(
      id: id,
      parentId: parentId,
      title: title ?? this.title,
      promptId: promptId ?? this.promptId,
      promptName: promptName ?? this.promptName,
      model: model ?? this.model,
      imageUrl: imageUrl,
      workdir: workdir ?? this.workdir,
      approvalMode: approvalMode ?? this.approvalMode,
      fileAccess: fileAccess ?? this.fileAccess,
      shellAccess: shellAccess ?? this.shellAccess,
      filesEnabled: filesEnabled ?? this.filesEnabled,
      shellEnabled: shellEnabled ?? this.shellEnabled,
      pythonEnabled: pythonEnabled ?? this.pythonEnabled,
      pythonEnvMode: pythonEnvMode ?? this.pythonEnvMode,
      mcpDisabled: mcpDisabled ?? this.mcpDisabled,
      mcpEnabled: mcpEnabled ?? this.mcpEnabled,
      reasoningEffort: reasoningEffort ?? this.reasoningEffort,
      pinned: pinned ?? this.pinned,
      messageCount: messageCount ?? this.messageCount,
      preview: preview ?? this.preview,
      createdAt: createdAt,
      updatedAt: updatedAt ?? this.updatedAt,
    );
  }
}

class MessageFile {
  final String path;
  final String name;
  final int? size;
  final String? mtime;
  final String? callId;

  const MessageFile({
    required this.path,
    required this.name,
    this.size,
    this.mtime,
    this.callId,
  });

  factory MessageFile.fromJson(Map<String, dynamic> j) {
    final p = (j['path'] ?? '').toString();
    final n = (j['name'] ?? '').toString();
    return MessageFile(
      path: p,
      name: n.isNotEmpty ? n : p.split(RegExp(r'[/\\]')).last,
      size: (j['size'] as num?)?.toInt(),
      mtime: j['mtime']?.toString(),
      callId: j['id']?.toString(),
    );
  }

  String get ext {
    final dot = name.lastIndexOf('.');
    return dot >= 0 ? name.substring(dot).toLowerCase() : '';
  }

  bool get isImage => const {
        '.png',
        '.jpg',
        '.jpeg',
        '.gif',
        '.webp',
        '.bmp',
        '.avif',
      }.contains(ext);

  bool get isVideo => const {
        '.mp4',
        '.m4v',
        '.webm',
        '.mov',
        '.mkv',
      }.contains(ext);

  bool get isAudio => const {
        '.wav',
        '.mp3',
        '.ogg',
        '.oga',
        '.flac',
        '.m4a',
        '.aac',
        '.opus',
        '.weba',
      }.contains(ext);
}

class ToolCallSpec {
  final String id;
  final String name;
  final String rawArguments;

  const ToolCallSpec({
    required this.id,
    required this.name,
    required this.rawArguments,
  });

  factory ToolCallSpec.fromJson(Map<String, dynamic> j) {
    final fn = j['function'] is Map<String, dynamic>
        ? j['function'] as Map<String, dynamic>
        : const <String, dynamic>{};
    final args = fn['arguments'] ?? j['arguments'] ?? '';
    return ToolCallSpec(
      id: (j['id'] ?? '').toString(),
      name: (fn['name'] ?? j['name'] ?? '').toString(),
      rawArguments: args is String ? args : jsonEncode(args),
    );
  }
}

/// Ordered layout segment stored by RiSriGPT on assistant messages:
/// - `r`: reasoning / thinking
/// - `t`: markdown text
/// - `tc`: tool call (by `id`)
/// - `f`: created file (by `i` index into `files`)
class MessageSegment {
  final String type; // 'r' | 't' | 'tc' | 'f'
  final String? id;
  final int? fileIndex;

  const MessageSegment({required this.type, this.id, this.fileIndex});

  factory MessageSegment.fromJson(Map<String, dynamic> j) {
    return MessageSegment(
      type: (j['t'] ?? '').toString(),
      id: j['id']?.toString(),
      fileIndex: (j['i'] as num?)?.toInt(),
    );
  }
}

class TokenDetailEntry {
  final String label;
  final int promptTokens;
  final int completionTokens;
  final double? ppTokS;
  final double? tgTokS;
  final int? durationMs;

  const TokenDetailEntry({
    required this.label,
    this.promptTokens = 0,
    this.completionTokens = 0,
    this.ppTokS,
    this.tgTokS,
    this.durationMs,
  });

  factory TokenDetailEntry.fromJson(Map<String, dynamic> j, int idx) {
    return TokenDetailEntry(
      label: (j['label'] ?? j['name'] ?? j['part'] ?? 'Round ${idx + 1}').toString(),
      promptTokens: (j['prompt_tokens'] ?? j['in'] ?? j['prompt'] as num?) is num
          ? ((j['prompt_tokens'] ?? j['in'] ?? j['prompt']) as num).toInt()
          : 0,
      completionTokens: (j['completion_tokens'] ?? j['out'] ?? j['completion'] as num?) is num
          ? ((j['completion_tokens'] ?? j['out'] ?? j['completion']) as num).toInt()
          : 0,
      ppTokS: (j['pp_tok_s'] as num?)?.toDouble(),
      tgTokS: (j['tg_tok_s'] as num?)?.toDouble(),
      durationMs: (j['duration_ms'] as num?)?.toInt(),
    );
  }
}

class ChatMessage {
  final int id;
  final int conversationId;
  final String role; // 'user' | 'assistant' | 'tool' | 'system'
  final String content;
  final String? imageUrl;
  final List<ToolCallSpec> toolCalls;
  final String? toolCallId;
  final String? reasoning;
  final String? error;
  final String? createdAt;
  final int? durationMs;
  final int? promptTokens;
  final int? completionTokens;
  final double? ppTokS;
  final double? tgTokS;
  final int? toolDurationMs;
  final bool toolCancelled;
  final List<MessageFile> files;
  final List<MessageSegment> segments;
  final List<TokenDetailEntry> tokenDetail;

  const ChatMessage({
    required this.id,
    required this.conversationId,
    required this.role,
    required this.content,
    this.imageUrl,
    this.toolCalls = const [],
    this.toolCallId,
    this.reasoning,
    this.error,
    this.createdAt,
    this.durationMs,
    this.promptTokens,
    this.completionTokens,
    this.ppTokS,
    this.tgTokS,
    this.toolDurationMs,
    this.toolCancelled = false,
    this.files = const [],
    this.segments = const [],
    this.tokenDetail = const [],
  });

  bool get isIntermediateToolTurn => role == 'assistant' && toolCalls.isNotEmpty;

  factory ChatMessage.fromJson(Map<String, dynamic> j) {
    List<ToolCallSpec> calls = const [];
    final rawCalls = j['tool_calls'];
    if (rawCalls != null) {
      dynamic decoded = rawCalls;
      if (rawCalls is String && rawCalls.trim().isNotEmpty) {
        try {
          decoded = jsonDecode(rawCalls);
        } catch (_) {
          decoded = null;
        }
      }
      if (decoded is List) {
        calls = decoded
            .whereType<Map>()
            .map((m) => ToolCallSpec.fromJson(Map<String, dynamic>.from(m)))
            .toList();
      }
    }

    List<MessageFile> files = const [];
    final rawFiles = j['files'];
    if (rawFiles != null) {
      dynamic decoded = rawFiles;
      if (rawFiles is String && rawFiles.trim().isNotEmpty) {
        try {
          decoded = jsonDecode(rawFiles);
        } catch (_) {
          decoded = null;
        }
      }
      if (decoded is List) {
        files = decoded
            .whereType<Map>()
            .map((m) => MessageFile.fromJson(Map<String, dynamic>.from(m)))
            .toList();
      }
    }

    List<MessageSegment> segments = const [];
    final rawSegs = j['segments'];
    if (rawSegs != null) {
      dynamic decoded = rawSegs;
      if (rawSegs is String && rawSegs.trim().isNotEmpty) {
        try {
          decoded = jsonDecode(rawSegs);
        } catch (_) {
          decoded = null;
        }
      }
      if (decoded is List) {
        segments = decoded
            .whereType<Map>()
            .map((m) => MessageSegment.fromJson(Map<String, dynamic>.from(m)))
            .where((s) => s.type.isNotEmpty)
            .toList();
      }
    }

    List<TokenDetailEntry> tokenDetail = const [];
    final rawDetail = j['token_detail'];
    if (rawDetail != null) {
      dynamic decoded = rawDetail;
      if (rawDetail is String && rawDetail.trim().isNotEmpty) {
        try {
          decoded = jsonDecode(rawDetail);
        } catch (_) {
          decoded = null;
        }
      }
      if (decoded is List) {
        tokenDetail = [
          for (var i = 0; i < decoded.length; i++)
            if (decoded[i] is Map)
              TokenDetailEntry.fromJson(Map<String, dynamic>.from(decoded[i] as Map), i),
        ];
      }
    }

    return ChatMessage(
      id: (j['id'] as num?)?.toInt() ?? 0,
      conversationId: (j['conversation_id'] as num?)?.toInt() ?? 0,
      role: (j['role'] ?? 'assistant').toString(),
      content: (j['content'] ?? '').toString(),
      imageUrl: j['image_url']?.toString(),
      toolCalls: calls,
      toolCallId: j['tool_call_id']?.toString(),
      reasoning: j['reasoning']?.toString(),
      error: j['error']?.toString(),
      createdAt: j['created_at']?.toString(),
      durationMs: (j['duration_ms'] as num?)?.toInt(),
      promptTokens: (j['prompt_tokens'] as num?)?.toInt(),
      completionTokens: (j['completion_tokens'] as num?)?.toInt(),
      ppTokS: (j['pp_tok_s'] as num?)?.toDouble(),
      tgTokS: (j['tg_tok_s'] as num?)?.toDouble(),
      toolDurationMs: (j['tool_duration_ms'] as num?)?.toInt(),
      toolCancelled: j['tool_cancelled'] == true || j['tool_cancelled'] == 1,
      files: files,
      segments: segments,
      tokenDetail: tokenDetail,
    );
  }
}

class QueuedMessage {
  final String id;
  String content;

  QueuedMessage({required this.id, required this.content});
}

class FileChangeSummary {
  final int id;
  final int messageId;
  final String path;
  final String relPath;
  final bool beforeExists;
  final bool afterExists;
  final int added;
  final int removed;
  final String? revertedAt;

  const FileChangeSummary({
    required this.id,
    required this.messageId,
    required this.path,
    required this.relPath,
    required this.beforeExists,
    required this.afterExists,
    required this.added,
    required this.removed,
    this.revertedAt,
  });

  factory FileChangeSummary.fromJson(Map<String, dynamic> j) {
    return FileChangeSummary(
      id: (j['id'] as num?)?.toInt() ?? 0,
      messageId: (j['message_id'] as num?)?.toInt() ?? 0,
      path: (j['path'] ?? '').toString(),
      relPath: (j['rel_path'] ?? j['path'] ?? '').toString(),
      beforeExists: j['before_exists'] == true || j['before_exists'] == 1,
      afterExists: j['after_exists'] == true || j['after_exists'] == 1,
      added: (j['added'] as num?)?.toInt() ?? 0,
      removed: (j['removed'] as num?)?.toInt() ?? 0,
      revertedAt: j['reverted_at']?.toString(),
    );
  }
}

class DiffLine {
  final String type; // 'same' | 'add' | 'del'
  final String text;
  final int? oldLine;
  final int? newLine;

  const DiffLine({
    required this.type,
    required this.text,
    this.oldLine,
    this.newLine,
  });

  factory DiffLine.fromJson(Map<String, dynamic> j) {
    return DiffLine(
      type: (j['type'] ?? 'same').toString(),
      text: (j['text'] ?? j['line'] ?? '').toString(),
      oldLine: (j['oldLine'] ?? j['old_line'] ?? j['a']) is num
          ? ((j['oldLine'] ?? j['old_line'] ?? j['a']) as num).toInt()
          : null,
      newLine: (j['newLine'] ?? j['new_line'] ?? j['b']) is num
          ? ((j['newLine'] ?? j['new_line'] ?? j['b']) as num).toInt()
          : null,
    );
  }
}

class FileChangeDetail {
  final int id;
  final int messageId;
  final String path;
  final String relPath;
  final bool beforeExists;
  final bool afterExists;
  final String beforeText;
  final String afterText;
  final String? revertedAt;
  final List<DiffLine> diff;

  const FileChangeDetail({
    required this.id,
    required this.messageId,
    required this.path,
    required this.relPath,
    required this.beforeExists,
    required this.afterExists,
    required this.beforeText,
    required this.afterText,
    this.revertedAt,
    required this.diff,
  });

  factory FileChangeDetail.fromJson(Map<String, dynamic> j) {
    final rawDiff = j['diff'];
    return FileChangeDetail(
      id: (j['id'] as num?)?.toInt() ?? 0,
      messageId: (j['message_id'] as num?)?.toInt() ?? 0,
      path: (j['path'] ?? '').toString(),
      relPath: (j['rel_path'] ?? j['path'] ?? '').toString(),
      beforeExists: j['before_exists'] == true || j['before_exists'] == 1,
      afterExists: j['after_exists'] == true || j['after_exists'] == 1,
      beforeText: (j['before_text'] ?? '').toString(),
      afterText: (j['after_text'] ?? '').toString(),
      revertedAt: j['reverted_at']?.toString(),
      diff: rawDiff is List
          ? rawDiff
              .whereType<Map>()
              .map((m) => DiffLine.fromJson(Map<String, dynamic>.from(m)))
              .toList()
          : const [],
    );
  }
}

class ContextStatus {
  final int tokens;
  final int? window;
  final int? compressAt;
  final double? pct;
  final bool hasSummary;
  final int summarizedCount;

  const ContextStatus({
    this.tokens = 0,
    this.window,
    this.compressAt,
    this.pct,
    this.hasSummary = false,
    this.summarizedCount = 0,
  });

  factory ContextStatus.fromJson(Map<String, dynamic> j) {
    return ContextStatus(
      tokens: (j['tokens'] ?? j['used'] ?? j['estimated_tokens']) is num
          ? ((j['tokens'] ?? j['used'] ?? j['estimated_tokens']) as num).toInt()
          : 0,
      window: (j['window'] ?? j['context_window']) is num
          ? ((j['window'] ?? j['context_window']) as num).toInt()
          : null,
      compressAt: (j['compress_at'] ?? j['compressAt']) is num
          ? ((j['compress_at'] ?? j['compressAt']) as num).toInt()
          : null,
      pct: (j['pct'] ?? j['percent']) is num
          ? ((j['pct'] ?? j['percent']) as num).toDouble()
          : null,
      hasSummary: j['has_summary'] == true || j['hasSummary'] == true,
      summarizedCount: (j['summarized_count'] ?? j['summarized']) is num
          ? ((j['summarized_count'] ?? j['summarized']) as num).toInt()
          : 0,
    );
  }
}

class MessagePagination {
  final int totalMessages;
  final int totalTurns;
  final int hiddenTurns;
  final int hiddenMessages;
  final bool hasMore;
  final int? earliestId;

  const MessagePagination({
    this.totalMessages = 0,
    this.totalTurns = 0,
    this.hiddenTurns = 0,
    this.hiddenMessages = 0,
    this.hasMore = false,
    this.earliestId,
  });

  factory MessagePagination.fromJson(Map<String, dynamic> j) {
    return MessagePagination(
      totalMessages: (j['total_messages'] as num?)?.toInt() ?? 0,
      totalTurns: (j['total_turns'] as num?)?.toInt() ?? 0,
      hiddenTurns: (j['hidden_turns'] as num?)?.toInt() ?? 0,
      hiddenMessages: (j['hidden_messages'] as num?)?.toInt() ?? 0,
      hasMore: j['has_more'] == true,
      earliestId: (j['earliest_id'] as num?)?.toInt(),
    );
  }
}
