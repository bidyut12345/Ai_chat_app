import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';
import '../core/api_client.dart';
import '../core/theme.dart';
import '../state/app_controller.dart';

class YoutubeUploadScreen extends StatefulWidget {
  final int conversationId;
  final String videoPath;
  final String videoName;

  const YoutubeUploadScreen({
    super.key,
    required this.conversationId,
    required this.videoPath,
    required this.videoName,
  });

  @override
  State<YoutubeUploadScreen> createState() => _YoutubeUploadScreenState();
}

class _YoutubeUploadScreenState extends State<YoutubeUploadScreen> {
  final _titleCtrl = TextEditingController();
  final _descCtrl = TextEditingController();
  final _tagsCtrl = TextEditingController();
  final _thumbCtrl = TextEditingController();

  String _visibility = 'private';
  bool _madeForKids = false;
  bool _saveAsDraft = false;

  Map<String, dynamic>? _status;
  bool _loadingStatus = true;
  bool _uploading = false;
  String _progressMsg = '';
  double? _progressPct;
  String? _resultMsg;
  String? _error;
  SseConnection? _uploadSse;

  @override
  void initState() {
    super.initState();
    _titleCtrl.text = widget.videoName.replaceAll(RegExp(r'\.[^.]+$'), '');
    _loadStatus();
  }

  @override
  void dispose() {
    _uploadSse?.close();
    _titleCtrl.dispose();
    _descCtrl.dispose();
    _tagsCtrl.dispose();
    _thumbCtrl.dispose();
    super.dispose();
  }

  Future<void> _loadStatus() async {
    setState(() => _loadingStatus = true);
    try {
      final st = await context.read<AppController>().api.getYoutubeStatus(widget.conversationId);
      if (mounted) {
        setState(() {
          _status = st;
          _loadingStatus = false;
        });
      }
    } catch (e) {
      if (mounted) {
        setState(() {
          _error = e.toString();
          _loadingStatus = false;
        });
      }
    }
  }

  Future<void> _openStudio() async {
    try {
      await context.read<AppController>().api.openYoutubeStudio(widget.conversationId);
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('Opened YouTube Studio on server Chrome')),
        );
      }
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
    }
  }

  Future<void> _startUpload() async {
    if (_titleCtrl.text.trim().isEmpty) {
      setState(() => _error = 'Title is required.');
      return;
    }
    setState(() {
      _uploading = true;
      _error = null;
      _resultMsg = null;
      _progressMsg = 'Starting YouTube upload…';
      _progressPct = null;
    });

    final api = context.read<AppController>().api;
    final tags = _tagsCtrl.text
        .split(',')
        .map((s) => s.trim())
        .where((s) => s.isNotEmpty)
        .toList();

    try {
      _uploadSse = await api.openSse(
        '/api/conversations/${widget.conversationId}/youtube/upload',
        method: 'POST',
        body: {
          'path': widget.videoPath,
          'title': _titleCtrl.text.trim(),
          'description': _descCtrl.text.trim(),
          'tags': tags,
          if (_thumbCtrl.text.trim().isNotEmpty) 'thumbnail_path': _thumbCtrl.text.trim(),
          'visibility': _visibility,
          'made_for_kids': _madeForKids,
          'save_as_draft': _saveAsDraft,
        },
        onEvent: (ev) {
          if (!mounted) return;
          final j = ev.json;
          if (ev.event == 'progress') {
            setState(() {
              _progressMsg = (j['message'] ?? j['stage'] ?? _progressMsg).toString();
              if (j['progress'] is num) _progressPct = (j['progress'] as num).toDouble();
            });
          } else if (ev.event == 'done') {
            setState(() {
              _uploading = false;
              _resultMsg = (j['url'] ?? j['message'] ?? 'Upload completed!').toString();
            });
          } else if (ev.event == 'cancelled') {
            setState(() {
              _uploading = false;
              _error = 'Upload cancelled.';
            });
          } else if (ev.event == 'error') {
            setState(() {
              _uploading = false;
              _error = (j['error'] ?? 'Upload failed').toString();
            });
          }
        },
        onError: (err) {
          if (mounted) {
            setState(() {
              _uploading = false;
              _error = err.toString();
            });
          }
        },
      );
    } catch (e) {
      if (mounted) {
        setState(() {
          _uploading = false;
          _error = e.toString();
        });
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = context.rc;
    return Scaffold(
      appBar: AppBar(
        title: const Text('Upload to YouTube'),
        actions: [
          TextButton.icon(
            onPressed: _openStudio,
            icon: const Icon(Icons.open_in_new, size: 16),
            label: const Text('Open Studio'),
          ),
        ],
      ),
      body: ListView(
        padding: const EdgeInsets.all(14),
        children: [
          if (_loadingStatus)
            const LinearProgressIndicator()
          else if (_status != null)
            Container(
              padding: const EdgeInsets.all(10),
              margin: const EdgeInsets.only(bottom: 12),
              decoration: BoxDecoration(
                color: c.surfaceAlt,
                borderRadius: BorderRadius.circular(10),
                border: Border.all(color: c.border),
              ),
              child: Text(
                'Video: ${widget.videoName}\nChrome automation: ${_status!['chromeEnabled'] == true ? "Enabled" : "Disabled for this chat"}',
                style: TextStyle(fontSize: 12, color: c.muted),
              ),
            ),
          TextField(
            controller: _titleCtrl,
            decoration: const InputDecoration(labelText: 'Video Title'),
          ),
          const SizedBox(height: 10),
          TextField(
            controller: _descCtrl,
            maxLines: 4,
            decoration: const InputDecoration(labelText: 'Description'),
          ),
          const SizedBox(height: 10),
          TextField(
            controller: _tagsCtrl,
            decoration: const InputDecoration(labelText: 'Tags (comma separated)'),
          ),
          const SizedBox(height: 10),
          TextField(
            controller: _thumbCtrl,
            decoration: const InputDecoration(labelText: 'Thumbnail path (optional workspace path)'),
          ),
          const SizedBox(height: 12),
          DropdownButtonFormField<String>(
            initialValue: _visibility,
            decoration: const InputDecoration(labelText: 'Visibility'),
            items: const [
              DropdownMenuItem(value: 'private', child: Text('Private')),
              DropdownMenuItem(value: 'unlisted', child: Text('Unlisted')),
              DropdownMenuItem(value: 'public', child: Text('Public')),
            ],
            onChanged: (v) => setState(() => _visibility = v ?? 'private'),
          ),
          SwitchListTile(
            title: const Text('Made for kids'),
            value: _madeForKids,
            onChanged: (v) => setState(() => _madeForKids = v),
            contentPadding: EdgeInsets.zero,
          ),
          SwitchListTile(
            title: const Text('Save as draft'),
            value: _saveAsDraft,
            onChanged: (v) => setState(() => _saveAsDraft = v),
            contentPadding: EdgeInsets.zero,
          ),
          const SizedBox(height: 10),
          if (_uploading) ...[
            Text(_progressMsg, style: TextStyle(fontSize: 12.5, color: c.accent)),
            const SizedBox(height: 6),
            LinearProgressIndicator(value: _progressPct != null ? (_progressPct! / 100).clamp(0.0, 1.0) : null),
            const SizedBox(height: 8),
            OutlinedButton(
              onPressed: () {
                _uploadSse?.close();
                setState(() => _uploading = false);
              },
              child: Text('Cancel upload', style: TextStyle(color: c.danger)),
            ),
          ] else
            FilledButton.icon(
              onPressed: _startUpload,
              style: FilledButton.styleFrom(backgroundColor: c.accent, padding: const EdgeInsets.symmetric(vertical: 12)),
              icon: const Icon(Icons.cloud_upload_outlined),
              label: const Text('Start YouTube Upload'),
            ),
          if (_resultMsg != null) ...[
            const SizedBox(height: 12),
            Container(
              padding: const EdgeInsets.all(10),
              decoration: BoxDecoration(
                color: c.success.withValues(alpha: 0.14),
                borderRadius: BorderRadius.circular(10),
              ),
              child: SelectableText(_resultMsg!, style: TextStyle(color: c.success, fontSize: 13)),
            ),
          ],
          if (_error != null) ...[
            const SizedBox(height: 12),
            Text(_error!, style: TextStyle(color: c.danger, fontSize: 13)),
          ],
        ],
      ),
    );
  }
}
