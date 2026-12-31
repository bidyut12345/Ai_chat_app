import 'dart:convert';
import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';
import '../core/theme.dart';
import '../models/tool_models.dart';
import '../state/app_controller.dart';

class ApprovalQuestionDock extends StatelessWidget {
  const ApprovalQuestionDock({super.key});

  @override
  Widget build(BuildContext context) {
    final app = context.watch<AppController>();
    if (app.pendingApprovals.isEmpty && app.pendingQuestions.isEmpty) {
      return const SizedBox.shrink();
    }

    return ConstrainedBox(
      constraints: const BoxConstraints(maxHeight: 340),
      child: SingleChildScrollView(
        padding: const EdgeInsets.fromLTRB(10, 4, 10, 4),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            for (final req in app.pendingApprovals)
              Padding(
                padding: const EdgeInsets.only(bottom: 6),
                child: _ApprovalCard(req: req),
              ),
            for (final q in app.pendingQuestions)
              Padding(
                padding: const EdgeInsets.only(bottom: 6),
                child: _QuestionCard(pending: q),
              ),
          ],
        ),
      ),
    );
  }
}

class _ApprovalCard extends StatefulWidget {
  final ApprovalRequest req;
  const _ApprovalCard({required this.req});

  @override
  State<_ApprovalCard> createState() => _ApprovalCardState();
}

class _ApprovalCardState extends State<_ApprovalCard> {
  bool _busy = false;
  bool _showArgs = false;

  Future<void> _decide(bool allowed, {String scope = 'once', String? reason}) async {
    setState(() => _busy = true);
    try {
      await context.read<AppController>().resolveApproval(
            widget.req.id,
            allowed: allowed,
            scope: scope,
            reason: reason,
          );
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = context.rc;
    return Container(
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: c.surfaceAlt,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: c.warning.withValues(alpha: 0.7), width: 1.2),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(Icons.shield_outlined, size: 18, color: c.warning),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  widget.req.title,
                  style: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600, color: c.text),
                ),
              ),
              TextButton(
                onPressed: () => setState(() => _showArgs = !_showArgs),
                style: TextButton.styleFrom(visualDensity: VisualDensity.compact),
                child: Text(_showArgs ? 'Hide args' : 'Args', style: const TextStyle(fontSize: 11.5)),
              ),
            ],
          ),
          if (widget.req.summary.isNotEmpty)
            Padding(
              padding: const EdgeInsets.only(top: 4),
              child: Text(widget.req.summary, style: TextStyle(fontSize: 12.5, color: c.text)),
            ),
          if (widget.req.detail != null && widget.req.detail!.isNotEmpty)
            Padding(
              padding: const EdgeInsets.only(top: 4),
              child: Text(
                widget.req.detail!,
                style: TextStyle(fontSize: 11.5, fontFamily: 'monospace', color: c.muted),
              ),
            ),
          if (_showArgs)
            Container(
              width: double.infinity,
              margin: const EdgeInsets.only(top: 6),
              padding: const EdgeInsets.all(8),
              decoration: BoxDecoration(
                color: c.codeBg,
                borderRadius: BorderRadius.circular(8),
              ),
              child: Text(
                const JsonEncoder.withIndent('  ').convert(widget.req.arguments),
                style: TextStyle(fontSize: 11, fontFamily: 'monospace', color: c.text),
              ),
            ),
          const SizedBox(height: 10),
          Wrap(
            spacing: 6,
            runSpacing: 6,
            children: [
              FilledButton(
                onPressed: _busy ? null : () => _decide(true, scope: 'once'),
                style: FilledButton.styleFrom(
                  backgroundColor: c.accent,
                  visualDensity: VisualDensity.compact,
                ),
                child: const Text('Allow once'),
              ),
              OutlinedButton(
                onPressed: _busy ? null : () => _decide(true, scope: 'conversation'),
                style: OutlinedButton.styleFrom(visualDensity: VisualDensity.compact),
                child: const Text('This chat'),
              ),
              OutlinedButton(
                onPressed: _busy ? null : () => _decide(true, scope: 'always'),
                style: OutlinedButton.styleFrom(visualDensity: VisualDensity.compact),
                child: const Text('Always'),
              ),
              TextButton(
                onPressed: _busy ? null : () => _decide(false),
                style: TextButton.styleFrom(
                  foregroundColor: c.danger,
                  visualDensity: VisualDensity.compact,
                ),
                child: const Text('Deny'),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

class _QuestionCard extends StatefulWidget {
  final PendingQuestion pending;
  const _QuestionCard({required this.pending});

  @override
  State<_QuestionCard> createState() => _QuestionCardState();
}

class _QuestionCardState extends State<_QuestionCard> {
  final Map<String, Set<String>> _selected = {};
  final Map<String, TextEditingController> _customCtrls = {};
  bool _busy = false;

  @override
  void initState() {
    super.initState();
    for (final q in widget.pending.questions) {
      _selected[q.id] = {};
      _customCtrls[q.id] = TextEditingController();
    }
  }

  @override
  void dispose() {
    for (final c in _customCtrls.values) {
      c.dispose();
    }
    super.dispose();
  }

  Future<void> _submit() async {
    setState(() => _busy = true);
    try {
      final answers = <String, dynamic>{};
      for (final q in widget.pending.questions) {
        final chosen = _selected[q.id]?.toList() ?? [];
        final custom = _customCtrls[q.id]?.text.trim() ?? '';
        if (custom.isNotEmpty) chosen.add(custom);
        answers[q.id] = q.multiSelect ? chosen : (chosen.isNotEmpty ? chosen.first : '');
      }
      await context.read<AppController>().answerQuestion(widget.pending.id, answers);
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _cancel() async {
    setState(() => _busy = true);
    try {
      await context.read<AppController>().cancelQuestion(widget.pending.id);
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = context.rc;
    return Container(
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: c.surfaceAlt,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: c.info.withValues(alpha: 0.7), width: 1.2),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(Icons.help_outline, size: 18, color: c.info),
              const SizedBox(width: 8),
              Text('Assistant Question', style: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600, color: c.text)),
            ],
          ),
          const SizedBox(height: 8),
          for (final q in widget.pending.questions) ...[
            if (q.header != null && q.header!.isNotEmpty)
              Padding(
                padding: const EdgeInsets.only(bottom: 2),
                child: Text(
                  q.header!.toUpperCase(),
                  style: TextStyle(fontSize: 10.5, fontWeight: FontWeight.w700, color: c.info),
                ),
              ),
            Text(q.question, style: TextStyle(fontSize: 13, color: c.text, fontWeight: FontWeight.w500)),
            const SizedBox(height: 6),
            if (q.options.isNotEmpty)
              Wrap(
                spacing: 6,
                runSpacing: 6,
                children: [
                  for (final opt in q.options)
                    FilterChip(
                      label: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Text(opt.label, style: const TextStyle(fontSize: 12)),
                          if (opt.description.isNotEmpty)
                            Text(opt.description, style: TextStyle(fontSize: 10.5, color: c.muted)),
                        ],
                      ),
                      selected: _selected[q.id]?.contains(opt.label) ?? false,
                      onSelected: (sel) {
                        setState(() {
                          final set = _selected[q.id]!;
                          if (!q.multiSelect) set.clear();
                          if (sel) {
                            set.add(opt.label);
                          } else {
                            set.remove(opt.label);
                          }
                        });
                      },
                    ),
                ],
              ),
            const SizedBox(height: 6),
            TextField(
              controller: _customCtrls[q.id],
              decoration: InputDecoration(
                hintText: q.options.isEmpty ? 'Type your answer…' : 'Or type a custom answer…',
                isDense: true,
              ),
              style: const TextStyle(fontSize: 13),
            ),
            const SizedBox(height: 10),
          ],
          Row(
            children: [
              FilledButton(
                onPressed: _busy ? null : _submit,
                style: FilledButton.styleFrom(backgroundColor: c.accent, visualDensity: VisualDensity.compact),
                child: const Text('Submit answer'),
              ),
              const SizedBox(width: 8),
              TextButton(
                onPressed: _busy ? null : _cancel,
                style: TextButton.styleFrom(visualDensity: VisualDensity.compact),
                child: const Text('Skip'),
              ),
            ],
          ),
        ],
      ),
    );
  }
}
