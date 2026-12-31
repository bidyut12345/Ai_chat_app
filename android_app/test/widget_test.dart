import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:provider/provider.dart';
import 'package:risrigpt_android/core/api_client.dart';
import 'package:risrigpt_android/core/storage.dart';
import 'package:risrigpt_android/main.dart';
import 'package:risrigpt_android/models/conversation_models.dart';
import 'package:risrigpt_android/models/feature_models.dart';
import 'package:risrigpt_android/models/tool_models.dart';
import 'package:risrigpt_android/state/app_controller.dart';
import 'package:risrigpt_android/state/chat_controller.dart';
import 'package:risrigpt_android/widgets/message_widgets.dart';
import 'package:shared_preferences/shared_preferences.dart';

void main() {
  test('RiSriApiClient normalizes URLs and builds endpoints', () {
    expect(RiSriApiClient.normalizeBaseUrl('192.168.0.195:3000/'), 'http://192.168.0.195:3000');
    expect(RiSriApiClient.normalizeBaseUrl('https://ai.example.com///'), 'https://ai.example.com');
    final api = RiSriApiClient()..configure(baseUrl: 'http://10.0.0.5:3000', sessionToken: 'tok123');
    expect(api.authHeaders['Cookie'], 'aic_session=tok123');
    expect(
      api.convFileRawUrl(7, 'notes/a.txt', download: true),
      'http://10.0.0.5:3000/api/conversations/7/fs/raw?path=notes%2Fa.txt&download=1',
    );
    expect(
      api.remoteScreenshotUrl('shot 1.png', download: true),
      'http://10.0.0.5:3000/api/remote/screenshots/shot%201.png?download=1',
    );
  });

  test('Models deserialize segments, token_detail, remote status, and tools', () {
    final msg = ChatMessage.fromJson({
      'id': 99,
      'conversation_id': 42,
      'role': 'assistant',
      'content': 'Done!',
      'reasoning': 'Checked files',
      'segments': jsonEncode([
        {'t': 'r'},
        {'t': 'tc', 'id': 'call_1'},
        {'t': 'f', 'i': 0},
        {'t': 't'},
      ]),
      'token_detail': jsonEncode([
        {'label': 'Round 1', 'prompt_tokens': 500, 'completion_tokens': 120, 'duration_ms': 1400},
      ]),
      'files': jsonEncode([
        {'path': 'out/video.mp4', 'name': 'video.mp4', 'size': 2048},
      ]),
      'tool_calls': jsonEncode([
        {
          'id': 'call_1',
          'function': {'name': 'files__list_dir', 'arguments': '{"path":"."}'},
        },
      ]),
    });
    expect(msg.segments.map((s) => s.type).toList(), ['r', 'tc', 'f', 't']);
    expect(msg.tokenDetail.single.promptTokens, 500);
    expect(msg.files.single.isVideo, isTrue);

    final rd = RemoteStatus.fromJson({
      'supported': true,
      'unlocked': true,
      'sasAvailable': true,
      'screens': [
        {'id': 'primary', 'name': 'Display 1', 'width': 2560, 'height': 1440, 'primary': true},
      ],
      'rdp': {
        'addresses': ['192.168.0.195:3389'],
      },
    });
    expect(rd.canView, isTrue);
    expect(rd.sasAvailable, isTrue);
    expect(rd.screens.single.width, 2560);
    expect(rd.rdpAddresses, ['192.168.0.195:3389']);

    final q = PendingQuestion.fromJson({
      'id': 'q1',
      'questions': [
        {
          'id': 'q_0',
          'question': 'Pick theme',
          'options': [
            {'label': 'Dark', 'description': 'Low glare'},
            'Light',
          ],
        },
      ],
    });
    expect(q.questions.single.options.length, 2);
  });

  test('buildTranscriptItems collapses multi-step agent tool turns and attaches file changes once', () {
    final msgs = [
      const ChatMessage(id: 1, conversationId: 1, role: 'user', content: 'Refactor app'),
      const ChatMessage(
        id: 2,
        conversationId: 1,
        role: 'assistant',
        content: '',
        toolCalls: [ToolCallSpec(id: 'c1', name: 'files__read', rawArguments: '{}')],
      ),
      const ChatMessage(id: 3, conversationId: 1, role: 'tool', content: 'file content', toolCallId: 'c1'),
      const ChatMessage(
        id: 4,
        conversationId: 1,
        role: 'assistant',
        content: '',
        toolCalls: [ToolCallSpec(id: 'c2', name: 'files__edit', rawArguments: '{}')],
      ),
      const ChatMessage(id: 5, conversationId: 1, role: 'tool', content: 'ok', toolCallId: 'c2'),
      const ChatMessage(id: 6, conversationId: 1, role: 'assistant', content: 'All done!'),
    ];
    final changes = [
      const FileChangeSummary(
        id: 10,
        messageId: 1,
        path: '/tmp/a.js',
        relPath: 'a.js',
        beforeExists: true,
        afterExists: true,
        added: 4,
        removed: 1,
      ),
    ];

    final items = buildTranscriptItems(msgs, changes, isStreaming: false);
    expect(items.length, 3);
    expect(items[0], isA<SingleMessageItem>());
    expect(items[1], isA<AgentStepsGroupItem>());
    final group = items[1] as AgentStepsGroupItem;
    expect(group.steps.length, 2);
    expect(group.toolCount, 2);
    expect(group.initiallyOpen, isFalse);

    final finalReply = items[2] as SingleMessageItem;
    expect(finalReply.message.id, 6);
    expect(finalReply.fileChanges.length, 1);
    expect(finalReply.fileChanges.single.relPath, 'a.js');
  });

  test('RiSriApiClient authenticates with cookie, streams SSE, and parses MJPEG frames', () async {
    final prevOverrides = HttpOverrides.current;
    HttpOverrides.global = null;
    addTearDown(() => HttpOverrides.global = prevOverrides);

    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(() => server.close(force: true));

    final fakeJpeg1 = Uint8List.fromList([0xFF, 0xD8, 0x01, 0x02, 0xFF, 0xD9]);
    final fakeJpeg2 = Uint8List.fromList([0xFF, 0xD8, 0x03, 0x04, 0x05, 0xFF, 0xD9]);

    server.listen((req) async {
      if (req.uri.path == '/api/health') {
        req.response
          ..headers.contentType = ContentType.json
          ..write(jsonEncode({'ok': true}));
        await req.response.close();
      } else if (req.uri.path == '/api/auth/login') {
        req.response
          ..headers.set('set-cookie', 'aic_session=secret_session_abc; Path=/; HttpOnly; SameSite=Lax')
          ..headers.contentType = ContentType.json
          ..write(jsonEncode({
            'user': {'id': 1, 'username': 'admin', 'is_admin': true},
          }));
        await req.response.close();
      } else if (req.uri.path == '/api/chat/stream') {
        final cookie = req.headers.value('cookie') ?? '';
        expect(cookie, contains('aic_session=secret_session_abc'));
        req.response.headers.contentType = ContentType('text', 'event-stream', charset: 'utf-8');
        req.response.write('event: hello\ndata: {}\n\n');
        req.response.write('id: 1\nevent: delta\ndata: ${jsonEncode({'text': 'Hello '})}\n\n');
        req.response.write('id: 2\nevent: delta\ndata: ${jsonEncode({'text': 'Android!'})}\n\n');
        req.response.write('event: done\ndata: ${jsonEncode({'error': null})}\n\n');
        await req.response.close();
      } else if (req.uri.path == '/api/remote/stream') {
        req.response.headers.set('content-type', 'multipart/x-mixed-replace; boundary=frame');
        req.response.add(utf8.encode('--frame\r\nContent-Type: image/jpeg\r\n\r\n'));
        req.response.add(fakeJpeg1);
        req.response.add(utf8.encode('\r\n--frame\r\nContent-Type: image/jpeg\r\n\r\n'));
        req.response.add(fakeJpeg2);
        req.response.add(utf8.encode('\r\n--frame--\r\n'));
        await req.response.close();
      } else {
        req.response.statusCode = 404;
        await req.response.close();
      }
    });

    final api = RiSriApiClient()..configure(baseUrl: 'http://127.0.0.1:${server.port}');
    final health = await api.checkHealth();
    expect(health['ok'], isTrue);

    await api.login('admin', 'password123');
    expect(api.sessionToken, 'secret_session_abc');

    final received = <SseEvent>[];
    final completer = Completer<void>();
    final conn = await api.openSse(
      '/api/chat/stream',
      query: {'conversation_id': 1},
      onEvent: received.add,
      onDone: () {
        if (!completer.isCompleted) completer.complete();
      },
    );
    await completer.future.timeout(const Duration(seconds: 5));
    await conn.close();
    expect(received.map((e) => e.event).toList(), ['hello', 'delta', 'delta', 'done']);

    final frames = <Uint8List>[];
    final mjpegDone = Completer<void>();
    final mjpeg = await api.openRemoteMjpegStream(
      onFrame: frames.add,
      onDone: () {
        if (!mjpegDone.isCompleted) mjpegDone.complete();
      },
    );
    await mjpegDone.future.timeout(const Duration(seconds: 5));
    await mjpeg.close();
    expect(frames.length, 2);
    expect(frames[0], fakeJpeg1);
    expect(frames[1], fakeJpeg2);
  });

  testWidgets('RiSriGptApp renders ConnectScreen and ChatController queues messages', (tester) async {
    SharedPreferences.setMockInitialValues({});
    final storage = await AppStorage.create();
    final api = RiSriApiClient();
    final appCtrl = AppController(storage: storage, api: api);
    final chatCtrl = ChatController(api: api, storage: storage);
    await appCtrl.init();

    chatCtrl.enqueueMessage('First queued');
    chatCtrl.enqueueMessage('Second queued');
    expect(chatCtrl.messageQueue.length, 2);
    chatCtrl.updateQueuedMessage(chatCtrl.messageQueue.first.id, 'Edited first');
    expect(chatCtrl.messageQueue.first.content, 'Edited first');
    chatCtrl.removeQueuedMessage(chatCtrl.messageQueue.last.id);
    expect(chatCtrl.messageQueue.length, 1);

    await tester.pumpWidget(
      MultiProvider(
        providers: [
          ChangeNotifierProvider.value(value: appCtrl),
          ChangeNotifierProvider.value(value: chatCtrl),
        ],
        child: const RiSriGptApp(),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('RiSriGPT'), findsOneWidget);
    expect(find.text('Connect to Server'), findsOneWidget);
  });
}
