class SystemPrompt {
  final int id;
  final String name;
  final String description;
  final String content;
  final bool isDefault;

  const SystemPrompt({
    required this.id,
    required this.name,
    this.description = '',
    required this.content,
    this.isDefault = false,
  });

  factory SystemPrompt.fromJson(Map<String, dynamic> j) {
    return SystemPrompt(
      id: (j['id'] as num?)?.toInt() ?? 0,
      name: (j['name'] ?? '').toString(),
      description: (j['description'] ?? '').toString(),
      content: (j['content'] ?? '').toString(),
      isDefault: j['is_default'] == true || j['is_default'] == 1,
    );
  }
}

class FsEntry {
  final String name;
  final String path;
  final bool isDir;
  final int? size;
  final String? mtime;
  final bool unreadable;

  const FsEntry({
    required this.name,
    required this.path,
    required this.isDir,
    this.size,
    this.mtime,
    this.unreadable = false,
  });

  factory FsEntry.fromJson(Map<String, dynamic> j) {
    return FsEntry(
      name: (j['name'] ?? '').toString(),
      path: (j['path'] ?? '').toString(),
      isDir: j['dir'] == true,
      size: (j['size'] as num?)?.toInt(),
      mtime: j['mtime']?.toString(),
      unreadable: j['unreadable'] == true,
    );
  }

  String get ext {
    final dot = name.lastIndexOf('.');
    return dot >= 0 ? name.substring(dot).toLowerCase() : '';
  }

  bool get isImage => const {
        '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.avif', '.ico'
      }.contains(ext);

  bool get isVideo => const {'.mp4', '.m4v', '.webm', '.mov', '.mkv'}.contains(ext);

  bool get isAudio => const {
        '.wav', '.mp3', '.ogg', '.oga', '.flac', '.m4a', '.aac', '.opus', '.weba'
      }.contains(ext);

  bool get isMarkdown => ext == '.md' || ext == '.markdown';
  bool get isHtml => ext == '.html' || ext == '.htm';
}

class FsListing {
  final String path;
  final String? root;
  final String? parent;
  final String? home;
  final List<FsEntry> drives;
  final List<FsEntry> entries;
  final int total;
  final bool truncated;

  const FsListing({
    required this.path,
    this.root,
    this.parent,
    this.home,
    this.drives = const [],
    required this.entries,
    this.total = 0,
    this.truncated = false,
  });

  factory FsListing.fromJson(Map<String, dynamic> j) {
    final rawEntries = j['entries'];
    final rawDrives = j['drives'];
    return FsListing(
      path: (j['path'] ?? '').toString(),
      root: j['root']?.toString(),
      parent: j['parent']?.toString(),
      home: j['home']?.toString(),
      drives: rawDrives is List
          ? rawDrives
              .whereType<Map>()
              .map((m) => FsEntry.fromJson(Map<String, dynamic>.from(m)))
              .toList()
          : const [],
      entries: rawEntries is List
          ? rawEntries
              .whereType<Map>()
              .map((m) => FsEntry.fromJson(Map<String, dynamic>.from(m)))
              .toList()
          : const [],
      total: (j['total'] as num?)?.toInt() ?? 0,
      truncated: j['truncated'] == true,
    );
  }
}

class MemoryItem {
  final int id;
  final String store; // 'manual' | 'auto'
  final String kind; // 'text' | 'face' | 'object' | 'image'
  final String scope; // 'global' | 'project'
  final String category;
  final String? key;
  final String content;
  final List<String> tags;
  final bool hasImage;
  final String? imageUrl;
  final String? createdAt;
  final String? updatedAt;

  const MemoryItem({
    required this.id,
    required this.store,
    this.kind = 'text',
    this.scope = 'global',
    this.category = 'general',
    this.key,
    required this.content,
    this.tags = const [],
    this.hasImage = false,
    this.imageUrl,
    this.createdAt,
    this.updatedAt,
  });

  factory MemoryItem.fromJson(Map<String, dynamic> j) {
    final rawTags = j['tags'];
    final tags = <String>[];
    if (rawTags is List) {
      tags.addAll(rawTags.map((e) => e.toString()).where((e) => e.isNotEmpty));
    } else if (rawTags is String && rawTags.trim().isNotEmpty) {
      tags.addAll(rawTags.split(',').map((e) => e.trim()).where((e) => e.isNotEmpty));
    }
    return MemoryItem(
      id: (j['id'] as num?)?.toInt() ?? 0,
      store: (j['store'] ?? 'manual').toString(),
      kind: (j['kind'] ?? 'text').toString(),
      scope: (j['scope'] ?? (j['project_id'] != null ? 'project' : 'global')).toString(),
      category: (j['category'] ?? 'general').toString(),
      key: j['key']?.toString(),
      content: (j['content'] ?? '').toString(),
      tags: tags,
      hasImage: j['has_image'] == true || j['image_url'] != null,
      imageUrl: j['image_url']?.toString(),
      createdAt: j['created_at']?.toString(),
      updatedAt: j['updated_at']?.toString(),
    );
  }

  bool get isVisual => kind != 'text' || hasImage;
}

class BackgroundTask {
  final String id;
  final String command;
  final String status; // 'running' | 'exited' | 'killed' | 'error'
  final int? pid;
  final int? exitCode;
  final int? conversationId;
  final String? cwd;
  final String? startedAt;
  final String? endedAt;
  final String output;

  const BackgroundTask({
    required this.id,
    required this.command,
    required this.status,
    this.pid,
    this.exitCode,
    this.conversationId,
    this.cwd,
    this.startedAt,
    this.endedAt,
    this.output = '',
  });

  factory BackgroundTask.fromJson(Map<String, dynamic> j) {
    return BackgroundTask(
      id: (j['id'] ?? '').toString(),
      command: (j['command'] ?? j['label'] ?? j['name'] ?? '').toString(),
      status: (j['status'] ?? 'unknown').toString(),
      pid: (j['pid'] as num?)?.toInt(),
      exitCode: (j['exitCode'] ?? j['exit_code']) is num
          ? ((j['exitCode'] ?? j['exit_code']) as num).toInt()
          : null,
      conversationId: (j['conversationId'] ?? j['conversation_id']) is num
          ? ((j['conversationId'] ?? j['conversation_id']) as num).toInt()
          : null,
      cwd: j['cwd']?.toString(),
      startedAt: (j['startedAt'] ?? j['started_at'])?.toString(),
      endedAt: (j['endedAt'] ?? j['ended_at'])?.toString(),
      output: (j['output'] ?? j['tail'] ?? '').toString(),
    );
  }

  bool get isRunning => status == 'running';
}

class SystemMetrics {
  final double? cpuPct;
  final double? cpuTemp;
  final double? ramPct;
  final double? ramUsedGb;
  final double? ramTotalGb;
  final String? gpuName;
  final double? gpuPct;
  final double? gpuTemp;
  final double? vramPct;
  final double? vramUsedGb;
  final double? vramTotalGb;

  const SystemMetrics({
    this.cpuPct,
    this.cpuTemp,
    this.ramPct,
    this.ramUsedGb,
    this.ramTotalGb,
    this.gpuName,
    this.gpuPct,
    this.gpuTemp,
    this.vramPct,
    this.vramUsedGb,
    this.vramTotalGb,
  });

  factory SystemMetrics.fromJson(Map<String, dynamic> j) {
    final cpu = j['cpu'] is Map ? j['cpu'] as Map : const {};
    final ram = j['ram'] is Map ? j['ram'] as Map : (j['memory'] is Map ? j['memory'] as Map : const {});
    final gpu = j['gpu'] is Map ? j['gpu'] as Map : const {};
    final vram = j['vram'] is Map ? j['vram'] as Map : (gpu['vram'] is Map ? gpu['vram'] as Map : const {});

    double? numVal(dynamic v) => v is num ? v.toDouble() : null;

    return SystemMetrics(
      cpuPct: numVal(cpu['percent'] ?? cpu['usage'] ?? j['cpu_pct']),
      cpuTemp: numVal(cpu['temp_c'] ?? cpu['temp'] ?? j['cpu_temp']),
      ramPct: numVal(ram['percent'] ?? ram['usage'] ?? j['ram_pct']),
      ramUsedGb: numVal(ram['used_gb'] ?? (ram['used_mb'] is num ? (ram['used_mb'] as num) / 1024 : null)),
      ramTotalGb: numVal(ram['total_gb'] ?? (ram['total_mb'] is num ? (ram['total_mb'] as num) / 1024 : null)),
      gpuName: (gpu['name'] ?? j['gpu_name'])?.toString(),
      gpuPct: numVal(gpu['percent'] ?? gpu['utilization'] ?? j['gpu_pct']),
      gpuTemp: numVal(gpu['temp_c'] ?? gpu['temp'] ?? j['gpu_temp']),
      vramPct: numVal(vram['percent'] ?? gpu['vram_percent'] ?? j['vram_pct']),
      vramUsedGb: numVal(vram['used_gb'] ??
          gpu['vram_used_gb'] ??
          (vram['used_mb'] is num ? (vram['used_mb'] as num) / 1024 : null) ??
          (gpu['vram_used_mb'] is num ? (gpu['vram_used_mb'] as num) / 1024 : null)),
      vramTotalGb: numVal(vram['total_gb'] ??
          gpu['vram_total_gb'] ??
          (vram['total_mb'] is num ? (vram['total_mb'] as num) / 1024 : null) ??
          (gpu['vram_total_mb'] is num ? (gpu['vram_total_mb'] as num) / 1024 : null)),
    );
  }
}

class IdeInstance {
  final String hwnd;
  final int? pid;
  final String title;
  final String workspace;
  final String? folder;
  final bool focused;

  const IdeInstance({
    required this.hwnd,
    this.pid,
    required this.title,
    required this.workspace,
    this.folder,
    this.focused = false,
  });

  factory IdeInstance.fromJson(Map<String, dynamic> j) {
    final title = (j['title'] ?? j['windowTitle'] ?? '').toString();
    final ws = (j['workspace'] ?? j['workspaceName'] ?? title).toString();
    return IdeInstance(
      hwnd: (j['hwnd'] ?? '').toString(),
      pid: (j['pid'] as num?)?.toInt(),
      title: title,
      workspace: ws.isNotEmpty ? ws : 'Antigravity IDE',
      folder: (j['folder'] ?? j['workspacePath'] ?? j['cwd'])?.toString(),
      focused: j['focused'] == true || j['isForeground'] == true,
    );
  }
}

class IdeChangedFile {
  final String path;
  final String name;
  final String? status;
  final int? added;
  final int? removed;

  const IdeChangedFile({
    required this.path,
    required this.name,
    this.status,
    this.added,
    this.removed,
  });

  factory IdeChangedFile.fromJson(Map<String, dynamic> j) {
    final p = (j['path'] ?? j['relPath'] ?? j['name'] ?? '').toString();
    final n = (j['name'] ?? p.split(RegExp(r'[/\\]')).last).toString();
    return IdeChangedFile(
      path: p,
      name: n,
      status: j['status']?.toString(),
      added: (j['added'] as num?)?.toInt(),
      removed: (j['removed'] as num?)?.toInt(),
    );
  }
}

class RemoteMonitor {
  final String id;
  final String label;
  final int width;
  final int height;
  final bool primary;

  const RemoteMonitor({
    required this.id,
    required this.label,
    this.width = 0,
    this.height = 0,
    this.primary = false,
  });

  factory RemoteMonitor.fromJson(Map<String, dynamic> j, int idx) {
    final id = (j['id'] ?? j['index'] ?? '$idx').toString();
    final w = (j['width'] as num?)?.toInt() ?? 0;
    final h = (j['height'] as num?)?.toInt() ?? 0;
    final primary = j['primary'] == true;
    final name = (j['label'] ?? j['name'] ?? 'Display ${idx + 1}').toString();
    return RemoteMonitor(
      id: id,
      label: w > 0 ? '$name (${w}x$h)' : name,
      width: w,
      height: h,
      primary: primary,
    );
  }
}

class RemoteStatus {
  final bool supported;
  final bool unlocked;
  final bool lockScreenAccess;
  final bool viaService;
  final bool sasAvailable;
  final String reason;
  final String? serviceNote;
  final String? pinNote;
  final List<String> rdpAddresses;
  final List<RemoteMonitor> screens;

  const RemoteStatus({
    this.supported = true,
    this.unlocked = false,
    this.lockScreenAccess = false,
    this.viaService = false,
    this.sasAvailable = false,
    this.reason = '',
    this.serviceNote,
    this.pinNote,
    this.rdpAddresses = const [],
    this.screens = const [],
  });

  bool get canView => unlocked || lockScreenAccess;

  factory RemoteStatus.fromJson(Map<String, dynamic> j) {
    final rawScreens = j['screens'] ?? j['monitors'] ?? const [];
    final screens = <RemoteMonitor>[];
    if (rawScreens is List) {
      for (var i = 0; i < rawScreens.length; i++) {
        if (rawScreens[i] is Map) {
          screens.add(RemoteMonitor.fromJson(Map<String, dynamic>.from(rawScreens[i] as Map), i));
        }
      }
    }
    final rdp = j['rdp'] is Map ? j['rdp'] as Map : const {};
    final addrs = rdp['addresses'] ?? j['rdpAddresses'] ?? const [];
    return RemoteStatus(
      supported: j['supported'] != false,
      unlocked: j['unlocked'] == true,
      lockScreenAccess: j['lockScreenAccess'] == true,
      viaService: j['viaService'] == true,
      sasAvailable: j['sasAvailable'] == true,
      reason: (j['reason'] ?? j['message'] ?? '').toString(),
      serviceNote: j['serviceNote']?.toString(),
      pinNote: j['pinNote']?.toString(),
      rdpAddresses: addrs is List ? addrs.map((e) => e.toString()).toList() : const [],
      screens: screens,
    );
  }
}

class RemoteWindow {
  final int handle;
  final String title;
  final String process;
  final bool minimized;

  const RemoteWindow({
    required this.handle,
    required this.title,
    this.process = '',
    this.minimized = false,
  });

  factory RemoteWindow.fromJson(Map<String, dynamic> j) {
    return RemoteWindow(
      handle: (j['handle'] as num?)?.toInt() ?? 0,
      title: (j['title'] ?? '').toString(),
      process: (j['process'] ?? '').toString(),
      minimized: j['minimized'] == true,
    );
  }
}

class RemoteScreenshot {
  final String name;
  final int size;
  final int? width;
  final int? height;
  final String? createdAt;
  final String? monitor;

  const RemoteScreenshot({
    required this.name,
    this.size = 0,
    this.width,
    this.height,
    this.createdAt,
    this.monitor,
  });

  factory RemoteScreenshot.fromJson(Map<String, dynamic> j) {
    return RemoteScreenshot(
      name: (j['name'] ?? '').toString(),
      size: (j['size'] as num?)?.toInt() ?? 0,
      width: (j['width'] as num?)?.toInt(),
      height: (j['height'] as num?)?.toInt(),
      createdAt: (j['createdAt'] ?? j['created_at'] ?? j['mtime'])?.toString(),
      monitor: j['monitor']?.toString(),
    );
  }
}
