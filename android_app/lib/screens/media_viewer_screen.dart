import 'dart:io';
import 'package:audioplayers/audioplayers.dart';
import 'package:material_ui/material_ui.dart';
import 'package:path_provider/path_provider.dart';
import 'package:provider/provider.dart';
import 'package:share_plus/share_plus.dart';
import 'package:video_player/video_player.dart';
import '../core/api_client.dart';
import '../core/theme.dart';
import '../models/conversation_models.dart';
import '../state/app_controller.dart';
import 'youtube_upload_screen.dart';

/// Fullscreen viewer for workspace Images, Videos, and Audio files with
/// authenticated streaming, prev/next gallery navigation, SeedVR2 Upscale
/// (SSE progress), Download/Share, and Admin YouTube Upload for videos.
class MediaViewerScreen extends StatefulWidget {
  final int conversationId;
  final String filePath;
  final String fileName;
  final String kind; // 'image' | 'video' | 'audio'
  final List<MessageFile>? gallery;
  final int initialIndex;

  const MediaViewerScreen({
    super.key,
    required this.conversationId,
    required this.filePath,
    required this.fileName,
    required this.kind,
    this.gallery,
    this.initialIndex = 0,
  });

  @override
  State<MediaViewerScreen> createState() => _MediaViewerScreenState();
}

class _MediaViewerScreenState extends State<MediaViewerScreen> {
  VideoPlayerController? _videoCtrl;
  AudioPlayer? _audioPlayer;
  PlayerState _audioState = PlayerState.stopped;
  Duration _audioPos = Duration.zero;
  Duration _audioDur = Duration.zero;

  bool _loading = true;
  String? _error;
  bool _downloading = false;

  // Upscale state
  SseConnection? _upscaleSse;
  bool _upscaling = false;
  double? _upscaleProgress;
  String _upscaleStatus = '';
  String? _upscaleJobId;

  late List<MessageFile> _items;
  late int _index;
  String _currentPath = '';
  String _currentName = '';

  @override
  void initState() {
    super.initState();
    if (widget.gallery != null && widget.gallery!.isNotEmpty) {
      _items = List<MessageFile>.from(widget.gallery!);
      _index = widget.initialIndex.clamp(0, _items.length - 1);
      _currentPath = _items[_index].path;
      _currentName = _items[_index].name;
    } else {
      _items = [MessageFile(path: widget.filePath, name: widget.fileName)];
      _index = 0;
      _currentPath = widget.filePath;
      _currentName = widget.fileName;
    }
    _initMedia();
  }

  @override
  void dispose() {
    _upscaleSse?.close();
    _videoCtrl?.dispose();
    _audioPlayer?.dispose();
    super.dispose();
  }

  void _stepGallery(int delta) {
    if (_items.length < 2) return;
    final next = (_index + delta) % _items.length;
    setState(() {
      _index = next < 0 ? _items.length - 1 : next;
      _currentPath = _items[_index].path;
      _currentName = _items[_index].name;
    });
    _initMedia();
  }

  Future<void> _initMedia() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    final api = context.read<AppController>().api;
    final url = api.convFileRawUrl(widget.conversationId, _currentPath);

    try {
      if (widget.kind == 'image') {
        setState(() => _loading = false);
      } else if (widget.kind == 'video') {
        await _videoCtrl?.dispose();
        _videoCtrl = null;
        final ctrl = VideoPlayerController.networkUrl(
          Uri.parse(url),
          httpHeaders: api.authHeaders,
        );
        await ctrl.initialize();
        if (!mounted) {
          await ctrl.dispose();
          return;
        }
        ctrl.addListener(() {
          if (mounted) setState(() {});
        });
        setState(() {
          _videoCtrl = ctrl;
          _loading = false;
        });
        await ctrl.play();
      } else if (widget.kind == 'audio') {
        await _audioPlayer?.dispose();
        _audioPlayer = null;
        final bytes = await api.downloadConvFileBytes(widget.conversationId, _currentPath);
        final dir = await getTemporaryDirectory();
        final safeName = _currentName.replaceAll(RegExp(r'[^a-zA-Z0-9._-]'), '_');
        final file = File('${dir.path}/$safeName');
        await file.writeAsBytes(bytes, flush: true);

        final player = AudioPlayer();
        player.onPlayerStateChanged.listen((st) {
          if (mounted) setState(() => _audioState = st);
        });
        player.onPositionChanged.listen((pos) {
          if (mounted) setState(() => _audioPos = pos);
        });
        player.onDurationChanged.listen((dur) {
          if (mounted) setState(() => _audioDur = dur);
        });
        await player.setSourceDeviceFile(file.path);
        if (!mounted) {
          await player.dispose();
          return;
        }
        setState(() {
          _audioPlayer = player;
          _loading = false;
        });
        await player.resume();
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

  Future<void> _downloadAndShare() async {
    setState(() => _downloading = true);
    try {
      final api = context.read<AppController>().api;
      final bytes = await api.downloadConvFileBytes(widget.conversationId, _currentPath);
      final dir = await getTemporaryDirectory();
      final safeName = _currentName.replaceAll(RegExp(r'[^a-zA-Z0-9._-]'), '_');
      final file = File('${dir.path}/$safeName');
      await file.writeAsBytes(bytes, flush: true);
      await SharePlus.instance.share(ShareParams(files: [XFile(file.path)], text: _currentName));
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('Download failed: $e')));
      }
    } finally {
      if (mounted) setState(() => _downloading = false);
    }
  }

  Future<void> _startUpscale() async {
    final api = context.read<AppController>().api;
    final jobId = 'android_upscale_${DateTime.now().millisecondsSinceEpoch}';
    setState(() {
      _upscaling = true;
      _upscaleJobId = jobId;
      _upscaleProgress = null;
      _upscaleStatus = 'Starting SeedVR2 upscale…';
    });

    try {
      _upscaleSse = await api.openSse(
        '/api/conversations/${widget.conversationId}/fs/upscale',
        method: 'POST',
        body: {
          'path': _currentPath,
          'stream': true,
          'job_id': jobId,
        },
        onEvent: (ev) {
          if (!mounted) return;
          final j = ev.json;
          if (ev.event == 'tool_progress' || ev.event == 'progress') {
            setState(() {
              if (j['progress'] is num) _upscaleProgress = (j['progress'] as num).toDouble();
              _upscaleStatus = (j['status'] ?? j['stage'] ?? j['message'] ?? _upscaleStatus).toString();
            });
          } else if (ev.event == 'done') {
            final newPath = (j['path'] ?? '').toString();
            final newName = (j['name'] ?? _currentName).toString();
            setState(() {
              _upscaling = false;
              _upscaleJobId = null;
              if (newPath.isNotEmpty) {
                _currentPath = newPath;
                _currentName = newName;
              }
            });
            ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('Upscaled: $newName')));
            if (newPath.isNotEmpty) _initMedia();
          } else if (ev.event == 'cancelled') {
            setState(() {
              _upscaling = false;
              _upscaleJobId = null;
            });
            ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('Upscale cancelled')));
          } else if (ev.event == 'error') {
            setState(() {
              _upscaling = false;
              _upscaleJobId = null;
            });
            ScaffoldMessenger.of(context).showSnackBar(
              SnackBar(content: Text('Upscale error: ${j['error'] ?? 'failed'}')),
            );
          }
        },
        onError: (err) {
          if (mounted) {
            setState(() => _upscaling = false);
            ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('Upscale failed: $err')));
          }
        },
      );
    } catch (e) {
      if (mounted) {
        setState(() => _upscaling = false);
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
      }
    }
  }

  Future<void> _cancelUpscale() async {
    final jobId = _upscaleJobId;
    if (jobId == null) return;
    try {
      await context.read<AppController>().api.cancelUpscale(widget.conversationId, jobId);
    } catch (_) {}
    await _upscaleSse?.close();
    if (mounted) setState(() => _upscaling = false);
  }

  @override
  Widget build(BuildContext context) {
    final c = context.rc;
    final app = context.watch<AppController>();
    final hasGallery = _items.length > 1;

    return Scaffold(
      backgroundColor: Colors.black,
      appBar: AppBar(
        backgroundColor: Colors.black87,
        foregroundColor: Colors.white,
        title: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(_currentName, overflow: TextOverflow.ellipsis, style: const TextStyle(color: Colors.white, fontSize: 14.5)),
            if (hasGallery)
              Text('${_index + 1} / ${_items.length}', style: const TextStyle(color: Colors.white60, fontSize: 11)),
          ],
        ),
        actions: [
          if ((widget.kind == 'image' || widget.kind == 'video') && !_upscaling)
            IconButton(
              tooltip: 'Upscale with SeedVR2',
              icon: const Icon(Icons.auto_fix_high, color: Colors.white),
              onPressed: _startUpscale,
            ),
          if (widget.kind == 'video' && app.isAdmin)
            IconButton(
              tooltip: 'Upload to YouTube',
              icon: const Icon(Icons.upload_outlined, color: Colors.white),
              onPressed: () {
                Navigator.push(
                  context,
                  MaterialPageRoute(
                    builder: (_) => YoutubeUploadScreen(
                      conversationId: widget.conversationId,
                      videoPath: _currentPath,
                      videoName: _currentName,
                    ),
                  ),
                );
              },
            ),
          IconButton(
            tooltip: 'Download / Share',
            icon: _downloading
                ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white))
                : const Icon(Icons.download_outlined, color: Colors.white),
            onPressed: _downloading ? null : _downloadAndShare,
          ),
        ],
      ),
      body: Column(
        children: [
          if (_upscaling)
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
              color: c.surfaceAlt,
              child: Row(
                children: [
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(_upscaleStatus, style: TextStyle(color: c.text, fontSize: 12.5)),
                        const SizedBox(height: 4),
                        LinearProgressIndicator(
                          value: _upscaleProgress != null ? (_upscaleProgress! / 100).clamp(0.0, 1.0) : null,
                          color: c.accent,
                        ),
                      ],
                    ),
                  ),
                  const SizedBox(width: 8),
                  TextButton(onPressed: _cancelUpscale, child: Text('Cancel', style: TextStyle(color: c.danger))),
                ],
              ),
            ),
          Expanded(
            child: Stack(
              children: [
                Positioned.fill(
                  child: _loading
                      ? const Center(child: CircularProgressIndicator(color: Colors.white))
                      : _error != null
                          ? Center(child: Padding(padding: const EdgeInsets.all(20), child: Text(_error!, style: const TextStyle(color: Colors.redAccent))))
                          : _buildBody(app.api),
                ),
                if (hasGallery) ...[
                  Positioned(
                    left: 8,
                    top: 0,
                    bottom: 0,
                    child: Center(
                      child: IconButton.filledTonal(
                        style: IconButton.styleFrom(backgroundColor: Colors.black54, foregroundColor: Colors.white),
                        icon: const Icon(Icons.chevron_left, size: 28),
                        onPressed: () => _stepGallery(-1),
                      ),
                    ),
                  ),
                  Positioned(
                    right: 8,
                    top: 0,
                    bottom: 0,
                    child: Center(
                      child: IconButton.filledTonal(
                        style: IconButton.styleFrom(backgroundColor: Colors.black54, foregroundColor: Colors.white),
                        icon: const Icon(Icons.chevron_right, size: 28),
                        onPressed: () => _stepGallery(1),
                      ),
                    ),
                  ),
                ],
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildBody(RiSriApiClient api) {
    if (widget.kind == 'image') {
      final url = api.convFileRawUrl(widget.conversationId, _currentPath);
      return InteractiveViewer(
        minScale: 0.5,
        maxScale: 5.0,
        child: Center(
          child: Image.network(
            url,
            headers: api.authHeaders,
            fit: BoxFit.contain,
            errorBuilder: (_, e, _) => Text('Failed to load image: $e', style: const TextStyle(color: Colors.redAccent)),
          ),
        ),
      );
    }

    if (widget.kind == 'video' && _videoCtrl != null) {
      final ctrl = _videoCtrl!;
      final pos = ctrl.value.position;
      final dur = ctrl.value.duration;
      return Column(
        mainAxisAlignment: MainAxisAlignment.center,
        children: [
          Expanded(
            child: Center(
              child: AspectRatio(
                aspectRatio: ctrl.value.aspectRatio > 0 ? ctrl.value.aspectRatio : 16 / 9,
                child: VideoPlayer(ctrl),
              ),
            ),
          ),
          Container(
            color: Colors.black87,
            padding: const EdgeInsets.fromLTRB(16, 8, 16, 20),
            child: Column(
              children: [
                VideoProgressIndicator(ctrl, allowScrubbing: true),
                const SizedBox(height: 8),
                Row(
                  children: [
                    IconButton(
                      icon: Icon(
                        ctrl.value.isPlaying ? Icons.pause_circle_filled : Icons.play_circle_filled,
                        color: Colors.white,
                        size: 36,
                      ),
                      onPressed: () {
                        if (ctrl.value.isPlaying) {
                          ctrl.pause();
                        } else {
                          ctrl.play();
                        }
                      },
                    ),
                    Text(
                      '${_fmtDur(pos)} / ${_fmtDur(dur)}',
                      style: const TextStyle(color: Colors.white70, fontSize: 12),
                    ),
                  ],
                ),
              ],
            ),
          ),
        ],
      );
    }

    if (widget.kind == 'audio' && _audioPlayer != null) {
      final isPlaying = _audioState == PlayerState.playing;
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              const Icon(Icons.audiotrack_rounded, size: 72, color: Colors.white70),
              const SizedBox(height: 16),
              Text(_currentName, style: const TextStyle(color: Colors.white, fontSize: 16), textAlign: TextAlign.center),
              const SizedBox(height: 20),
              Slider(
                value: _audioPos.inMilliseconds.toDouble().clamp(0, (_audioDur.inMilliseconds > 0 ? _audioDur.inMilliseconds : 1).toDouble()),
                max: (_audioDur.inMilliseconds > 0 ? _audioDur.inMilliseconds : 1).toDouble(),
                onChanged: (v) => _audioPlayer?.seek(Duration(milliseconds: v.round())),
              ),
              Row(
                mainAxisAlignment: MainAxisAlignment.spaceBetween,
                children: [
                  Text(_fmtDur(_audioPos), style: const TextStyle(color: Colors.white70, fontSize: 12)),
                  Text(_fmtDur(_audioDur), style: const TextStyle(color: Colors.white70, fontSize: 12)),
                ],
              ),
              const SizedBox(height: 16),
              IconButton(
                icon: Icon(
                  isPlaying ? Icons.pause_circle_filled : Icons.play_circle_filled,
                  color: Colors.white,
                  size: 56,
                ),
                onPressed: () {
                  if (isPlaying) {
                    _audioPlayer?.pause();
                  } else {
                    _audioPlayer?.resume();
                  }
                },
              ),
            ],
          ),
        ),
      );
    }

    return const SizedBox.shrink();
  }

  String _fmtDur(Duration d) {
    final m = d.inMinutes.remainder(60).toString().padLeft(2, '0');
    final s = d.inSeconds.remainder(60).toString().padLeft(2, '0');
    return '$m:$s';
  }
}
