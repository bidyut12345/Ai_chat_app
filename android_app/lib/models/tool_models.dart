class McpToolInfo {
  final String name;
  final String description;

  const McpToolInfo({required this.name, this.description = ''});

  factory McpToolInfo.fromJson(dynamic raw) {
    if (raw is String) return McpToolInfo(name: raw);
    if (raw is Map) {
      return McpToolInfo(
        name: (raw['name'] ?? '').toString(),
        description: (raw['description'] ?? '').toString(),
      );
    }
    return const McpToolInfo(name: '');
  }
}

class McpServerInfo {
  final int id;
  final String name;
  final String transport; // 'builtin' | 'stdio' | 'http' | 'sse'
  final bool builtin;
  final String? builtinKey;
  final bool enabled;
  final String status; // 'connected' | 'disabled' | 'error' | ...
  final String? liveStatus;
  final String? error;
  final String approval; // 'auto' | 'always' | 'never'
  final String? command;
  final List<String> args;
  final String? url;
  final Map<String, String> headers;
  final Map<String, String> env;
  final List<McpToolInfo> tools;

  const McpServerInfo({
    required this.id,
    required this.name,
    required this.transport,
    this.builtin = false,
    this.builtinKey,
    this.enabled = true,
    this.status = 'disconnected',
    this.liveStatus,
    this.error,
    this.approval = 'auto',
    this.command,
    this.args = const [],
    this.url,
    this.headers = const {},
    this.env = const {},
    this.tools = const [],
  });

  factory McpServerInfo.fromJson(Map<String, dynamic> j) {
    final rawTools = j['tools'];
    final rawArgs = j['args'];
    final rawHeaders = j['headers'];
    final rawEnv = j['env'];
    return McpServerInfo(
      id: (j['id'] as num?)?.toInt() ?? 0,
      name: (j['name'] ?? '').toString(),
      transport: (j['transport'] ?? 'stdio').toString(),
      builtin: j['builtin'] == true || j['transport'] == 'builtin',
      builtinKey: j['builtin_key']?.toString(),
      enabled: j['enabled'] == true || j['enabled'] == 1,
      status: (j['status'] ?? 'disconnected').toString(),
      liveStatus: j['live_status']?.toString(),
      error: j['error']?.toString(),
      approval: (j['approval'] ?? 'auto').toString(),
      command: j['command']?.toString(),
      args: rawArgs is List ? rawArgs.map((e) => e.toString()).toList() : const [],
      url: j['url']?.toString(),
      headers: rawHeaders is Map
          ? rawHeaders.map((k, v) => MapEntry(k.toString(), v.toString()))
          : const {},
      env: rawEnv is Map
          ? rawEnv.map((k, v) => MapEntry(k.toString(), v.toString()))
          : const {},
      tools: rawTools is List
          ? rawTools.map(McpToolInfo.fromJson).where((t) => t.name.isNotEmpty).toList()
          : const [],
    );
  }
}

class ApprovalRequest {
  final String id;
  final int? conversationId;
  final String name;
  final Map<String, dynamic> arguments;
  final String title;
  final String summary;
  final String? detail;
  final String? risk;

  const ApprovalRequest({
    required this.id,
    this.conversationId,
    required this.name,
    this.arguments = const {},
    required this.title,
    required this.summary,
    this.detail,
    this.risk,
  });

  factory ApprovalRequest.fromJson(Map<String, dynamic> j) {
    return ApprovalRequest(
      id: (j['id'] ?? '').toString(),
      conversationId: (j['conversationId'] ?? j['conversation_id']) is num
          ? ((j['conversationId'] ?? j['conversation_id']) as num).toInt()
          : null,
      name: (j['name'] ?? '').toString(),
      arguments: j['arguments'] is Map
          ? Map<String, dynamic>.from(j['arguments'] as Map)
          : const {},
      title: (j['title'] ?? j['action'] ?? j['name'] ?? 'Approve tool call').toString(),
      summary: (j['summary'] ?? j['description'] ?? '').toString(),
      detail: j['detail']?.toString(),
      risk: j['risk']?.toString(),
    );
  }
}

class QuestionOption {
  final String label;
  final String description;

  const QuestionOption({required this.label, this.description = ''});

  factory QuestionOption.fromJson(dynamic raw) {
    if (raw is String) return QuestionOption(label: raw);
    if (raw is Map) {
      return QuestionOption(
        label: (raw['label'] ?? raw['text'] ?? raw['value'] ?? '').toString(),
        description: (raw['description'] ?? '').toString(),
      );
    }
    return const QuestionOption(label: '');
  }
}

class QuestionItem {
  final String id;
  final String question;
  final String? header;
  final List<QuestionOption> options;
  final bool multiSelect;

  const QuestionItem({
    required this.id,
    required this.question,
    this.header,
    this.options = const [],
    this.multiSelect = false,
  });

  factory QuestionItem.fromJson(Map<String, dynamic> j, int idx) {
    final rawOpts = j['options'];
    return QuestionItem(
      id: (j['id'] ?? 'q_$idx').toString(),
      question: (j['question'] ?? 'Question ${idx + 1}').toString(),
      header: j['header']?.toString(),
      options: rawOpts is List
          ? rawOpts.map(QuestionOption.fromJson).where((o) => o.label.isNotEmpty).toList()
          : const [],
      multiSelect: j['multiSelect'] == true || j['is_multi_select'] == true,
    );
  }
}

class PendingQuestion {
  final String id;
  final int? conversationId;
  final String? toolCallId;
  final List<QuestionItem> questions;

  const PendingQuestion({
    required this.id,
    this.conversationId,
    this.toolCallId,
    required this.questions,
  });

  factory PendingQuestion.fromJson(Map<String, dynamic> j) {
    final raw = j['questions'];
    final items = <QuestionItem>[];
    if (raw is List) {
      for (var i = 0; i < raw.length; i++) {
        if (raw[i] is Map) {
          items.add(QuestionItem.fromJson(Map<String, dynamic>.from(raw[i] as Map), i));
        }
      }
    }
    return PendingQuestion(
      id: (j['id'] ?? j['toolCallId'] ?? '').toString(),
      conversationId: (j['conversationId'] ?? j['conversation_id']) is num
          ? ((j['conversationId'] ?? j['conversation_id']) as num).toInt()
          : null,
      toolCallId: j['toolCallId']?.toString(),
      questions: items,
    );
  }
}

class PromptEntry {
  final String kind;
  final int index;
  final String label;
  final num? seconds;
  final String prompt;
  final String negativePrompt;
  final List<String> referenceImages;

  const PromptEntry({
    this.kind = 'segment',
    this.index = 1,
    required this.label,
    this.seconds,
    required this.prompt,
    this.negativePrompt = '',
    this.referenceImages = const [],
  });

  factory PromptEntry.fromJson(Map<String, dynamic> j, int fallbackIdx) {
    final refs = j['reference_images'];
    return PromptEntry(
      kind: (j['kind'] ?? 'segment').toString(),
      index: (j['index'] as num?)?.toInt() ?? fallbackIdx + 1,
      label: (j['label'] ?? 'Prompt #${fallbackIdx + 1}').toString(),
      seconds: j['seconds'] as num?,
      prompt: (j['prompt'] ?? '').toString(),
      negativePrompt: (j['negative_prompt'] ?? '').toString(),
      referenceImages: refs is List ? refs.map((e) => e.toString()).toList() : const [],
    );
  }
}

class LiveToolCall {
  final String id;
  final String name;
  String rawArguments;
  int argsChars;
  String status; // 'generating' | 'running' | 'done' | 'cancelled' | 'denied' | 'unavailable'
  String? result;
  int? durationMs;
  DateTime startedAt;
  double? progress;
  String? stage;
  String? statusText;
  String? phase;
  String? pauseMode;
  String? pauseState;
  int? etaMs;
  String subagentThought;
  List<String> logs;
  List<PromptEntry> prompts;
  Map<String, dynamic>? promptMeta;

  LiveToolCall({
    required this.id,
    required this.name,
    this.rawArguments = '',
    this.argsChars = 0,
    this.status = 'running',
    this.result,
    this.durationMs,
    DateTime? startedAt,
    this.progress,
    this.stage,
    this.statusText,
    this.phase,
    this.pauseMode,
    this.pauseState,
    this.etaMs,
    this.subagentThought = '',
    List<String>? logs,
    List<PromptEntry>? prompts,
    this.promptMeta,
  })  : startedAt = startedAt ?? DateTime.now(),
        logs = logs ?? [],
        prompts = prompts ?? [];

  bool get isVideoGenTool {
    final lower = name.toLowerCase();
    return lower.contains('generate_video') ||
        lower.contains('edit_video') ||
        lower.contains('upscale_video') ||
        lower.contains('process_video_batch') ||
        lower.contains('process_long_video') ||
        lower.contains('merge_videos') ||
        lower.contains('generate_shots');
  }
}
