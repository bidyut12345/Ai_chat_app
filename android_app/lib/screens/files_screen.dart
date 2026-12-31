import 'dart:io';
import 'package:file_picker/file_picker.dart';
import 'package:flutter/services.dart';
import 'package:flutter_markdown_plus/flutter_markdown_plus.dart';
import 'package:material_ui/material_ui.dart';
import 'package:path_provider/path_provider.dart';
import 'package:provider/provider.dart';
import 'package:share_plus/share_plus.dart';
import 'package:webview_flutter/webview_flutter.dart';
import '../core/api_client.dart';
import '../core/theme.dart';
import '../models/feature_models.dart';
import '../state/app_controller.dart';
import '../state/chat_controller.dart';
import '../widgets/code_viewer.dart';
import 'media_viewer_screen.dart';

class FilesScreen extends StatefulWidget {
  final int conversationId;
  final String? initialPath;

  const FilesScreen({
    super.key,
    required this.conversationId,
    this.initialPath,
  });

  @override
  State<FilesScreen> createState() => _FilesScreenState();
}

class _FilesScreenState extends State<FilesScreen> {
  FsListing? _listing;
  String _currentPath = '';
  bool _loading = true;
  String? _error;

  String _search = '';
  String _kindFilter = 'all'; // all | images | videos | audio | code | folders
  String _sortBy = 'name'; // name | mtime | size | type
  bool _tilesView = true;

  @override
  void initState() {
    super.initState();
    _currentPath = widget.initialPath ?? '';
    _load();
  }

  Future<void> _load([String? path]) async {
    final target = path ?? _currentPath;
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final api = context.read<AppController>().api;
      final j = await api.listConvFs(widget.conversationId, target);
      if (!mounted) return;
      final l = FsListing.fromJson(j);
      setState(() {
        _listing = l;
        _currentPath = l.path;
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e.toString();
        _loading = false;
      });
    }
  }

  List<FsEntry> get _filteredEntries {
    final raw = _listing?.entries ?? const <FsEntry>[];
    final q = _search.trim().toLowerCase();
    final filtered = raw.where((e) {
      if (q.isNotEmpty && !e.name.toLowerCase().contains(q)) return false;
      switch (_kindFilter) {
        case 'images':
          return !e.isDir && e.isImage;
        case 'videos':
          return !e.isDir && e.isVideo;
        case 'audio':
          return !e.isDir && e.isAudio;
        case 'code':
          return !e.isDir && !e.isImage && !e.isVideo && !e.isAudio;
        case 'folders':
          return e.isDir;
        default:
          return true;
      }
    }).toList();

    filtered.sort((a, b) {
      if (a.isDir != b.isDir) return a.isDir ? -1 : 1;
      switch (_sortBy) {
        case 'mtime':
          return (b.mtime ?? '').compareTo(a.mtime ?? '');
        case 'size':
          return (b.size ?? 0).compareTo(a.size ?? 0);
        case 'type':
          final cmp = a.ext.compareTo(b.ext);
          return cmp != 0 ? cmp : a.name.toLowerCase().compareTo(b.name.toLowerCase());
        default:
          return a.name.toLowerCase().compareTo(b.name.toLowerCase());
      }
    });
    return filtered;
  }

  Future<void> _createFolder() async {
    final ctrl = TextEditingController();
    final name = await showDialog<String>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('New folder'),
        content: TextField(
          controller: ctrl,
          autofocus: true,
          decoration: const InputDecoration(hintText: 'Folder name'),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('Cancel')),
          FilledButton(onPressed: () => Navigator.pop(ctx, ctrl.text.trim()), child: const Text('Create')),
        ],
      ),
    );
    if (name == null || name.isEmpty || !mounted) return;
    try {
      final sep = _currentPath.contains('\\') ? '\\' : '/';
      final full = _currentPath.endsWith(sep) ? '$_currentPath$name' : '$_currentPath$sep$name';
      await context.read<AppController>().api.mkdirConvFs(widget.conversationId, full);
      await _load();
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
    }
  }

  Future<void> _uploadFiles() async {
    final files = await FilePicker.pickFiles();
    if (files.isEmpty || !mounted) return;
    final api = context.read<AppController>().api;
    final sep = _currentPath.contains('\\') ? '\\' : '/';
    var okCount = 0;
    for (final f in files) {
      final bytes = await f.readAsBytes();
      final dest = _currentPath.endsWith(sep) ? '$_currentPath${f.name}' : '$_currentPath$sep${f.name}';
      try {
        await api.uploadConvFile(widget.conversationId, dest, bytes);
        okCount++;
      } catch (e) {
        if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('Failed ${f.name}: $e')));
      }
    }
    if (mounted && okCount > 0) {
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('Uploaded $okCount file(s)')));
      await _load();
    }
  }

  Future<void> _downloadZip() async {
    try {
      ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('Zipping folder…')));
      final api = context.read<AppController>().api;
      final bytes = await api.downloadConvZipBytes(widget.conversationId, _currentPath);
      final dir = await getTemporaryDirectory();
      final base = _currentPath.split(RegExp(r'[/\\]')).where((s) => s.isNotEmpty).lastOrNull ?? 'workspace';
      final file = File('${dir.path}/$base.zip');
      await file.writeAsBytes(bytes, flush: true);
      await SharePlus.instance.share(ShareParams(files: [XFile(file.path)], text: '$base.zip'));
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('Zip failed: $e')));
    }
  }

  Future<void> _renameEntry(FsEntry entry) async {
    final ctrl = TextEditingController(text: entry.name);
    final nextName = await showDialog<String>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('Rename'),
        content: TextField(controller: ctrl, autofocus: true),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('Cancel')),
          FilledButton(onPressed: () => Navigator.pop(ctx, ctrl.text.trim()), child: const Text('Rename')),
        ],
      ),
    );
    if (nextName == null || nextName.isEmpty || nextName == entry.name || !mounted) return;
    try {
      final sep = entry.path.contains('\\') ? '\\' : '/';
      final parent = entry.path.substring(0, entry.path.lastIndexOf(sep));
      final to = '$parent$sep$nextName';
      await context.read<AppController>().api.renameConvFs(widget.conversationId, entry.path, to);
      await _load();
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
    }
  }

  Future<void> _deleteEntry(FsEntry entry) async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('Delete?'),
        content: Text('Permanently delete "${entry.name}"?'),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Cancel')),
          FilledButton(
            onPressed: () => Navigator.pop(ctx, true),
            style: FilledButton.styleFrom(backgroundColor: context.rc.danger),
            child: const Text('Delete'),
          ),
        ],
      ),
    );
    if (ok != true || !mounted) return;
    try {
      await context.read<AppController>().api.deleteConvFs(widget.conversationId, entry.path);
      await _load();
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
    }
  }

  Future<void> _downloadFile(FsEntry entry) async {
    try {
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('Downloading ${entry.name}…')));
      final bytes = await context.read<AppController>().api.downloadConvFileBytes(widget.conversationId, entry.path);
      final dir = await getTemporaryDirectory();
      final safe = entry.name.replaceAll(RegExp(r'[^a-zA-Z0-9._-]'), '_');
      final file = File('${dir.path}/$safe');
      await file.writeAsBytes(bytes, flush: true);
      await SharePlus.instance.share(ShareParams(files: [XFile(file.path)], text: entry.name));
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
    }
  }

  void _openEntry(FsEntry entry) {
    if (entry.isDir) {
      _load(entry.path);
      return;
    }
    if (entry.isImage || entry.isVideo || entry.isAudio) {
      Navigator.push(
        context,
        MaterialPageRoute(
          builder: (_) => MediaViewerScreen(
            conversationId: widget.conversationId,
            filePath: entry.path,
            fileName: entry.name,
            kind: entry.isVideo ? 'video' : (entry.isAudio ? 'audio' : 'image'),
          ),
        ),
      );
      return;
    }
    Navigator.push(
      context,
      MaterialPageRoute(
        builder: (_) => _TextFileViewerScreen(
          conversationId: widget.conversationId,
          entry: entry,
        ),
      ),
    );
  }

  void _showEntryMenu(FsEntry e) {
    showModalBottomSheet(
      context: context,
      builder: (ctx) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            ListTile(
              title: Text(e.name, maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(fontWeight: FontWeight.w600)),
              subtitle: e.size != null ? Text(_fmtSize(e.size!)) : null,
            ),
            if (!e.isDir)
              ListTile(
                leading: const Icon(Icons.attach_file),
                title: const Text('Attach to chat'),
                onTap: () {
                  Navigator.pop(ctx);
                  context.read<ChatController>().addAttachment(
                        PendingAttachment(name: e.name, serverPath: e.path, isImage: e.isImage, size: e.size),
                      );
                  ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('Attached ${e.name}')));
                },
              ),
            if (!e.isDir)
              ListTile(
                leading: const Icon(Icons.download_outlined),
                title: const Text('Download / Share'),
                onTap: () {
                  Navigator.pop(ctx);
                  _downloadFile(e);
                },
              ),
            ListTile(
              leading: const Icon(Icons.edit_outlined),
              title: const Text('Rename'),
              onTap: () {
                Navigator.pop(ctx);
                _renameEntry(e);
              },
            ),
            ListTile(
              leading: Icon(Icons.delete_outline, color: context.rc.danger),
              title: Text('Delete', style: TextStyle(color: context.rc.danger)),
              onTap: () {
                Navigator.pop(ctx);
                _deleteEntry(e);
              },
            ),
          ],
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final c = context.rc;
    final api = context.read<AppController>().api;
    final listing = _listing;
    final entries = _filteredEntries;

    return Scaffold(
      appBar: AppBar(
        title: Text('Workspace Files (${entries.length})'),
        actions: [
          IconButton(tooltip: 'Upload from device', icon: const Icon(Icons.upload_file_outlined), onPressed: _uploadFiles),
          IconButton(tooltip: 'New folder', icon: const Icon(Icons.create_new_folder_outlined), onPressed: _createFolder),
          IconButton(tooltip: 'Download folder as ZIP', icon: const Icon(Icons.archive_outlined), onPressed: _downloadZip),
          IconButton(tooltip: 'Refresh', icon: const Icon(Icons.refresh), onPressed: () => _load()),
        ],
      ),
      body: Column(
        children: [
          // Navigation & path bar
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 6),
            color: c.surfaceAlt,
            child: Row(
              children: [
                if (listing?.parent != null)
                  IconButton(
                    tooltip: 'Parent folder',
                    icon: const Icon(Icons.arrow_upward, size: 18),
                    onPressed: () => _load(listing!.parent),
                    visualDensity: VisualDensity.compact,
                  ),
                IconButton(
                  tooltip: 'Chat root folder',
                  icon: const Icon(Icons.home_outlined, size: 18),
                  onPressed: () => _load(''),
                  visualDensity: VisualDensity.compact,
                ),
                Expanded(
                  child: Text(
                    _currentPath.isEmpty ? '.' : _currentPath,
                    style: TextStyle(fontFamily: 'monospace', fontSize: 11.5, color: c.muted),
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
                IconButton(
                  tooltip: 'Copy path',
                  icon: const Icon(Icons.copy, size: 16),
                  onPressed: () {
                    Clipboard.setData(ClipboardData(text: _currentPath));
                    ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('Path copied')));
                  },
                  visualDensity: VisualDensity.compact,
                ),
              ],
            ),
          ),

          // Filter, kind pills, sort & Tiles/List toggle
          Padding(
            padding: const EdgeInsets.fromLTRB(10, 8, 10, 4),
            child: Column(
              children: [
                Row(
                  children: [
                    Expanded(
                      child: TextField(
                        decoration: const InputDecoration(
                          hintText: 'Filter files and folders…',
                          prefixIcon: Icon(Icons.search, size: 17),
                          isDense: true,
                          contentPadding: EdgeInsets.symmetric(horizontal: 10, vertical: 7),
                        ),
                        style: const TextStyle(fontSize: 13),
                        onChanged: (v) => setState(() => _search = v),
                      ),
                    ),
                    const SizedBox(width: 6),
                    DropdownButton<String>(
                      value: _sortBy,
                      isDense: true,
                      underline: const SizedBox.shrink(),
                      style: TextStyle(fontSize: 11.5, color: c.text),
                      items: const [
                        DropdownMenuItem(value: 'name', child: Text('Name')),
                        DropdownMenuItem(value: 'mtime', child: Text('Newest')),
                        DropdownMenuItem(value: 'size', child: Text('Largest')),
                        DropdownMenuItem(value: 'type', child: Text('Type')),
                      ],
                      onChanged: (v) => setState(() => _sortBy = v ?? 'name'),
                    ),
                    IconButton(
                      tooltip: _tilesView ? 'Switch to list view' : 'Switch to tiles view',
                      icon: Icon(_tilesView ? Icons.view_list : Icons.grid_view, size: 20),
                      onPressed: () => setState(() => _tilesView = !_tilesView),
                      visualDensity: VisualDensity.compact,
                    ),
                  ],
                ),
                const SizedBox(height: 6),
                SingleChildScrollView(
                  scrollDirection: Axis.horizontal,
                  child: Row(
                    children: [
                      for (final k in const [
                        ('all', 'All'),
                        ('images', 'Images'),
                        ('videos', 'Videos'),
                        ('audio', 'Audio'),
                        ('code', 'Code & Docs'),
                        ('folders', 'Folders'),
                      ])
                        Padding(
                          padding: const EdgeInsets.only(right: 6),
                          child: ChoiceChip(
                            label: Text(k.$2, style: const TextStyle(fontSize: 11)),
                            selected: _kindFilter == k.$1,
                            onSelected: (_) => setState(() => _kindFilter = k.$1),
                            visualDensity: VisualDensity.compact,
                          ),
                        ),
                    ],
                  ),
                ),
              ],
            ),
          ),

          Expanded(
            child: _loading
                ? const Center(child: CircularProgressIndicator())
                : _error != null
                    ? Center(child: Padding(padding: const EdgeInsets.all(20), child: Text(_error!, style: TextStyle(color: c.danger))))
                    : entries.isEmpty
                        ? Center(child: Text('No matching files.', style: TextStyle(color: c.muted)))
                        : _tilesView
                            ? _buildTiles(c, api, entries)
                            : _buildList(c, entries),
          ),
        ],
      ),
    );
  }

  Widget _buildTiles(RiSriColors c, RiSriApiClient api, List<FsEntry> entries) {
    return GridView.builder(
      padding: const EdgeInsets.all(10),
      gridDelegate: const SliverGridDelegateWithFixedCrossAxisCount(
        crossAxisCount: 3,
        mainAxisSpacing: 8,
        crossAxisSpacing: 8,
        childAspectRatio: 0.85,
      ),
      itemCount: entries.length,
      itemBuilder: (ctx, idx) {
        final e = entries[idx];
        return InkWell(
          borderRadius: BorderRadius.circular(10),
          onTap: () => _openEntry(e),
          onLongPress: () => _showEntryMenu(e),
          child: Container(
            decoration: BoxDecoration(
              color: c.surfaceAlt,
              borderRadius: BorderRadius.circular(10),
              border: Border.all(color: c.border),
            ),
            clipBehavior: Clip.antiAlias,
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Expanded(
                  child: e.isImage
                      ? Image.network(
                          api.convFileRawUrl(widget.conversationId, e.path),
                          headers: api.authHeaders,
                          fit: BoxFit.cover,
                          errorBuilder: (_, _, _) => Icon(Icons.image_outlined, size: 32, color: c.accent),
                        )
                      : Center(
                          child: Icon(
                            e.isDir
                                ? Icons.folder
                                : (e.isVideo
                                    ? Icons.movie_outlined
                                    : (e.isAudio ? Icons.audiotrack_outlined : Icons.description_outlined)),
                            size: 34,
                            color: e.isDir ? c.warning : c.accent,
                          ),
                        ),
                ),
                Padding(
                  padding: const EdgeInsets.fromLTRB(6, 4, 6, 5),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(e.name, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 11, color: c.text)),
                      if (e.size != null)
                        Text(_fmtSize(e.size!), style: TextStyle(fontSize: 9.5, color: c.muted)),
                    ],
                  ),
                ),
              ],
            ),
          ),
        );
      },
    );
  }

  Widget _buildList(RiSriColors c, List<FsEntry> entries) {
    return ListView.separated(
      itemCount: entries.length,
      separatorBuilder: (_, _) => Divider(height: 1, color: c.border.withValues(alpha: 0.4)),
      itemBuilder: (context, idx) {
        final e = entries[idx];
        return ListTile(
          dense: true,
          leading: Icon(
            e.isDir
                ? Icons.folder
                : (e.isImage
                    ? Icons.image_outlined
                    : (e.isVideo
                        ? Icons.movie_outlined
                        : (e.isAudio ? Icons.audiotrack_outlined : Icons.description_outlined))),
            color: e.isDir ? c.warning : c.accent,
          ),
          title: Text(e.name, style: TextStyle(fontSize: 13.5, color: c.text)),
          subtitle: e.size != null ? Text(_fmtSize(e.size!), style: TextStyle(fontSize: 11, color: c.muted)) : null,
          onTap: () => _openEntry(e),
          trailing: IconButton(
            icon: const Icon(Icons.more_vert, size: 18),
            onPressed: () => _showEntryMenu(e),
          ),
        );
      },
    );
  }
}

class _TextFileViewerScreen extends StatefulWidget {
  final int conversationId;
  final FsEntry entry;

  const _TextFileViewerScreen({required this.conversationId, required this.entry});

  @override
  State<_TextFileViewerScreen> createState() => _TextFileViewerScreenState();
}

class _TextFileViewerScreenState extends State<_TextFileViewerScreen> {
  String? _text;
  bool _loading = true;
  String? _error;
  bool _previewMode = true;
  bool _editing = false;
  bool _saving = false;
  final TextEditingController _editCtrl = TextEditingController();
  WebViewController? _webCtrl;

  bool get _supportsPreview => widget.entry.isMarkdown || widget.entry.isHtml;

  @override
  void initState() {
    super.initState();
    _previewMode = _supportsPreview;
    _load();
  }

  @override
  void dispose() {
    _editCtrl.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final api = context.read<AppController>().api;
      final res = await api.readConvFileText(widget.conversationId, widget.entry.path);
      final txt = res['text']?.toString();
      if (txt == null) {
        setState(() {
          _error = 'Binary or large file — use Download to open it.';
          _loading = false;
        });
        return;
      }
      _editCtrl.text = txt;
      if (widget.entry.isHtml) {
        final ctrl = WebViewController()
          ..setJavaScriptMode(JavaScriptMode.unrestricted)
          ..loadHtmlString(txt);
        _webCtrl = ctrl;
      }
      if (mounted) {
        setState(() {
          _text = txt;
          _loading = false;
        });
      }
    } catch (e) {
      if (mounted) {
        setState(() {
          _error = e.toString();
          _loading = false;
        });
      }
    }
  }

  Future<void> _save() async {
    setState(() => _saving = true);
    try {
      final api = context.read<AppController>().api;
      await api.writeConvFile(widget.conversationId, widget.entry.path, _editCtrl.text);
      if (widget.entry.isHtml && _webCtrl != null) {
        await _webCtrl!.loadHtmlString(_editCtrl.text);
      }
      if (!mounted) return;
      setState(() {
        _text = _editCtrl.text;
        _editing = false;
        _saving = false;
      });
      ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('File saved')));
    } catch (e) {
      if (mounted) {
        setState(() => _saving = false);
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('Save failed: $e')));
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = context.rc;
    return Scaffold(
      appBar: AppBar(
        title: Text(widget.entry.name, overflow: TextOverflow.ellipsis),
        actions: [
          if (_supportsPreview && !_editing && _text != null)
            TextButton(
              onPressed: () => setState(() => _previewMode = !_previewMode),
              child: Text(_previewMode ? 'Code' : 'Preview'),
            ),
          if (_text != null && !_editing)
            IconButton(
              tooltip: 'Edit file',
              icon: const Icon(Icons.edit_outlined),
              onPressed: () => setState(() {
                _editing = true;
                _editCtrl.text = _text ?? '';
              }),
            ),
          if (_editing) ...[
            TextButton(
              onPressed: _saving ? null : () => setState(() => _editing = false),
              child: const Text('Cancel'),
            ),
            FilledButton(
              onPressed: _saving ? null : _save,
              style: FilledButton.styleFrom(backgroundColor: c.accent),
              child: _saving
                  ? const SizedBox(width: 14, height: 14, child: CircularProgressIndicator(strokeWidth: 2))
                  : const Text('Save'),
            ),
            const SizedBox(width: 8),
          ],
        ],
      ),
      body: _loading
          ? const Center(child: CircularProgressIndicator())
          : _error != null
              ? Center(child: Padding(padding: const EdgeInsets.all(20), child: Text(_error!, style: TextStyle(color: c.muted))))
              : _editing
                  ? Padding(
                      padding: const EdgeInsets.all(10),
                      child: TextField(
                        controller: _editCtrl,
                        maxLines: null,
                        expands: true,
                        textAlignVertical: TextAlignVertical.top,
                        style: TextStyle(fontFamily: 'monospace', fontSize: 12.5, color: c.text),
                        decoration: const InputDecoration(border: OutlineInputBorder()),
                      ),
                    )
                  : (_supportsPreview && _previewMode)
                      ? (widget.entry.isMarkdown
                          ? Markdown(
                              data: _text ?? '',
                              selectable: true,
                              padding: const EdgeInsets.all(14),
                            )
                          : (_webCtrl != null
                              ? WebViewWidget(controller: _webCtrl!)
                              : const SizedBox.shrink()))
                      : Padding(
                          padding: const EdgeInsets.all(8),
                          child: CodeViewer(code: _text ?? '', filename: widget.entry.name),
                        ),
    );
  }
}

/// Admin server-wide disk browser: returns `List<String>` (single folder if
/// `pickDirectory == true`, or 1+ selected files if `pickDirectory == false`).
class ServerFsPickerScreen extends StatefulWidget {
  final bool pickDirectory;
  final String? initialPath;

  const ServerFsPickerScreen({
    super.key,
    required this.pickDirectory,
    this.initialPath,
  });

  @override
  State<ServerFsPickerScreen> createState() => _ServerFsPickerScreenState();
}

class _ServerFsPickerScreenState extends State<ServerFsPickerScreen> {
  FsListing? _listing;
  String _currentPath = '';
  bool _loading = true;
  String? _error;
  String _filter = '';
  bool _tilesView = true;
  final Set<String> _selectedPaths = {};

  @override
  void initState() {
    super.initState();
    _currentPath = widget.initialPath ?? '';
    _load();
  }

  Future<void> _load([String? path]) async {
    final target = path ?? _currentPath;
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final j = await context.read<AppController>().api.browseServerFs(target);
      if (!mounted) return;
      final l = FsListing.fromJson(j);
      setState(() {
        _listing = l;
        _currentPath = l.path;
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e.toString();
        _loading = false;
      });
    }
  }

  Future<void> _mkdir() async {
    if (_currentPath.isEmpty) return;
    final ctrl = TextEditingController();
    final name = await showDialog<String>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('New server folder'),
        content: TextField(controller: ctrl, autofocus: true, decoration: const InputDecoration(hintText: 'Folder name')),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('Cancel')),
          FilledButton(onPressed: () => Navigator.pop(ctx, ctrl.text.trim()), child: const Text('Create')),
        ],
      ),
    );
    if (name == null || name.isEmpty || !mounted) return;
    try {
      final sep = _currentPath.contains('\\') ? '\\' : '/';
      final full = _currentPath.endsWith(sep) ? '$_currentPath$name' : '$_currentPath$sep$name';
      await context.read<AppController>().api.mkdirServerFs(full);
      await _load();
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
    }
  }

  Future<void> _renameCurrentFolder() async {
    if (_currentPath.isEmpty || _listing?.parent == null) return;
    final sep = _currentPath.contains('\\') ? '\\' : '/';
    final curName = _currentPath.split(RegExp(r'[/\\]')).where((s) => s.isNotEmpty).lastOrNull ?? '';
    final ctrl = TextEditingController(text: curName);
    final nextName = await showDialog<String>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('Rename folder'),
        content: TextField(controller: ctrl, autofocus: true),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('Cancel')),
          FilledButton(onPressed: () => Navigator.pop(ctx, ctrl.text.trim()), child: const Text('Rename')),
        ],
      ),
    );
    if (nextName == null || nextName.isEmpty || nextName == curName || !mounted) return;
    try {
      final parent = _listing!.parent!;
      final to = parent.endsWith(sep) ? '$parent$nextName' : '$parent$sep$nextName';
      await context.read<AppController>().api.renameServerFs(_currentPath, to);
      await _load(to);
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = context.rc;
    final api = context.read<AppController>().api;
    final listing = _listing;
    final q = _filter.trim().toLowerCase();
    final entries = (listing?.entries ?? const <FsEntry>[])
        .where((e) => !widget.pickDirectory || e.isDir)
        .where((e) => q.isEmpty || e.name.toLowerCase().contains(q))
        .toList();

    return Scaffold(
      appBar: AppBar(
        title: Text(widget.pickDirectory ? 'Pick Server Folder' : 'Attach from Server'),
        actions: [
          if (_currentPath.isNotEmpty)
            IconButton(tooltip: 'New folder', icon: const Icon(Icons.create_new_folder_outlined), onPressed: _mkdir),
          if (widget.pickDirectory && _currentPath.isNotEmpty && listing?.parent != null)
            IconButton(tooltip: 'Rename folder', icon: const Icon(Icons.drive_file_rename_outline), onPressed: _renameCurrentFolder),
          if (widget.pickDirectory && _currentPath.isNotEmpty)
            TextButton(
              onPressed: () => Navigator.pop(context, [_currentPath]),
              child: Text('Use Folder', style: TextStyle(color: c.accent, fontWeight: FontWeight.w700)),
            ),
          if (!widget.pickDirectory && _selectedPaths.isNotEmpty)
            TextButton(
              onPressed: () => Navigator.pop(context, _selectedPaths.toList()),
              child: Text('Attach (${_selectedPaths.length})', style: TextStyle(color: c.accent, fontWeight: FontWeight.w700)),
            ),
        ],
      ),
      body: Column(
        children: [
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 6),
            color: c.surfaceAlt,
            child: Row(
              children: [
                IconButton(
                  tooltip: 'Drives / Root',
                  icon: const Icon(Icons.computer, size: 18),
                  onPressed: () => _load(''),
                  visualDensity: VisualDensity.compact,
                ),
                if (listing?.home != null)
                  IconButton(
                    tooltip: 'Home folder',
                    icon: const Icon(Icons.home_outlined, size: 18),
                    onPressed: () => _load(listing!.home),
                    visualDensity: VisualDensity.compact,
                  ),
                if (listing?.parent != null)
                  IconButton(
                    tooltip: 'Up',
                    icon: const Icon(Icons.arrow_upward, size: 18),
                    onPressed: () => _load(listing!.parent),
                    visualDensity: VisualDensity.compact,
                  ),
                Expanded(
                  child: Text(
                    _currentPath.isEmpty ? 'This PC / Drives' : _currentPath,
                    style: TextStyle(fontFamily: 'monospace', fontSize: 11.5, color: c.muted),
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
              ],
            ),
          ),
          if ((listing?.drives ?? const []).isNotEmpty)
            SingleChildScrollView(
              scrollDirection: Axis.horizontal,
              padding: const EdgeInsets.fromLTRB(10, 6, 10, 0),
              child: Row(
                children: [
                  for (final d in listing!.drives)
                    Padding(
                      padding: const EdgeInsets.only(right: 6),
                      child: ActionChip(
                        label: Text(d.name, style: const TextStyle(fontSize: 11)),
                        onPressed: () => _load(d.path),
                        visualDensity: VisualDensity.compact,
                      ),
                    ),
                ],
              ),
            ),
          Padding(
            padding: const EdgeInsets.fromLTRB(10, 6, 10, 4),
            child: Row(
              children: [
                Expanded(
                  child: TextField(
                    decoration: const InputDecoration(
                      hintText: 'Filter…',
                      prefixIcon: Icon(Icons.search, size: 17),
                      isDense: true,
                      contentPadding: EdgeInsets.symmetric(horizontal: 10, vertical: 7),
                    ),
                    style: const TextStyle(fontSize: 13),
                    onChanged: (v) => setState(() => _filter = v),
                  ),
                ),
                if (!widget.pickDirectory)
                  IconButton(
                    tooltip: _tilesView ? 'List view' : 'Tiles view',
                    icon: Icon(_tilesView ? Icons.view_list : Icons.grid_view, size: 20),
                    onPressed: () => setState(() => _tilesView = !_tilesView),
                  ),
              ],
            ),
          ),
          Expanded(
            child: _loading
                ? const Center(child: CircularProgressIndicator())
                : _error != null
                    ? Center(child: Padding(padding: const EdgeInsets.all(20), child: Text(_error!, style: TextStyle(color: c.danger))))
                    : (!widget.pickDirectory && _tilesView)
                        ? GridView.builder(
                            padding: const EdgeInsets.all(10),
                            gridDelegate: const SliverGridDelegateWithFixedCrossAxisCount(
                              crossAxisCount: 3,
                              mainAxisSpacing: 8,
                              crossAxisSpacing: 8,
                              childAspectRatio: 0.85,
                            ),
                            itemCount: entries.length,
                            itemBuilder: (_, idx) {
                              final e = entries[idx];
                              final sel = _selectedPaths.contains(e.path);
                              return InkWell(
                                borderRadius: BorderRadius.circular(10),
                                onTap: () {
                                  if (e.isDir) {
                                    _load(e.path);
                                  } else {
                                    setState(() {
                                      if (sel) {
                                        _selectedPaths.remove(e.path);
                                      } else {
                                        _selectedPaths.add(e.path);
                                      }
                                    });
                                  }
                                },
                                onDoubleTap: e.isDir ? null : () => Navigator.pop(context, [e.path]),
                                child: Container(
                                  decoration: BoxDecoration(
                                    color: sel ? c.accent.withValues(alpha: 0.2) : c.surfaceAlt,
                                    borderRadius: BorderRadius.circular(10),
                                    border: Border.all(color: sel ? c.accent : c.border, width: sel ? 1.8 : 1),
                                  ),
                                  clipBehavior: Clip.antiAlias,
                                  child: Column(
                                    crossAxisAlignment: CrossAxisAlignment.stretch,
                                    children: [
                                      Expanded(
                                        child: e.isImage
                                            ? Image.network(
                                                api.serverThumbUrl(e.path),
                                                headers: api.authHeaders,
                                                fit: BoxFit.cover,
                                                errorBuilder: (_, _, _) => Icon(Icons.image_outlined, size: 30, color: c.accent),
                                              )
                                            : Center(
                                                child: Icon(
                                                  e.isDir ? Icons.folder : Icons.insert_drive_file_outlined,
                                                  size: 32,
                                                  color: e.isDir ? c.warning : c.accent,
                                                ),
                                              ),
                                      ),
                                      Padding(
                                        padding: const EdgeInsets.all(5),
                                        child: Text(e.name, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 11, color: c.text)),
                                      ),
                                    ],
                                  ),
                                ),
                              );
                            },
                          )
                        : ListView.separated(
                            itemCount: entries.length,
                            separatorBuilder: (_, _) => Divider(height: 1, color: c.border.withValues(alpha: 0.4)),
                            itemBuilder: (context, idx) {
                              final e = entries[idx];
                              final sel = _selectedPaths.contains(e.path);
                              return ListTile(
                                dense: true,
                                selected: sel,
                                selectedTileColor: c.accent.withValues(alpha: 0.14),
                                leading: Icon(
                                  e.isDir ? Icons.folder : (sel ? Icons.check_circle : Icons.insert_drive_file_outlined),
                                  color: e.isDir ? c.warning : c.accent,
                                ),
                                title: Text(e.name, style: TextStyle(fontSize: 13.5, color: c.text)),
                                subtitle: e.size != null ? Text(_fmtSize(e.size!), style: TextStyle(fontSize: 11, color: c.muted)) : null,
                                onTap: () {
                                  if (e.isDir) {
                                    _load(e.path);
                                  } else {
                                    setState(() {
                                      if (sel) {
                                        _selectedPaths.remove(e.path);
                                      } else {
                                        _selectedPaths.add(e.path);
                                      }
                                    });
                                  }
                                },
                              );
                            },
                          ),
          ),
        ],
      ),
    );
  }
}

String _fmtSize(int bytes) {
  if (bytes < 1024) return '$bytes B';
  if (bytes < 1024 * 1024) return '${(bytes / 1024).toStringAsFixed(1)} KB';
  if (bytes < 1024 * 1024 * 1024) return '${(bytes / (1024 * 1024)).toStringAsFixed(1)} MB';
  return '${(bytes / (1024 * 1024 * 1024)).toStringAsFixed(2)} GB';
}
