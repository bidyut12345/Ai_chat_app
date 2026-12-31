import 'dart:async';
import 'dart:io';
import 'dart:typed_data';
import 'package:material_ui/material_ui.dart';
import 'package:path_provider/path_provider.dart';
import 'package:provider/provider.dart';
import 'package:share_plus/share_plus.dart';
import '../core/api_client.dart';
import '../core/theme.dart';
import '../models/feature_models.dart';
import '../state/app_controller.dart';
import '../state/chat_controller.dart';

/// Admin-only Remote Desktop & Screenshots screen (`/api/remote/*`):
/// - Live MJPEG desktop view (with fallback single-frame mode)
/// - Lock-screen detection with 2s auto-poll + RDP file export
/// - Mouse & keyboard control (Direct tap & Touchpad modes, virtual cursor, zoom, quick keys, SAS, window switcher, text typing)
/// - Dedicated Screenshots tab (capture with delay/format/monitor, gallery preview, download, attach to chat, delete)
class RemoteDesktopScreen extends StatefulWidget {
  final int? activeConversationId;
  const RemoteDesktopScreen({super.key, this.activeConversationId});

  @override
  State<RemoteDesktopScreen> createState() => _RemoteDesktopScreenState();
}

class _RemoteDesktopScreenState extends State<RemoteDesktopScreen>
    with SingleTickerProviderStateMixin {
  late TabController _tabs;

  RemoteStatus _status = const RemoteStatus();
  bool _loadingStatus = true;
  String? _banner;

  // Live stream settings & state
  bool _streaming = false;
  bool _controlling = false;
  bool _touchpad = false;
  bool _fullscreen = false;
  String _monitor = 'primary';
  int _fps = 15;
  int _quality = 65;
  int _maxWidth = 1280;
  bool _cursor = true;
  double _zoom = 1.0;

  Uint8List? _frameBytes;
  int _frameWidth = 0;
  int _frameHeight = 0;
  double _measuredFps = 0;
  final List<int> _frameTimestamps = [];

  // Virtual cursor in normalized [0..1] coords for touchpad mode
  double _cursorNormX = 0.5;
  double _cursorNormY = 0.5;
  DateTime _lastMoveSent = DateTime.fromMillisecondsSinceEpoch(0);

  MjpegConnection? _mjpeg;
  Timer? _lockPoll;
  Timer? _windowPoll;

  List<RemoteWindow> _windows = [];
  int _activeHandle = 0;

  final _typeCtrl = TextEditingController();

  // Screenshots tab state
  List<RemoteScreenshot> _screenshots = [];
  RemoteScreenshot? _selectedShot;
  bool _loadingShots = false;
  bool _capturingShot = false;
  String _shotMonitor = 'primary';
  String _shotFormat = 'png';
  int _shotDelay = 0;
  bool _shotCursor = true;
  int _countdown = 0;

  @override
  void initState() {
    super.initState();
    _tabs = TabController(length: 2, vsync: this);
    _refreshStatus(fresh: true);
    _loadScreenshots();
    _lockPoll = Timer.periodic(const Duration(seconds: 2), (_) {
      if (mounted && !_status.canView) {
        _refreshStatus(fresh: true, silent: true);
      }
    });
    _windowPoll = Timer.periodic(const Duration(seconds: 2), (_) {
      if (mounted && _status.unlocked && _tabs.index == 0) {
        _refreshWindows();
      }
    });
  }

  @override
  void dispose() {
    _lockPoll?.cancel();
    _windowPoll?.cancel();
    _stopStream(releaseWorker: true);
    _tabs.dispose();
    _typeCtrl.dispose();
    super.dispose();
  }

  Future<void> _refreshStatus({bool fresh = false, bool silent = false}) async {
    if (!silent) setState(() => _loadingStatus = true);
    try {
      final api = context.read<AppController>().api;
      final res = await api.getRemoteStatus(fresh: fresh);
      final st = RemoteStatus.fromJson(res);
      if (!mounted) return;
      setState(() {
        _status = st;
        _loadingStatus = false;
        _banner = null;
      });
      if (st.unlocked) {
        _refreshWindows();
      }
    } catch (e) {
      if (mounted) {
        setState(() {
          _loadingStatus = false;
          if (!silent) _banner = e.toString();
        });
      }
    }
  }

  Future<void> _refreshWindows() async {
    try {
      final res = await context.read<AppController>().api.listRemoteWindows();
      final raw = res['windows'] as List? ?? const [];
      if (!mounted) return;
      setState(() {
        _windows = raw
            .whereType<Map>()
            .map((m) => RemoteWindow.fromJson(Map<String, dynamic>.from(m)))
            .toList();
        _activeHandle = (res['activeHandle'] as num?)?.toInt() ?? 0;
        final streamStats = res['stream'];
        if (streamStats is Map) {
          if (streamStats['width'] is num) _frameWidth = (streamStats['width'] as num).toInt();
          if (streamStats['height'] is num) _frameHeight = (streamStats['height'] as num).toInt();
        }
      });
    } catch (_) {}
  }

  Future<void> _startStream() async {
    final api = context.read<AppController>().api;
    await _stopStream();
    if (!mounted) return;
    setState(() {
      _streaming = true;
      _banner = null;
    });
    try {
      // Grab initial frame for exact dimensions
      try {
        final first = await api.getRemoteFrame(
          monitor: _monitor,
          quality: _quality,
          maxWidth: _maxWidth,
          cursor: _cursor,
        );
        if (mounted) {
          setState(() {
            _frameBytes = first.bytes;
            _frameWidth = first.width;
            _frameHeight = first.height;
          });
        }
      } catch (_) {}

      _mjpeg = await api.openRemoteMjpegStream(
        monitor: _monitor,
        fps: _fps,
        quality: _quality,
        maxWidth: _maxWidth,
        cursor: _cursor,
        onFrame: (bytes) {
          if (!mounted) return;
          final now = DateTime.now().millisecondsSinceEpoch;
          _frameTimestamps.add(now);
          _frameTimestamps.removeWhere((t) => now - t > 1500);
          final fps = _frameTimestamps.length > 1
              ? (_frameTimestamps.length - 1) * 1000.0 / (now - _frameTimestamps.first)
              : 0.0;
          setState(() {
            _frameBytes = bytes;
            _measuredFps = fps;
          });
        },
        onError: (err) {
          if (mounted) {
            setState(() {
              _streaming = false;
              _banner = 'Stream interrupted: $err';
            });
            _refreshStatus(fresh: true, silent: true);
          }
        },
        onDone: () {
          if (mounted && _streaming) {
            setState(() => _streaming = false);
          }
        },
      );
    } catch (e) {
      if (mounted) {
        setState(() {
          _streaming = false;
          _banner = e.toString();
        });
        _refreshStatus(fresh: true, silent: true);
      }
    }
  }

  Future<void> _stopStream({bool releaseWorker = false}) async {
    final api = context.read<AppController>().api;
    final was = _streaming || _mjpeg != null;
    await _mjpeg?.close();
    _mjpeg = null;
    if (mounted) {
      setState(() => _streaming = false);
    }
    if (was || releaseWorker) {
      if (was) unawaited(api.stopRemoteStream());
      if (releaseWorker) unawaited(api.stopRemoteWorker());
    }
  }

  Future<void> _sendInput(Map<String, dynamic> payload) async {
    if (!_controlling) return;
    try {
      await context.read<AppController>().api.sendRemoteInput(payload);
    } catch (e) {
      if (e is ApiException && e.statusCode == 423) {
        _stopStream();
        _refreshStatus(fresh: true);
      } else if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
      }
    }
  }

  (int, int) _normToPixel(double nx, double ny) {
    final w = _frameWidth > 0 ? _frameWidth : 1920;
    final h = _frameHeight > 0 ? _frameHeight : 1080;
    return (
      (nx.clamp(0.0, 1.0) * w).round(),
      (ny.clamp(0.0, 1.0) * h).round(),
    );
  }

  Future<void> _sendTypedText() async {
    final text = _typeCtrl.text;
    if (text.isEmpty) return;
    _typeCtrl.clear();
    await _sendInput({'action': 'type', 'text': text});
  }

  Future<void> _downloadRdp([String? host]) async {
    try {
      final bytes = await context.read<AppController>().api.downloadRdpFileBytes(host);
      final dir = await getTemporaryDirectory();
      final f = File('${dir.path}/risrigpt-pc.rdp');
      await f.writeAsBytes(bytes, flush: true);
      await SharePlus.instance.share(ShareParams(files: [XFile(f.path)], text: 'Windows RDP Connection'));
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
    }
  }

  Future<void> _loadScreenshots() async {
    setState(() => _loadingShots = true);
    try {
      final rows = await context.read<AppController>().api.listRemoteScreenshots();
      final list = rows.map(RemoteScreenshot.fromJson).toList();
      if (!mounted) return;
      setState(() {
        _screenshots = list;
        if (_selectedShot == null || !list.any((s) => s.name == _selectedShot!.name)) {
          _selectedShot = list.isNotEmpty ? list.first : null;
        }
        _loadingShots = false;
      });
    } catch (_) {
      if (mounted) setState(() => _loadingShots = false);
    }
  }

  Future<void> _captureScreenshot() async {
    if (_capturingShot) return;
    setState(() {
      _capturingShot = true;
      _countdown = _shotDelay;
    });
    try {
      while (_countdown > 0) {
        await Future.delayed(const Duration(seconds: 1));
        if (!mounted) return;
        setState(() => _countdown--);
      }
      final res = await context.read<AppController>().api.captureRemoteScreenshot(
            monitor: _shotMonitor,
            format: _shotFormat,
            cursor: _shotCursor,
          );
      final created = RemoteScreenshot.fromJson(res);
      await _loadScreenshots();
      if (mounted) {
        setState(() => _selectedShot = created);
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('Captured ${created.name}')));
      }
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
    } finally {
      if (mounted) setState(() => _capturingShot = false);
    }
  }

  Future<void> _attachScreenshotToChat(RemoteScreenshot shot) async {
    final convId = widget.activeConversationId ?? context.read<ChatController>().activeConversation?.id;
    if (convId == null) {
      ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('No active chat to attach to')));
      return;
    }
    try {
      final api = context.read<AppController>().api;
      final bytes = await api.downloadRemoteScreenshotBytes(shot.name);
      final uploaded = await api.uploadConvFile(convId, 'uploaded/${shot.name}', bytes);
      if (!mounted) return;
      context.read<ChatController>().addAttachment(
            PendingAttachment(
              name: shot.name,
              serverPath: uploaded['path']?.toString(),
              isImage: true,
              size: bytes.length,
            ),
          );
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('Attached ${shot.name} to composer')));
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
    }
  }

  Future<void> _downloadScreenshot(RemoteScreenshot shot) async {
    try {
      final bytes = await context.read<AppController>().api.downloadRemoteScreenshotBytes(shot.name);
      final dir = await getTemporaryDirectory();
      final f = File('${dir.path}/${shot.name}');
      await f.writeAsBytes(bytes, flush: true);
      await SharePlus.instance.share(ShareParams(files: [XFile(f.path)], text: shot.name));
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
    }
  }

  Future<void> _deleteScreenshot(RemoteScreenshot shot) async {
    try {
      await context.read<AppController>().api.deleteRemoteScreenshot(shot.name);
      await _loadScreenshots();
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = context.rc;
    return Scaffold(
      appBar: _fullscreen
          ? null
          : AppBar(
              title: Row(
                children: [
                  const Text('Remote Desktop'),
                  const SizedBox(width: 8),
                  Container(
                    padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
                    decoration: BoxDecoration(
                      color: (_status.unlocked ? c.success : c.warning).withValues(alpha: 0.18),
                      borderRadius: BorderRadius.circular(10),
                    ),
                    child: Text(
                      _loadingStatus
                          ? 'Checking…'
                          : (_status.unlocked
                              ? 'Unlocked'
                              : (_status.lockScreenAccess ? 'Lock Screen' : 'Locked')),
                      style: TextStyle(
                        fontSize: 10.5,
                        fontWeight: FontWeight.w600,
                        color: _status.unlocked ? c.success : c.warning,
                      ),
                    ),
                  ),
                ],
              ),
              actions: [
                if (_status.canView)
                  IconButton(
                    tooltip: 'Quick screenshot',
                    icon: const Icon(Icons.camera_alt_outlined, size: 20),
                    onPressed: _captureScreenshot,
                  ),
                IconButton(
                  tooltip: 'Refresh status',
                  icon: const Icon(Icons.refresh, size: 20),
                  onPressed: () {
                    _refreshStatus(fresh: true);
                    _loadScreenshots();
                  },
                ),
              ],
              bottom: TabBar(
                controller: _tabs,
                tabs: [
                  const Tab(text: 'Live Desktop'),
                  Tab(text: 'Screenshots (${_screenshots.length})'),
                ],
              ),
            ),
      body: SafeArea(
        top: _fullscreen,
        child: Column(
          children: [
            if (_banner != null)
              Container(
                width: double.infinity,
                padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
                color: c.danger.withValues(alpha: 0.16),
                child: Text(_banner!, style: TextStyle(fontSize: 12, color: c.danger)),
              ),
            Expanded(
              child: !_status.canView && !_loadingStatus
                  ? _buildLockedView(c)
                  : TabBarView(
                      controller: _tabs,
                      physics: const NeverScrollableScrollPhysics(),
                      children: [
                        _buildDesktopTab(c),
                        _buildScreenshotsTab(c),
                      ],
                    ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildLockedView(RiSriColors c) {
    return ListView(
      padding: const EdgeInsets.all(16),
      children: [
        Container(
          padding: const EdgeInsets.all(16),
          decoration: BoxDecoration(
            color: c.surfaceAlt,
            borderRadius: BorderRadius.circular(14),
            border: Border.all(color: c.border),
          ),
          child: Column(
            children: [
              Icon(Icons.lock_outline, size: 42, color: c.warning),
              const SizedBox(height: 10),
              Text(
                _status.supported ? 'PC is locked' : 'Remote Desktop unavailable',
                style: TextStyle(fontSize: 17, fontWeight: FontWeight.w700, color: c.text),
              ),
              const SizedBox(height: 6),
              Text(
                _status.reason.isNotEmpty
                    ? _status.reason
                    : 'Remote desktop and screenshots are available while Windows 11 is unlocked.',
                textAlign: TextAlign.center,
                style: TextStyle(fontSize: 13, color: c.muted),
              ),
              const SizedBox(height: 10),
              Text(
                'Auto-checking every 2s — unlocks automatically when you sign in.',
                textAlign: TextAlign.center,
                style: TextStyle(fontSize: 11.5, color: c.muted),
              ),
              const SizedBox(height: 12),
              FilledButton.icon(
                onPressed: () => _refreshStatus(fresh: true),
                style: FilledButton.styleFrom(backgroundColor: c.accent),
                icon: const Icon(Icons.refresh, size: 16),
                label: const Text('Check now'),
              ),
            ],
          ),
        ),
        const SizedBox(height: 14),
        Container(
          padding: const EdgeInsets.all(14),
          decoration: BoxDecoration(
            color: c.surfaceAlt,
            borderRadius: BorderRadius.circular(14),
            border: Border.all(color: c.border),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text('Remote unlock via RDP', style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: c.text)),
              const SizedBox(height: 6),
              Text(
                'Windows 11 isolates the lock screen on the Winlogon Secure Desktop. Use an RDP client to sign in if needed:',
                style: TextStyle(fontSize: 12, color: c.muted),
              ),
              if (_status.rdpAddresses.isNotEmpty) ...[
                const SizedBox(height: 8),
                Wrap(
                  spacing: 6,
                  runSpacing: 6,
                  children: [
                    for (final addr in _status.rdpAddresses)
                      ActionChip(
                        avatar: const Icon(Icons.download, size: 15),
                        label: Text('$addr (.rdp)', style: const TextStyle(fontSize: 11.5)),
                        onPressed: () => _downloadRdp(addr),
                      ),
                  ],
                ),
              ] else ...[
                const SizedBox(height: 8),
                OutlinedButton.icon(
                  onPressed: () => _downloadRdp(),
                  icon: const Icon(Icons.download, size: 16),
                  label: const Text('Download .rdp file'),
                ),
              ],
            ],
          ),
        ),
      ],
    );
  }

  Widget _buildDesktopTab(RiSriColors c) {
    final screenOptions = <DropdownMenuItem<String>>[
      const DropdownMenuItem(value: 'primary', child: Text('Primary')),
      const DropdownMenuItem(value: 'all', child: Text('All')),
      for (final s in _status.screens)
        if (s.id != 'primary' && s.id != 'all')
          DropdownMenuItem(value: s.id, child: Text(s.label, overflow: TextOverflow.ellipsis)),
    ];

    return Column(
      children: [
        // Top control toolbar
        Container(
          padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 6),
          color: c.surfaceAlt,
          child: SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            child: Row(
              children: [
                FilledButton.icon(
                  onPressed: _streaming ? () => _stopStream() : _startStream,
                  style: FilledButton.styleFrom(
                    backgroundColor: _streaming ? c.danger : c.accent,
                    visualDensity: VisualDensity.compact,
                    padding: const EdgeInsets.symmetric(horizontal: 10),
                  ),
                  icon: Icon(_streaming ? Icons.stop : Icons.play_arrow, size: 16),
                  label: Text(_streaming ? 'Stop' : 'Start live', style: const TextStyle(fontSize: 12)),
                ),
                const SizedBox(width: 6),
                FilterChip(
                  selected: _controlling,
                  label: Text(_controlling ? 'Control: On' : 'Control: Off', style: const TextStyle(fontSize: 11.5)),
                  avatar: const Icon(Icons.mouse_outlined, size: 15),
                  onSelected: (v) => setState(() => _controlling = v),
                  visualDensity: VisualDensity.compact,
                ),
                const SizedBox(width: 6),
                FilterChip(
                  selected: _touchpad,
                  label: Text(_touchpad ? 'Touchpad' : 'Direct tap', style: const TextStyle(fontSize: 11.5)),
                  onSelected: (v) => setState(() => _touchpad = v),
                  visualDensity: VisualDensity.compact,
                ),
                const SizedBox(width: 6),
                IconButton(
                  tooltip: _fullscreen ? 'Exit fullscreen' : 'Fullscreen',
                  icon: Icon(_fullscreen ? Icons.fullscreen_exit : Icons.fullscreen, size: 20),
                  onPressed: () => setState(() => _fullscreen = !_fullscreen),
                  visualDensity: VisualDensity.compact,
                ),
                if (!_fullscreen) ...[
                  const SizedBox(width: 6),
                  DropdownButton<String>(
                    value: screenOptions.any((o) => o.value == _monitor) ? _monitor : 'primary',
                    isDense: true,
                    underline: const SizedBox.shrink(),
                    style: TextStyle(fontSize: 11.5, color: c.text),
                    items: screenOptions,
                    onChanged: (v) {
                      setState(() => _monitor = v ?? 'primary');
                      if (_streaming) _startStream();
                    },
                  ),
                  const SizedBox(width: 8),
                  DropdownButton<int>(
                    value: _fps,
                    isDense: true,
                    underline: const SizedBox.shrink(),
                    style: TextStyle(fontSize: 11.5, color: c.text),
                    items: const [1, 2, 5, 10, 15, 20, 30]
                        .map((f) => DropdownMenuItem(value: f, child: Text('${f}fps')))
                        .toList(),
                    onChanged: (v) {
                      setState(() => _fps = v ?? 15);
                      if (_streaming) _startStream();
                    },
                  ),
                  const SizedBox(width: 8),
                  DropdownButton<int>(
                    value: _quality,
                    isDense: true,
                    underline: const SizedBox.shrink(),
                    style: TextStyle(fontSize: 11.5, color: c.text),
                    items: const [
                      DropdownMenuItem(value: 45, child: Text('Low')),
                      DropdownMenuItem(value: 65, child: Text('Balanced')),
                      DropdownMenuItem(value: 85, child: Text('Sharp')),
                    ],
                    onChanged: (v) {
                      setState(() => _quality = v ?? 65);
                      if (_streaming) _startStream();
                    },
                  ),
                  const SizedBox(width: 8),
                  DropdownButton<int>(
                    value: _maxWidth,
                    isDense: true,
                    underline: const SizedBox.shrink(),
                    style: TextStyle(fontSize: 11.5, color: c.text),
                    items: const [
                      DropdownMenuItem(value: 640, child: Text('640px')),
                      DropdownMenuItem(value: 960, child: Text('960px')),
                      DropdownMenuItem(value: 1280, child: Text('1280px')),
                      DropdownMenuItem(value: 1600, child: Text('1600px')),
                      DropdownMenuItem(value: 0, child: Text('Native')),
                    ],
                    onChanged: (v) {
                      setState(() => _maxWidth = v ?? 1280);
                      if (_streaming) _startStream();
                    },
                  ),
                  const SizedBox(width: 8),
                  FilterChip(
                    selected: _cursor,
                    label: const Text('Cursor', style: TextStyle(fontSize: 11)),
                    onSelected: (v) {
                      setState(() => _cursor = v);
                      if (_streaming) _startStream();
                    },
                    visualDensity: VisualDensity.compact,
                  ),
                ],
              ],
            ),
          ),
        ),

        // Quick keys, zoom, and open windows switcher bar
        Container(
          padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
          decoration: BoxDecoration(
            color: c.surface,
            border: Border(bottom: BorderSide(color: c.border)),
          ),
          child: SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            child: Row(
              children: [
                _keyChip('R-Click', () {
                  final (x, y) = _normToPixel(_cursorNormX, _cursorNormY);
                  _sendInput({'action': 'click', 'button': 'right', 'x': x, 'y': y});
                }),
                _keyChip('2×Click', () {
                  final (x, y) = _normToPixel(_cursorNormX, _cursorNormY);
                  _sendInput({'action': 'dblclick', 'button': 'left', 'x': x, 'y': y});
                }),
                for (final combo in const [
                  ('Esc', 'esc'),
                  ('Tab', 'tab'),
                  ('Enter', 'enter'),
                  ('⌫', 'backspace'),
                  ('Del', 'delete'),
                  ('Ctrl+C', 'ctrl+c'),
                  ('Ctrl+V', 'ctrl+v'),
                  ('Ctrl+A', 'ctrl+a'),
                  ('Ctrl+Z', 'ctrl+z'),
                  ('Alt+Tab', 'alt+tab'),
                  ('Win', 'win'),
                  ('Win+D', 'win+d'),
                  ('Task Mgr', 'ctrl+shift+esc'),
                ])
                  _keyChip(combo.$1, () => _sendInput({'action': 'combo', 'combo': combo.$2})),
                if (_status.sasAvailable)
                  _keyChip('Ctrl+Alt+Del', () => context.read<AppController>().api.sendRemoteSas()),
                for (final arrow in const [
                  ('←', 'ArrowLeft'),
                  ('↑', 'ArrowUp'),
                  ('↓', 'ArrowDown'),
                  ('→', 'ArrowRight'),
                ])
                  _keyChip(arrow.$1, () => _sendInput({'action': 'key', 'code': arrow.$2, 'key': arrow.$2})),
                const SizedBox(width: 6),
                for (final z in const [1.0, 1.25, 1.5, 2.0])
                  Padding(
                    padding: const EdgeInsets.only(right: 4),
                    child: ChoiceChip(
                      label: Text('${z}x', style: const TextStyle(fontSize: 10.5)),
                      selected: _zoom == z,
                      onSelected: (_) => setState(() => _zoom = z),
                      visualDensity: VisualDensity.compact,
                    ),
                  ),
                if (_windows.isNotEmpty) ...[
                  const SizedBox(width: 6),
                  DropdownButton<int>(
                    value: _windows.any((w) => w.handle == _activeHandle) ? _activeHandle : null,
                    hint: Text('Switch window…', style: TextStyle(fontSize: 11.5, color: c.muted)),
                    isDense: true,
                    underline: const SizedBox.shrink(),
                    style: TextStyle(fontSize: 11.5, color: c.text),
                    items: _windows
                        .map((w) => DropdownMenuItem(
                              value: w.handle,
                              child: ConstrainedBox(
                                constraints: const BoxConstraints(maxWidth: 180),
                                child: Text(
                                  w.process.isNotEmpty ? '${w.process} — ${w.title}' : w.title,
                                  overflow: TextOverflow.ellipsis,
                                ),
                              ),
                            ))
                        .toList(),
                    onChanged: (h) {
                      if (h != null) {
                        context.read<AppController>().api.focusRemoteWindow(h);
                        setState(() => _activeHandle = h);
                      }
                    },
                  ),
                ],
              ],
            ),
          ),
        ),

        // Live screen stage
        Expanded(
          child: Container(
            color: Colors.black,
            width: double.infinity,
            child: _frameBytes == null
                ? Center(
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        const Icon(Icons.desktop_windows_outlined, size: 52, color: Colors.white54),
                        const SizedBox(height: 10),
                        const Text('Live desktop is paused', style: TextStyle(color: Colors.white, fontSize: 15, fontWeight: FontWeight.w600)),
                        const SizedBox(height: 4),
                        const Text('Tap Start live to view your Windows desktop.', style: TextStyle(color: Colors.white60, fontSize: 12.5)),
                        const SizedBox(height: 14),
                        FilledButton.icon(
                          onPressed: _startStream,
                          style: FilledButton.styleFrom(backgroundColor: c.accent),
                          icon: const Icon(Icons.play_arrow),
                          label: const Text('Start live'),
                        ),
                      ],
                    ),
                  )
                : LayoutBuilder(
                    builder: (context, constraints) {
                      final stageW = constraints.maxWidth * _zoom;
                      final stageH = constraints.maxHeight * _zoom;
                      return SingleChildScrollView(
                        scrollDirection: Axis.horizontal,
                        physics: _controlling && _touchpad ? const NeverScrollableScrollPhysics() : null,
                        child: SingleChildScrollView(
                          physics: _controlling && _touchpad ? const NeverScrollableScrollPhysics() : null,
                          child: SizedBox(
                            width: stageW,
                            height: stageH,
                            child: GestureDetector(
                              onTapDown: (details) {
                                if (!_controlling) return;
                                if (_touchpad) {
                                  final (x, y) = _normToPixel(_cursorNormX, _cursorNormY);
                                  _sendInput({'action': 'click', 'button': 'left', 'x': x, 'y': y});
                                } else {
                                  final nx = (details.localPosition.dx / stageW).clamp(0.0, 1.0);
                                  final ny = (details.localPosition.dy / stageH).clamp(0.0, 1.0);
                                  setState(() {
                                    _cursorNormX = nx;
                                    _cursorNormY = ny;
                                  });
                                  final (x, y) = _normToPixel(nx, ny);
                                  _sendInput({'action': 'click', 'button': 'left', 'x': x, 'y': y});
                                }
                              },
                              onDoubleTap: () {
                                if (!_controlling) return;
                                final (x, y) = _normToPixel(_cursorNormX, _cursorNormY);
                                _sendInput({'action': 'dblclick', 'button': 'left', 'x': x, 'y': y});
                              },
                              onLongPress: () {
                                if (!_controlling) return;
                                final (x, y) = _normToPixel(_cursorNormX, _cursorNormY);
                                _sendInput({'action': 'click', 'button': 'right', 'x': x, 'y': y});
                              },
                              onPanUpdate: (details) {
                                if (!_controlling) return;
                                if (_touchpad) {
                                  setState(() {
                                    _cursorNormX = (_cursorNormX + details.delta.dx / stageW * 1.4).clamp(0.0, 1.0);
                                    _cursorNormY = (_cursorNormY + details.delta.dy / stageH * 1.4).clamp(0.0, 1.0);
                                  });
                                } else {
                                  setState(() {
                                    _cursorNormX = (details.localPosition.dx / stageW).clamp(0.0, 1.0);
                                    _cursorNormY = (details.localPosition.dy / stageH).clamp(0.0, 1.0);
                                  });
                                }
                                final now = DateTime.now();
                                if (now.difference(_lastMoveSent).inMilliseconds >= 45) {
                                  _lastMoveSent = now;
                                  final (x, y) = _normToPixel(_cursorNormX, _cursorNormY);
                                  _sendInput({'action': 'move', 'x': x, 'y': y});
                                }
                              },
                              child: Stack(
                                children: [
                                  Positioned.fill(
                                    child: Image.memory(
                                      _frameBytes!,
                                      gaplessPlayback: true,
                                      fit: BoxFit.contain,
                                    ),
                                  ),
                                  if (_controlling && _touchpad)
                                    Positioned(
                                      left: (_cursorNormX * stageW - 7).clamp(0, stageW - 14),
                                      top: (_cursorNormY * stageH - 7).clamp(0, stageH - 14),
                                      child: IgnorePointer(
                                        child: Container(
                                          width: 14,
                                          height: 14,
                                          decoration: BoxDecoration(
                                            shape: BoxShape.circle,
                                            color: c.accent.withValues(alpha: 0.7),
                                            border: Border.all(color: Colors.white, width: 2),
                                          ),
                                        ),
                                      ),
                                    ),
                                  Positioned(
                                    right: 8,
                                    bottom: 8,
                                    child: Container(
                                      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
                                      decoration: BoxDecoration(
                                        color: Colors.black.withValues(alpha: 0.65),
                                        borderRadius: BorderRadius.circular(6),
                                      ),
                                      child: Text(
                                        '${_frameWidth > 0 ? '${_frameWidth}x$_frameHeight · ' : ''}${_measuredFps.toStringAsFixed(1)} fps',
                                        style: const TextStyle(color: Colors.white70, fontSize: 10.5, fontFamily: 'monospace'),
                                      ),
                                    ),
                                  ),
                                ],
                              ),
                            ),
                          ),
                        ),
                      );
                    },
                  ),
          ),
        ),

        // Text typing bar
        Container(
          padding: const EdgeInsets.fromLTRB(8, 6, 8, 8),
          decoration: BoxDecoration(
            color: c.surface,
            border: Border(top: BorderSide(color: c.border)),
          ),
          child: Row(
            children: [
              Expanded(
                child: TextField(
                  controller: _typeCtrl,
                  enabled: _controlling,
                  decoration: InputDecoration(
                    hintText: _controlling ? 'Type text to send to PC…' : 'Enable Control to type…',
                    isDense: true,
                    contentPadding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
                  ),
                  style: const TextStyle(fontSize: 13),
                  onSubmitted: (_) => _sendTypedText(),
                ),
              ),
              const SizedBox(width: 6),
              FilledButton(
                onPressed: _controlling ? _sendTypedText : null,
                style: FilledButton.styleFrom(backgroundColor: c.accent, visualDensity: VisualDensity.compact),
                child: const Text('Type'),
              ),
            ],
          ),
        ),
      ],
    );
  }

  Widget _keyChip(String label, VoidCallback onTap) {
    return Padding(
      padding: const EdgeInsets.only(right: 4),
      child: OutlinedButton(
        onPressed: _controlling ? onTap : null,
        style: OutlinedButton.styleFrom(
          padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
          minimumSize: Size.zero,
          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
        ),
        child: Text(label, style: const TextStyle(fontSize: 11)),
      ),
    );
  }

  Widget _buildScreenshotsTab(RiSriColors c) {
    final api = context.read<AppController>().api;
    final sel = _selectedShot;

    return Column(
      children: [
        Container(
          padding: const EdgeInsets.all(10),
          color: c.surfaceAlt,
          child: Wrap(
            spacing: 8,
            runSpacing: 6,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              DropdownButton<String>(
                value: _shotMonitor,
                isDense: true,
                underline: const SizedBox.shrink(),
                items: const [
                  DropdownMenuItem(value: 'primary', child: Text('Primary')),
                  DropdownMenuItem(value: 'all', child: Text('All monitors')),
                ],
                onChanged: (v) => setState(() => _shotMonitor = v ?? 'primary'),
              ),
              DropdownButton<String>(
                value: _shotFormat,
                isDense: true,
                underline: const SizedBox.shrink(),
                items: const [
                  DropdownMenuItem(value: 'png', child: Text('PNG')),
                  DropdownMenuItem(value: 'jpeg', child: Text('JPEG')),
                ],
                onChanged: (v) => setState(() => _shotFormat = v ?? 'png'),
              ),
              DropdownButton<int>(
                value: _shotDelay,
                isDense: true,
                underline: const SizedBox.shrink(),
                items: const [
                  DropdownMenuItem(value: 0, child: Text('Instant')),
                  DropdownMenuItem(value: 3, child: Text('3s delay')),
                  DropdownMenuItem(value: 5, child: Text('5s delay')),
                ],
                onChanged: (v) => setState(() => _shotDelay = v ?? 0),
              ),
              FilterChip(
                selected: _shotCursor,
                label: const Text('Cursor', style: TextStyle(fontSize: 11.5)),
                onSelected: (v) => setState(() => _shotCursor = v),
                visualDensity: VisualDensity.compact,
              ),
              FilledButton.icon(
                onPressed: _capturingShot ? null : _captureScreenshot,
                style: FilledButton.styleFrom(backgroundColor: c.accent, visualDensity: VisualDensity.compact),
                icon: const Icon(Icons.camera_alt_outlined, size: 16),
                label: Text(_capturingShot
                    ? (_countdown > 0 ? 'In ${_countdown}s…' : 'Capturing…')
                    : 'Capture'),
              ),
            ],
          ),
        ),
        if (sel != null)
          Expanded(
            flex: 3,
            child: Column(
              children: [
                Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
                  child: Row(
                    children: [
                      Expanded(
                        child: Text(sel.name, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600, color: c.text)),
                      ),
                      IconButton(
                        tooltip: 'Attach to chat',
                        icon: const Icon(Icons.attach_file, size: 19),
                        onPressed: () => _attachScreenshotToChat(sel),
                        visualDensity: VisualDensity.compact,
                      ),
                      IconButton(
                        tooltip: 'Download / Share',
                        icon: const Icon(Icons.download_outlined, size: 19),
                        onPressed: () => _downloadScreenshot(sel),
                        visualDensity: VisualDensity.compact,
                      ),
                      IconButton(
                        tooltip: 'Delete',
                        icon: Icon(Icons.delete_outline, size: 19, color: c.danger),
                        onPressed: () => _deleteScreenshot(sel),
                        visualDensity: VisualDensity.compact,
                      ),
                    ],
                  ),
                ),
                Expanded(
                  child: Container(
                    color: Colors.black,
                    width: double.infinity,
                    child: InteractiveViewer(
                      child: Image.network(
                        api.remoteScreenshotUrl(sel.name),
                        headers: api.authHeaders,
                        fit: BoxFit.contain,
                      ),
                    ),
                  ),
                ),
              ],
            ),
          ),
        Expanded(
          flex: 2,
          child: _loadingShots
              ? const Center(child: CircularProgressIndicator())
              : _screenshots.isEmpty
                  ? Center(child: Text('No saved screenshots yet.', style: TextStyle(color: c.muted)))
                  : ListView.separated(
                      itemCount: _screenshots.length,
                      separatorBuilder: (_, _) => Divider(height: 1, color: c.border.withValues(alpha: 0.4)),
                      itemBuilder: (ctx, idx) {
                        final s = _screenshots[idx];
                        final active = _selectedShot?.name == s.name;
                        return ListTile(
                          dense: true,
                          selected: active,
                          selectedTileColor: c.surfaceAlt,
                          leading: ClipRRect(
                            borderRadius: BorderRadius.circular(4),
                            child: Image.network(
                              api.remoteScreenshotUrl(s.name),
                              headers: api.authHeaders,
                              width: 48,
                              height: 34,
                              fit: BoxFit.cover,
                              errorBuilder: (_, _, _) => const Icon(Icons.image_outlined),
                            ),
                          ),
                          title: Text(s.name, maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 12.5)),
                          subtitle: Text(
                            '${(s.size / 1024).toStringAsFixed(1)} KB${s.width != null ? ' · ${s.width}x${s.height}' : ''}',
                            style: TextStyle(fontSize: 11, color: c.muted),
                          ),
                          onTap: () => setState(() => _selectedShot = s),
                        );
                      },
                    ),
        ),
      ],
    );
  }
}
