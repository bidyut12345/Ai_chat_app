import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';
import '../core/theme.dart';
import '../models/conversation_models.dart';
import '../state/app_controller.dart';
import '../state/chat_controller.dart';

class DiffViewerScreen extends StatefulWidget {
  final int conversationId;
  final int changeId;
  final String title;

  const DiffViewerScreen({
    super.key,
    required this.conversationId,
    required this.changeId,
    required this.title,
  });

  @override
  State<DiffViewerScreen> createState() => _DiffViewerScreenState();
}

class _DiffViewerScreenState extends State<DiffViewerScreen> {
  FileChangeDetail? _detail;
  bool _loading = true;
  String? _error;
  bool _reverting = false;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final api = context.read<AppController>().api;
      final j = await api.getFileChangeDetail(widget.conversationId, widget.changeId);
      if (!mounted) return;
      setState(() {
        _detail = FileChangeDetail.fromJson(j);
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

  Future<void> _confirmRevert() async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('Revert file?'),
        content: Text('Restore "${widget.title}" back to its state before this turn?'),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Cancel')),
          FilledButton(
            onPressed: () => Navigator.pop(ctx, true),
            style: FilledButton.styleFrom(backgroundColor: context.rc.danger),
            child: const Text('Revert'),
          ),
        ],
      ),
    );
    if (ok != true || !mounted) return;
    setState(() => _reverting = true);
    try {
      await context.read<ChatController>().revertFileChange(widget.changeId);
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('File reverted')));
      await _load();
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
      }
    } finally {
      if (mounted) setState(() => _reverting = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = context.rc;
    final detail = _detail;

    return Scaffold(
      appBar: AppBar(
        title: Text(widget.title, overflow: TextOverflow.ellipsis),
        actions: [
          if (detail != null && detail.revertedAt == null)
            TextButton.icon(
              onPressed: _reverting ? null : _confirmRevert,
              icon: Icon(Icons.undo, size: 18, color: c.warning),
              label: Text('Revert', style: TextStyle(color: c.warning)),
            ),
        ],
      ),
      body: _loading
          ? const Center(child: CircularProgressIndicator())
          : _error != null
              ? Center(child: Padding(padding: const EdgeInsets.all(20), child: Text(_error!, style: TextStyle(color: c.danger))))
              : detail == null
                  ? const SizedBox.shrink()
                  : Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        Container(
                          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
                          color: c.surfaceAlt,
                          child: Row(
                            children: [
                              Expanded(
                                child: Text(
                                  detail.relPath,
                                  style: TextStyle(fontSize: 12, fontFamily: 'monospace', color: c.muted),
                                  overflow: TextOverflow.ellipsis,
                                ),
                              ),
                              if (detail.revertedAt != null)
                                Container(
                                  padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                                  decoration: BoxDecoration(
                                    color: c.warning.withValues(alpha: 0.16),
                                    borderRadius: BorderRadius.circular(6),
                                  ),
                                  child: Text('Reverted', style: TextStyle(fontSize: 11, color: c.warning)),
                                ),
                            ],
                          ),
                        ),
                        Expanded(
                          child: SingleChildScrollView(
                            child: SingleChildScrollView(
                              scrollDirection: Axis.horizontal,
                              child: Padding(
                                padding: const EdgeInsets.symmetric(vertical: 8),
                                child: Column(
                                  crossAxisAlignment: CrossAxisAlignment.start,
                                  children: [
                                    for (final line in detail.diff)
                                      _DiffLineRow(line: line),
                                  ],
                                ),
                              ),
                            ),
                          ),
                        ),
                      ],
                    ),
    );
  }
}

class _DiffLineRow extends StatelessWidget {
  final DiffLine line;
  const _DiffLineRow({required this.line});

  @override
  Widget build(BuildContext context) {
    final c = context.rc;
    final isAdd = line.type == 'add' || line.type == '+';
    final isDel = line.type == 'del' || line.type == 'remove' || line.type == '-';
    final bg = isAdd ? c.diffAddBg : (isDel ? c.diffRemBg : Colors.transparent);
    final fg = isAdd ? c.diffAddText : (isDel ? c.diffRemText : c.text);
    final prefix = isAdd ? '+' : (isDel ? '-' : ' ');

    return Container(
      color: bg,
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 1),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SizedBox(
            width: 34,
            child: Text(
              line.oldLine?.toString() ?? '',
              textAlign: TextAlign.right,
              style: TextStyle(fontFamily: 'monospace', fontSize: 11.5, color: c.muted),
            ),
          ),
          const SizedBox(width: 6),
          SizedBox(
            width: 34,
            child: Text(
              line.newLine?.toString() ?? '',
              textAlign: TextAlign.right,
              style: TextStyle(fontFamily: 'monospace', fontSize: 11.5, color: c.muted),
            ),
          ),
          const SizedBox(width: 8),
          Text(
            '$prefix ${line.text}',
            style: TextStyle(fontFamily: 'monospace', fontSize: 12, color: fg, height: 1.4),
          ),
        ],
      ),
    );
  }
}
