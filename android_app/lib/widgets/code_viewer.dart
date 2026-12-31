import 'dart:convert';
import 'package:material_ui/material_ui.dart';
import 'package:flutter/services.dart';
import '../core/theme.dart';

class CodeViewer extends StatefulWidget {
  final String code;
  final String? filename;
  final bool showHeader;
  final bool showLineNumbers;
  final double? maxHeight;

  const CodeViewer({
    super.key,
    required this.code,
    this.filename,
    this.showHeader = true,
    this.showLineNumbers = true,
    this.maxHeight,
  });

  @override
  State<CodeViewer> createState() => _CodeViewerState();
}

class _CodeViewerState extends State<CodeViewer> {
  bool _formattedJson = false;
  bool _copied = false;
  String? _prettyJson;

  @override
  void initState() {
    super.initState();
    _prepareJson();
  }

  @override
  void didUpdateWidget(covariant CodeViewer oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.code != widget.code || oldWidget.filename != widget.filename) {
      _prepareJson();
    }
  }

  void _prepareJson() {
    _prettyJson = null;
    _formattedJson = false;
    final fn = (widget.filename ?? '').toLowerCase();
    final trimmed = widget.code.trim();
    if (fn.endsWith('.json') || (trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        final decoded = jsonDecode(trimmed);
        final pretty = const JsonEncoder.withIndent('  ').convert(decoded);
        if (pretty != widget.code) {
          _prettyJson = pretty;
          // Auto-format minified single-line JSON
          if (!trimmed.contains('\n') && trimmed.length > 80) {
            _formattedJson = true;
          }
        }
      } catch (_) {}
    }
  }

  String get _displayCode => (_formattedJson && _prettyJson != null) ? _prettyJson! : widget.code;

  String get _langLabel {
    final fn = (widget.filename ?? '').toLowerCase();
    if (fn.endsWith('.dart')) return 'Dart';
    if (fn.endsWith('.js') || fn.endsWith('.mjs') || fn.endsWith('.cjs')) return 'JavaScript';
    if (fn.endsWith('.ts') || fn.endsWith('.tsx')) return 'TypeScript';
    if (fn.endsWith('.jsx')) return 'JSX';
    if (fn.endsWith('.py')) return 'Python';
    if (fn.endsWith('.json') || fn.endsWith('.jsonl')) return 'JSON';
    if (fn.endsWith('.html') || fn.endsWith('.htm')) return 'HTML';
    if (fn.endsWith('.css') || fn.endsWith('.scss')) return 'CSS';
    if (fn.endsWith('.md') || fn.endsWith('.markdown')) return 'Markdown';
    if (fn.endsWith('.sh') || fn.endsWith('.bash')) return 'Shell';
    if (fn.endsWith('.ps1')) return 'PowerShell';
    if (fn.endsWith('.sql')) return 'SQL';
    if (fn.endsWith('.yaml') || fn.endsWith('.yml')) return 'YAML';
    if (fn.endsWith('.xml') || fn.endsWith('.svg')) return 'XML';
    if (fn.endsWith('.kt') || fn.endsWith('.kts')) return 'Kotlin';
    if (fn.endsWith('.java')) return 'Java';
    if (fn.endsWith('.go')) return 'Go';
    if (fn.endsWith('.rs')) return 'Rust';
    if (fn.endsWith('.c') || fn.endsWith('.h') || fn.endsWith('.cpp')) return 'C/C++';
    if (fn.isNotEmpty) return fn.split('.').last.toUpperCase();
    return 'Code';
  }

  static final _tokenRe = RegExp(
    r'(//[^\n]*|#[^\n]*|/\*[\s\S]*?\*/|'
    r'"(?:\\.|[^"\\])*"|'
    r"'(?:\\.|[^'\\])*'|"
    r'`(?:\\.|[^`\\])*`|'
    r'\b(?:import|export|from|const|let|var|function|return|if|else|for|while|switch|case|break|continue|class|extends|implements|new|try|catch|finally|throw|async|await|def|elif|pass|with|as|lambda|yield|void|final|static|bool|int|double|String|true|false|null|None|True|False|SELECT|FROM|WHERE|INSERT|UPDATE|DELETE|CREATE|TABLE|JOIN|ORDER|BY|LIMIT)\b|'
    r'\b\d+(?:\.\d+)?\b)',
  );

  List<TextSpan> _highlightLine(String line, bool isDark, Color baseColor) {
    final commentColor = isDark ? const Color(0xFF6A9955) : const Color(0xFF008000);
    final stringColor = isDark ? const Color(0xFFCE9178) : const Color(0xFFA31515);
    final keywordColor = isDark ? const Color(0xFF569CD6) : const Color(0xFF0000FF);
    final numberColor = isDark ? const Color(0xFFB5CEA8) : const Color(0xFF098658);

    final spans = <TextSpan>[];
    var idx = 0;
    for (final m in _tokenRe.allMatches(line)) {
      if (m.start > idx) {
        spans.add(TextSpan(text: line.substring(idx, m.start), style: TextStyle(color: baseColor)));
      }
      final tok = m.group(0)!;
      Color color = baseColor;
      if (tok.startsWith('//') || tok.startsWith('#') || tok.startsWith('/*')) {
        color = commentColor;
      } else if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith('`')) {
        color = stringColor;
      } else if (RegExp(r'^\d').hasMatch(tok)) {
        color = numberColor;
      } else {
        color = keywordColor;
      }
      spans.add(TextSpan(text: tok, style: TextStyle(color: color)));
      idx = m.end;
    }
    if (idx < line.length) {
      spans.add(TextSpan(text: line.substring(idx), style: TextStyle(color: baseColor)));
    }
    return spans;
  }

  @override
  Widget build(BuildContext context) {
    final c = context.rc;
    final isDark = Theme.of(context).brightness == Brightness.dark;
    final lines = _displayCode.split('\n');
    final gutterWidth = (lines.length.toString().length * 9.0 + 18).clamp(32.0, 64.0);

    final listContent = SingleChildScrollView(
      scrollDirection: Axis.horizontal,
      child: SelectionArea(
        child: Padding(
          padding: const EdgeInsets.symmetric(vertical: 8, horizontal: 8),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              for (var i = 0; i < lines.length; i++)
                Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    if (widget.showLineNumbers)
                      SelectionContainer.disabled(
                        child: SizedBox(
                          width: gutterWidth,
                          child: Padding(
                            padding: const EdgeInsets.only(right: 10),
                            child: Text(
                              '${i + 1}',
                              textAlign: TextAlign.right,
                              style: TextStyle(
                                fontFamily: 'monospace',
                                fontSize: 12,
                                height: 1.45,
                                color: c.muted.withValues(alpha: 0.65),
                              ),
                            ),
                          ),
                        ),
                      ),
                    RichText(
                      text: TextSpan(
                        style: TextStyle(
                          fontFamily: 'monospace',
                          fontSize: 12.5,
                          height: 1.45,
                          color: c.text,
                        ),
                        children: _highlightLine(lines[i], isDark, c.text),
                      ),
                    ),
                  ],
                ),
            ],
          ),
        ),
      ),
    );

    return Container(
      decoration: BoxDecoration(
        color: c.codeBg,
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: c.border),
      ),
      clipBehavior: Clip.antiAlias,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        mainAxisSize: MainAxisSize.min,
        children: [
          if (widget.showHeader)
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
              decoration: BoxDecoration(
                color: c.surfaceAlt,
                border: Border(bottom: BorderSide(color: c.border)),
              ),
              child: Row(
                children: [
                  Container(
                    padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
                    decoration: BoxDecoration(
                      color: c.accent.withValues(alpha: 0.16),
                      borderRadius: BorderRadius.circular(6),
                    ),
                    child: Text(
                      _langLabel,
                      style: TextStyle(fontSize: 11, fontWeight: FontWeight.w600, color: c.accent),
                    ),
                  ),
                  const SizedBox(width: 8),
                  Text('${lines.length} lines', style: TextStyle(fontSize: 11, color: c.muted)),
                  const Spacer(),
                  if (_prettyJson != null)
                    TextButton(
                      style: TextButton.styleFrom(
                        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                        minimumSize: Size.zero,
                        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                      ),
                      onPressed: () => setState(() => _formattedJson = !_formattedJson),
                      child: Text(
                        _formattedJson ? 'Compact' : 'Format',
                        style: TextStyle(fontSize: 11.5, color: c.text),
                      ),
                    ),
                  TextButton.icon(
                    style: TextButton.styleFrom(
                      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                      minimumSize: Size.zero,
                      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                    ),
                    onPressed: () async {
                      await Clipboard.setData(ClipboardData(text: _displayCode));
                      if (!mounted) return;
                      setState(() => _copied = true);
                      Future.delayed(const Duration(seconds: 2), () {
                        if (mounted) setState(() => _copied = false);
                      });
                    },
                    icon: Icon(_copied ? Icons.check : Icons.copy, size: 14, color: _copied ? c.success : c.muted),
                    label: Text(
                      _copied ? 'Copied' : 'Copy',
                      style: TextStyle(fontSize: 11.5, color: _copied ? c.success : c.text),
                    ),
                  ),
                ],
              ),
            ),
          if (widget.maxHeight != null)
            ConstrainedBox(
              constraints: BoxConstraints(maxHeight: widget.maxHeight!),
              child: SingleChildScrollView(child: listContent),
            )
          else
            Expanded(child: SingleChildScrollView(child: listContent)),
        ],
      ),
    );
  }
}
